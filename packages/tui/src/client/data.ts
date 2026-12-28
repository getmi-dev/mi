// Mi's SolidJS reactive data store: owns sessions, transcripts, streaming deltas, pending inbox,
// permissions, forms, and location catalogs directly over `MiClient` (zero `@opencode/client`).
import { batch, createMemo, onCleanup } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import {
  isFormAlreadySettledError,
  isFormNotFoundError,
  isSessionNotFoundError,
  type AgentInfo,
  type CommandInfo,
  type ConfigDocumentEntry,
  type DataPendingStatus,
  type DataSessionStatus,
  type FormWithLocation,
  type LocationPublicInfo,
  type LocationRef,
  type MiClient,
  type MiEvent,
  type ModelInfo,
  type ModelRef,
  type PermissionReplyInput,
  type PermissionRequest,
  type Project,
  type PromptAttachment,
  type PromptFileInput,
  type ProviderInfo,
  type SessionFormCancelInput,
  type SessionFormReplyInput,
  type SessionInboxCompaction,
  type SessionInboxDelivery,
  type SessionInboxInfo,
  type SessionInboxUser,
  type SessionInfo,
  type SessionMessageAssistant,
  type SessionMessageAssistantTool,
  type SessionMessageInfo,
  type SessionPromptInput,
  type ShellInfo,
  type SkillInfo,
  type ToolContent,
  type UsageLimitsInfo,
  type VcsInfo,
} from "./types"

export function locationKey(location: LocationRef): string {
  return location.workspaceID ? `${location.workspaceID}\0${location.directory}` : location.directory
}

function messageIdFromEvent(eventID: string | undefined): string {
  if (!eventID) return `msg_${crypto.randomUUID()}`
  return eventID.startsWith("evt_") ? `msg_${eventID.slice(4)}` : eventID
}

function optimisticFiles(files: ReadonlyArray<PromptFileInput> | undefined): PromptAttachment[] | undefined {
  if (!files || files.length === 0) return undefined
  return files.map((file) => {
    const source = file.source ?? (file.uri.startsWith("data:") ? { type: "inline" as const } : { type: "uri" as const, uri: file.uri })
    if (file.uri.startsWith("data:")) {
      const comma = file.uri.indexOf(",")
      const header = comma >= 0 ? file.uri.slice(5, comma) : ""
      const mime = file.mime ?? (header.split(";")[0] || "application/octet-stream")
      const data = comma >= 0 ? file.uri.slice(comma + 1) : ""
      return {
        data,
        mime,
        source,
        ...(file.name ? { name: file.name } : {}),
        ...(file.description ? { description: file.description } : {}),
        ...(file.mention ? { mention: file.mention } : {}),
      }
    }
    return {
      uri: file.uri,
      mime: file.mime ?? "application/octet-stream",
      source,
      ...(file.name ? { name: file.name } : {}),
      ...(file.description ? { description: file.description } : {}),
      ...(file.mention ? { mention: file.mention } : {}),
    }
  })
}

function omitFileData(content: ToolContent[]): { content: ToolContent[]; omitted: boolean } {
  let omitted = false
  const next = content.map((part) => {
    if (part.type === "file" && part.uri.startsWith("data:")) {
      omitted = true
      return { ...part, uri: "" }
    }
    return part
  })
  return { content: next, omitted }
}

function omitMessageFileData(message: SessionMessageInfo): { message: SessionMessageInfo; omitted: boolean } {
  if (message.type !== "assistant") return { message, omitted: false }
  let omitted = false
  const content = message.content.map((part) => {
    if (part.type !== "tool") return part
    if (part.state.status !== "completed" && part.state.status !== "error") return part
    if (!part.state.content) return part
    const stripped = omitFileData(part.state.content)
    if (!stripped.omitted) return part
    omitted = true
    return {
      ...part,
      state: { ...part.state, content: stripped.content as [ToolContent, ...ToolContent[]] },
    }
  })
  return omitted ? { message: { ...message, content }, omitted: true } : { message, omitted: false }
}

function createSyncTracker() {
  const inflight = new Map<string, Promise<void>>()
  const complete = new Set<string>()
  const versions = new Map<string, number>()

  return {
    has(key: string) {
      return complete.has(key) || inflight.has(key)
    },
    complete(key: string) {
      complete.add(key)
    },
    invalidate(key: string) {
      complete.delete(key)
      inflight.delete(key)
      versions.set(key, (versions.get(key) ?? 0) + 1)
    },
    invalidatePrefix(prefix: string) {
      for (const key of [...complete]) if (key.startsWith(prefix)) complete.delete(key)
      for (const key of [...inflight.keys()]) if (key.startsWith(prefix)) inflight.delete(key)
      for (const key of [...versions.keys()]) if (key.startsWith(prefix)) versions.set(key, (versions.get(key) ?? 0) + 1)
    },
    clear(key: string) {
      complete.delete(key)
      inflight.delete(key)
      versions.delete(key)
    },
    run(key: string, load: () => Promise<void>): Promise<void> {
      if (complete.has(key)) return Promise.resolve()
      const existing = inflight.get(key)
      if (existing) return existing
      const version = versions.get(key) ?? 0
      const promise = load()
        .then(() => {
          if ((versions.get(key) ?? 0) === version) complete.add(key)
        })
        .finally(() => {
          if (inflight.get(key) === promise) inflight.delete(key)
        })
      inflight.set(key, promise)
      return promise
    },
  }
}

export type CreateDataInput = {
  readonly api: () => MiClient
  readonly directory: string
  readonly initialMessageLimit?: () => number
  readonly event: {
    readonly on: (type: string, handler: (event: MiEvent) => void) => () => void
    readonly listen: (handler: (event: { name: string; details: MiEvent }) => void) => () => void
  }
  readonly connection?: {
    readonly status: () => "connected" | "connecting" | "reconnecting"
  }
  readonly onError?: (error: unknown) => void
  readonly omitToolFileData?: boolean | (() => boolean)
}

interface LocationSlice {
  info?: LocationPublicInfo
  config?: ConfigDocumentEntry[]
  vcs?: VcsInfo | null
  usage?: UsageLimitsInfo | null
  agent?: AgentInfo[]
  command?: CommandInfo[]
  model?: ModelInfo[]
  provider?: ProviderInfo[]
  skill?: SkillInfo[]
}

const ZERO_TOKENS = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const MESSAGE_PAGE_LIMIT = 20
const BRIDGE_PAGE_LIMITS = [20, 40, 140] as const

function apart(history: ReadonlyArray<SessionMessageInfo>, fetched: ReadonlyArray<SessionMessageInfo>): boolean {
  const oldest = history[0]
  const first = fetched[0]
  if (!oldest || !first) return false
  return !history.some((item) => item.id === first.id) && !fetched.some((item) => item.id === oldest.id)
}

function before(
  history: ReadonlyArray<SessionMessageInfo>,
  fetched: ReadonlyArray<SessionMessageInfo>,
): SessionMessageInfo[] | undefined {
  const first = fetched[0]
  if (!first) return undefined
  const at = history.findIndex((item) => item.id === first.id)
  return at < 0 ? undefined : history.slice(0, at)
}

export function createData(config: CreateDataInput) {
  const defaultRef: LocationRef = { directory: config.directory }
  const resolveRef = (ref?: LocationRef): LocationRef => ref ?? defaultRef
  const refKey = (ref?: LocationRef): string => locationKey(resolveRef(ref))
  const shouldOmitToolData = () =>
    typeof config.omitToolFileData === "function" ? config.omitToolFileData() : Boolean(config.omitToolFileData)

  const [store, setStore] = createStore<{
    session: {
      info: Record<string, SessionInfo | undefined>
      status: Record<string, DataSessionStatus | undefined>
      missing: Record<string, boolean | undefined>
      message: Record<string, SessionMessageInfo[] | undefined>
      cursor: Record<string, string | undefined>
      loadingMore: Record<string, boolean | undefined>
      pending: Record<string, SessionInboxInfo[] | undefined>
      permission: Record<string, PermissionRequest[] | undefined>
      form: Record<string, FormWithLocation[] | undefined>
    }
    project: Record<string, Project | undefined>
    shell: Record<string, (ShellInfo & { location: LocationRef }) | undefined>
    location: Record<string, LocationSlice | undefined>
  }>({
    session: {
      info: {},
      status: {},
      missing: {},
      message: {},
      cursor: {},
      loadingMore: {},
      pending: {},
      permission: {},
      form: {},
    },
    project: {},
    shell: {},
    location: {},
  })

  const sync = createSyncTracker()
  const messageIndex = new Map<string, Map<string, number>>()
  const omittedMessages = new Map<string, Set<string>>()
  const creating = new Map<string, Promise<SessionInfo>>()
  const sending = new Map<string, Promise<unknown>>()
  const compacting = new Map<string, Promise<SessionInboxCompaction>>()
  const outbox = new Set<string>()
  const deleted = new Set<string>()
  const loadMoreInflight = new Map<string, Promise<boolean | undefined>>()
  let connectedOnce = false

  const sessions = createMemo(() =>
    Object.values(store.session.info)
      .filter((s): s is SessionInfo => s !== undefined)
      .toSorted((a, b) => b.time.updated - a.time.updated),
  )

  function indexOf(sessionID: string) {
    let map = messageIndex.get(sessionID)
    if (!map) {
      map = new Map()
      messageIndex.set(sessionID, map)
    }
    return map
  }

  function rebuildIndex(sessionID: string, list: ReadonlyArray<SessionMessageInfo>) {
    const map = indexOf(sessionID)
    map.clear()
    for (let i = 0; i < list.length; i++) map.set(list[i]!.id, i)
  }

  function refresh(load: () => Promise<unknown>) {
    void load().catch((error) => config.onError?.(error))
  }

  function markOmitted(sessionID: string, messageID: string) {
    let set = omittedMessages.get(sessionID)
    if (!set) {
      set = new Set()
      omittedMessages.set(sessionID, set)
    }
    set.add(messageID)
  }

  function track(map: Map<string, Promise<any>>, key: string, promise: Promise<any>) {
    map.set(key, promise)
    const done = () => {
      if (map.get(key) === promise) map.delete(key)
    }
    promise.then(done, done)
  }

  function updateMessages(
    sessionID: string,
    fn: (draft: SessionMessageInfo[], idx: Map<string, number>) => void,
  ) {
    setStore(
      "session",
      "message",
      produce((draft) => {
        const list = (draft[sessionID] ??= [])
        fn(list, indexOf(sessionID))
      }),
    )
  }

  function appendMessage(list: SessionMessageInfo[], idx: Map<string, number>, item: SessionMessageInfo) {
    if (idx.has(item.id)) return
    idx.set(item.id, list.length)
    list.push(item)
  }

  function reindexFrom(list: SessionMessageInfo[], idx: Map<string, number>, start: number) {
    for (let i = start; i < list.length; i++) {
      const item = list[i]
      if (item) idx.set(item.id, i)
    }
  }

  function insertMessage(sessionID: string, item: SessionMessageInfo) {
    updateMessages(sessionID, (draft, idx) => appendMessage(draft, idx, item))
  }

  function editAssistant(sessionID: string, messageID: string, fn: (assistant: SessionMessageAssistant) => void) {
    if (!messageIndex.get(sessionID)?.has(messageID)) return
    updateMessages(sessionID, (draft, idx) => {
      const pos = idx.get(messageID)
      const item = pos === undefined ? undefined : draft[pos]
      if (item?.type === "assistant") fn(item)
    })
  }

  function editTool(
    sessionID: string,
    messageID: string,
    toolID: string,
    fn: (tool: SessionMessageAssistantTool) => void,
  ) {
    editAssistant(sessionID, messageID, (assistant) => {
      const tool = assistant.content.findLast((item) => item.type === "tool" && item.id === toolID)
      if (tool?.type === "tool") fn(tool)
    })
  }

  function removePending(sessionID: string, inboxID: string) {
    const list = store.session.pending[sessionID]
    if (!list?.some((item) => item.id === inboxID)) return
    setStore(
      "session",
      "pending",
      sessionID,
      list.filter((item) => item.id !== inboxID),
    )
  }

  function updatePendingDelivery(sessionID: string, inboxID: string, delivery: SessionInboxDelivery) {
    const list = store.session.pending[sessionID]
    if (!list?.some((item) => item.id === inboxID)) return
    setStore(
      "session",
      "pending",
      sessionID,
      list.map((item) => (item.id === inboxID ? { ...item, delivery } : item)),
    )
  }

  function materializeInboxMessage(item: SessionInboxInfo) {
    if (item.type !== "user" && item.type !== "synthetic") return
    updateMessages(item.sessionID, (draft, idx) => {
      const row: SessionMessageInfo =
        item.type === "user"
          ? { id: item.id, type: "user", ...item.payload, time: { created: item.time.created } }
          : { id: item.id, type: "synthetic", ...item.payload, time: { created: item.time.created } }
      const pos = idx.get(item.id)
      if (pos === undefined) appendMessage(draft, idx, row)
      else draft[pos] = row
    })
  }

  function admitLocal(item: SessionInboxInfo) {
    batch(() => {
      const list = store.session.pending[item.sessionID] ?? []
      const at = list.findIndex((entry) => entry.id === item.id)
      setStore(
        "session",
        "pending",
        item.sessionID,
        at < 0 ? [...list, item] : list.map((entry, i) => (i === at ? item : entry)),
      )
      if (item.type === "compaction") return
      materializeInboxMessage(item)
    })
  }

  function retractLocal(sessionID: string, inboxID: string) {
    batch(() => {
      removePending(sessionID, inboxID)
      if (!messageIndex.get(sessionID)?.has(inboxID)) return
      updateMessages(sessionID, (draft, idx) => {
        const pos = idx.get(inboxID)
        if (pos === undefined) return
        draft.splice(pos, 1)
        idx.delete(inboxID)
        reindexFrom(draft, idx, pos)
      })
    })
  }

  function removePermission(sessionID: string, requestID: string) {
    const list = store.session.permission[sessionID]
    if (!list?.some((r) => r.id === requestID)) return
    setStore(
      "session",
      "permission",
      sessionID,
      list.filter((r) => r.id !== requestID),
    )
  }

  function removeForm(sessionID: string, formID: string): boolean {
    const list = store.session.form[sessionID]
    if (!list?.some((f) => f.id === formID)) return false
    setStore(
      "session",
      "form",
      sessionID,
      list.filter((f) => f.id !== formID),
    )
    return true
  }

  function settleForm(sessionID: string, formID: string, ref: LocationRef | undefined, request: Promise<void>) {
    return request
      .catch((error) => {
        const errId = (error as { id?: string }).id
        const terminal = isFormNotFoundError(error) || isFormAlreadySettledError(error)
        if (!terminal || (errId !== undefined && errId !== formID)) throw error
      })
      .then(() => {
        if (!removeForm(sessionID, formID)) return
        sync.invalidate(`session.form:${sessionID}`)
        void syncForms(sessionID, ref).catch(() => {})
      })
  }

  function resolveRoot(sessionID: string): string {
    const seen = new Set<string>()
    let current = sessionID
    while (!seen.has(current)) {
      seen.add(current)
      const parent = store.session.info[current]?.parentID
      if (!parent || !store.session.info[parent]) return current
      current = parent
    }
    return current
  }

  function familyOf(sessionID: string): string[] {
    const root = resolveRoot(sessionID)
    const children = new Map<string, string[]>()
    for (const info of Object.values(store.session.info)) {
      if (!info?.parentID) continue
      const list = children.get(info.parentID)
      if (list) list.push(info.id)
      else children.set(info.parentID, [info.id])
    }
    const result: string[] = []
    const walk = (id: string) => {
      result.push(id)
      for (const child of children.get(id) ?? []) walk(child)
    }
    walk(root)
    return result
  }

  function evictSession(sessionID: string) {
    const members = familyOf(resolveRoot(sessionID))
    batch(() => {
      for (const id of members) {
        setStore("session", "message", id, undefined)
        setStore("session", "cursor", id, undefined)
        setStore("session", "pending", id, undefined)
        messageIndex.delete(id)
        omittedMessages.delete(id)
        sync.invalidate(`session.message:${id}`)
        sync.invalidate(`session.pending:${id}`)
      }
    })
  }

  function removeSession(sessionID: string, markDeleted = true) {
    if (markDeleted) deleted.add(sessionID)
    batch(() => {
      setStore("session", "info", sessionID, undefined)
      setStore("session", "status", sessionID, undefined)
      setStore("session", "missing", sessionID, undefined)
      setStore("session", "message", sessionID, undefined)
      setStore("session", "cursor", sessionID, undefined)
      setStore("session", "pending", sessionID, undefined)
      setStore("session", "permission", sessionID, undefined)
      setStore("session", "form", sessionID, undefined)
    })
    messageIndex.delete(sessionID)
    omittedMessages.delete(sessionID)
    sync.clear(`session:${sessionID}`)
    sync.clear(`session.family:${sessionID}`)
    sync.clear(`session.message:${sessionID}`)
    sync.clear(`session.pending:${sessionID}`)
    sync.clear(`session.permission:${sessionID}`)
    sync.clear(`session.form:${sessionID}`)
  }

  function setLocationField<K extends keyof LocationSlice>(ref: LocationRef | undefined, field: K, value: LocationSlice[K]) {
    const key = refKey(ref)
    if (!store.location[key]) setStore("location", key, {})
    setStore("location", key, field, reconcile(value) as any)
  }

  function makeLocationResource<K extends keyof LocationSlice>(
    field: K,
    load: (ref: LocationRef) => Promise<LocationSlice[K]>,
  ) {
    const syncKey = (ref?: LocationRef) => `location.${field}:${refKey(ref)}`
    return {
      get: (ref?: LocationRef) => store.location[refKey(ref)]?.[field],
      sync: (ref?: LocationRef) =>
        sync.run(syncKey(ref), async () => {
          const target = resolveRef(ref)
          const value = await load(target)
          setLocationField(target, field, value)
        }),
      invalidate: (ref?: LocationRef) => sync.invalidate(syncKey(ref)),
    }
  }

  const configRes = makeLocationResource("config", (location) =>
    config.api().config ? config.api().config!.get({ location }) : Promise.resolve([]),
  )
  const vcsRes = makeLocationResource("vcs", (location) => config.api().vcs.get({ location }).then((r) => r.data))
  const usageRes = makeLocationResource("usage", (location) =>
    config.api().usage.limits({ location }).then((r) => r.data),
  )
  const usageRefreshInflight = new Map<string, Promise<void>>()
  const refreshUsage = (ref?: LocationRef) => {
    const target = resolveRef(ref)
    const key = locationKey(target)
    const existing = usageRefreshInflight.get(key)
    if (existing) return existing
    const pending = config
      .api()
      .usage.limits({ location: target, refresh: true })
      .then((r) => setLocationField(target, "usage", r.data))
      .finally(() => {
        if (usageRefreshInflight.get(key) === pending) usageRefreshInflight.delete(key)
      })
    usageRefreshInflight.set(key, pending)
    return pending
  }
  const agentRes = makeLocationResource("agent", (location) =>
    config.api().agent.list({ location }).then((r) => r.data),
  )
  const commandRes = makeLocationResource("command", (location) =>
    config.api().command.list({ location }).then((r) => r.data),
  )
  const modelRes = makeLocationResource("model", (location) =>
    config.api().model.list({ location }).then((r) => r.data),
  )
  const providerRes = makeLocationResource("provider", (location) =>
    config.api().provider.list({ location }).then((r) => r.data),
  )
  const skillRes = makeLocationResource("skill", (location) =>
    config.api().skill.list({ location }).then((r) => r.data),
  )

  async function syncShells(ref?: LocationRef) {
    const listFn = config.api().shell.list
    if (!listFn) return
    const target = resolveRef(ref)
    await sync.run(`location.shell:${locationKey(target)}`, async () => {
      const res = await listFn({ location: target })
      const loc = { directory: res.location.directory }
      const nextIds = new Set(res.data.map((info) => info.id))
      batch(() => {
        for (const [id, existing] of Object.entries(store.shell)) {
          if (existing && locationKey(existing.location) === locationKey(loc) && !nextIds.has(id)) {
            setStore("shell", id, undefined)
          }
        }
        for (const info of res.data) {
          setStore("shell", info.id, { ...info, location: loc })
        }
      })
    })
  }

  async function syncLocationInfo(ref?: LocationRef) {
    const target = resolveRef(ref)
    const key = `location.info:${locationKey(target)}`
    await sync.run(key, async () => {
      const info = await config.api().location.get({ location: target })
      setLocationField(target, "info", info)
    })
  }

  async function syncLocation(ref?: LocationRef) {
    await Promise.all([
      configRes.sync(ref).catch((e) => config.onError?.(e)),
      vcsRes.sync(ref).catch((e) => config.onError?.(e)),
      agentRes.sync(ref).catch((e) => config.onError?.(e)),
      providerRes.sync(ref).catch((e) => config.onError?.(e)),
      modelRes.sync(ref).catch((e) => config.onError?.(e)),
      commandRes.sync(ref).catch((e) => config.onError?.(e)),
      skillRes.sync(ref).catch((e) => config.onError?.(e)),
      usageRes.sync(ref).catch((e) => config.onError?.(e)),
      syncShells(ref).catch((e) => config.onError?.(e)),
    ])
  }

  async function syncProjects() {
    await sync.run("projects", async () => {
      const list = await config.api().project.list()
      batch(() => {
        for (const p of list) setStore("project", p.id, reconcile(p))
      })
    })
  }

  async function syncActiveSessions() {
    const active = await config.api().session.active()
    batch(() => {
      for (const id of Object.keys(store.session.status)) {
        if (!(id in active.data)) setStore("session", "status", id, "idle")
      }
      for (const id of Object.keys(active.data)) {
        setStore("session", "status", id, "running")
      }
    })
  }

  async function syncSessionInfo(sessionID: string, opts?: { children?: boolean }) {
    if (deleted.has(sessionID)) return
    await sync.run(`session:${sessionID}`, async () => {
      try {
        const info = await config.api().session.get({ sessionID })
        if (deleted.has(sessionID)) return
        setStore("session", "missing", sessionID, undefined)
        setStore("session", "info", sessionID, reconcile(info))
      } catch (error) {
        if (isSessionNotFoundError(error)) {
          setStore("session", "missing", sessionID, true)
          return
        }
        throw error
      }
    })
    if (opts?.children) {
      await sync.run(`session.family:${sessionID}`, async () => {
        const list = await config.api().session.list({ parentID: sessionID })
        batch(() => {
          for (const child of list.data) {
            if (!deleted.has(child.id)) setStore("session", "info", child.id, reconcile(child))
          }
        })
      })
    }
  }

  async function syncMessages(sessionID: string) {
    if (deleted.has(sessionID)) return
    await sync.run(`session.message:${sessionID}`, async () => {
      const limit = config.initialMessageLimit?.() ?? MESSAGE_PAGE_LIMIT
      const newest = await config.api().session.message.list({ sessionID, limit })
      if (deleted.has(sessionID)) return
      const pages = [newest]
      const history = () => {
        const admitted = new Set(result.session.input.list(sessionID))
        return (store.session.message[sessionID] ?? []).filter((m) => !outbox.has(m.id) && !admitted.has(m.id))
      }
      const read = () => pages.flatMap((page) => page.data).toReversed()
      for (const bridgeLimit of BRIDGE_PAGE_LIMITS) {
        const next = pages.at(-1)?.cursor?.next
        if (!next || !apart(history(), read())) break
        pages.push(await config.api().session.message.list({ sessionID, limit: bridgeLimit, before: next }))
        if (deleted.has(sessionID)) return
      }
      const omit = shouldOmitToolData()
      const fetched = read().map((msg) => {
        if (!omit) return msg
        const stripped = omitMessageFileData(msg)
        if (stripped.omitted) markOmitted(sessionID, msg.id)
        return stripped.message
      })
      const fetchedIds = new Set(fetched.map((m) => m.id))
      const admitted = new Set(result.session.input.list(sessionID))
      const existing = store.session.message[sessionID] ?? []
      const local = existing.filter((m) => !fetchedIds.has(m.id) && (outbox.has(m.id) || admitted.has(m.id)))
      const kept = before(history(), fetched)
      const merged = [...(kept ?? []), ...fetched, ...local]
      const delivered = [...admitted].filter((id) => fetchedIds.has(id))
      batch(() => {
        for (const id of delivered) {
          outbox.delete(id)
          removePending(sessionID, id)
        }
        setStore("session", "message", sessionID, reconcile(merged, { key: "id" }))
        if (!kept) setStore("session", "cursor", sessionID, pages.at(-1)?.cursor?.next ?? undefined)
        rebuildIndex(sessionID, merged)
      })
    })
  }

  async function loadMoreMessages(
    sessionID: string,
    options?: { all?: boolean; signal?: AbortSignal; beforePublish?: () => void },
  ) {
    const signal = options?.signal
    if (signal?.aborted) return
    while (loadMoreInflight.has(sessionID)) {
      const pending = loadMoreInflight.get(sessionID)!
      const published = await (() => {
        if (!signal) return pending
        const aborted = Promise.withResolvers<undefined>()
        const cancel = () => aborted.resolve(undefined)
        signal.addEventListener("abort", cancel, { once: true })
        return Promise.race([pending, aborted.promise])
          .catch((error) => {
            if (!signal.aborted) throw error
            return undefined
          })
          .finally(() => signal.removeEventListener("abort", cancel))
      })()
      if ((!options?.all && published) || signal?.aborted) return
    }
    const cursor = store.session.cursor[sessionID]
    if (!cursor || signal?.aborted) return
    setStore("session", "loadingMore", sessionID, true)
    const run = (async (): Promise<boolean | undefined> => {
      const fetched: SessionMessageInfo[] = []
      let next: string | undefined = cursor
      const omit = shouldOmitToolData()
      do {
        const res = await config.api().session.message.list({
          sessionID,
          before: next,
          limit: options?.all ? 200 : MESSAGE_PAGE_LIMIT,
          signal,
        })
        if (signal?.aborted || deleted.has(sessionID)) return
        for (const msg of res.data) {
          if (!omit) {
            fetched.push(msg)
          } else {
            const stripped = omitMessageFileData(msg)
            if (stripped.omitted) markOmitted(sessionID, msg.id)
            fetched.push(stripped.message)
          }
        }
        next = res.cursor?.next ?? undefined
        if (!options?.all) break
      } while (next)
      if (store.session.cursor[sessionID] !== cursor) return
      const current = store.session.message[sessionID] ?? []
      const existingIds = new Set(current.map((m) => m.id))
      const prepended = fetched.toReversed().filter((m) => !existingIds.has(m.id))
      const merged = [...prepended, ...current]
      batch(() => {
        options?.beforePublish?.()
        setStore("session", "message", sessionID, reconcile(merged, { key: "id" }))
        setStore("session", "cursor", sessionID, next)
        rebuildIndex(sessionID, merged)
      })
      return true
    })()
      .catch((error) => {
        if (!signal?.aborted) throw error
        return undefined
      })
      .finally(() => setStore("session", "loadingMore", sessionID, false))
    track(loadMoreInflight, sessionID, run)
    await run
  }

  async function syncPending(sessionID: string) {
    if (deleted.has(sessionID)) return
    await sync.run(`session.pending:${sessionID}`, async () => {
      const res = await config.api().session.inbox.list({ sessionID })
      if (deleted.has(sessionID)) return
      const fetched = res.data
      batch(() => {
        const local = (store.session.pending[sessionID] ?? []).filter(
          (item) => outbox.has(item.id) && !fetched.some((f) => f.id === item.id),
        )
        setStore("session", "pending", sessionID, reconcile([...fetched, ...local], { key: "id" }))
      })
    })
  }

  async function syncPermissions(sessionID: string) {
    if (deleted.has(sessionID)) return
    await sync.run(`session.permission:${sessionID}`, async () => {
      const res = await config.api().session.permission.list({ sessionID })
      if (deleted.has(sessionID)) return
      setStore("session", "permission", sessionID, reconcile(res.data, { key: "id" }))
    })
  }

  async function syncForms(sessionID: string, ref?: LocationRef) {
    if (deleted.has(sessionID)) return
    await sync.run(`session.form:${sessionID}`, async () => {
      const res = await config.api().session.form.list({ sessionID, location: ref })
      if (deleted.has(sessionID)) return
      const withLoc: FormWithLocation[] = res.data.map((form) => (ref ? { ...form, location: ref } : form))
      setStore("session", "form", sessionID, reconcile(withLoc, { key: "id" }))
    })
  }

  async function restoreFiles(): Promise<void[]> {
    const tasks: Promise<void>[] = []
    for (const [sessionID, ids] of omittedMessages.entries()) {
      for (const messageID of [...ids]) {
        ids.delete(messageID)
        tasks.push(
          config
            .api()
            .session.message.get({ sessionID, messageID })
            .then((res) => {
              updateMessages(sessionID, (draft, idx) => {
                const pos = idx.get(messageID)
                if (pos !== undefined) draft[pos] = res.data
              })
            })
            .catch(() => {}),
        )
      }
      if (ids.size === 0) omittedMessages.delete(sessionID)
    }
    return Promise.all(tasks)
  }

  function handleEvent(event: MiEvent) {
    const d = event.data ?? {}
    switch (event.type) {
      case "server.connected": {
        const reconnecting = connectedOnce
        connectedOnce = true
        if (reconnecting) {
          sync.invalidate("projects")
          sync.invalidatePrefix("location.")
        }
        refresh(syncProjects)
        refresh(syncActiveSessions)
        refresh(() => syncLocationInfo(defaultRef))
        refresh(() => syncLocation(defaultRef))
        if (reconnecting) {
          for (const sid of Object.keys(store.session.info)) {
            sync.invalidate(`session:${sid}`)
            sync.invalidate(`session.permission:${sid}`)
            sync.invalidate(`session.form:${sid}`)
            const loaded =
              store.session.message[sid] !== undefined ||
              store.session.status[sid] === "running" ||
              (store.session.permission[sid]?.length ?? 0) > 0 ||
              (store.session.form[sid]?.length ?? 0) > 0
            if (!loaded) continue
            refresh(() => syncSessionInfo(sid))
            refresh(() => syncPermissions(sid))
            refresh(() => syncForms(sid))
          }
        }
        return
      }
      case "project.updated": {
        if (d.id) setStore("project", d.id, reconcile(d as Project))
        return
      }
      case "session.created": {
        const sid = d.sessionID as string | undefined
        if (!sid) return
        deleted.delete(sid)
        const existing = store.session.info[sid]
        const info: SessionInfo = {
          id: sid,
          ...(d.parentID ? { parentID: d.parentID } : existing?.parentID ? { parentID: existing.parentID } : {}),
          projectID: d.projectID ?? existing?.projectID ?? "",
          agent: d.agent ?? existing?.agent,
          model: d.model ?? existing?.model,
          cost: existing?.cost ?? 0,
          tokens: existing?.tokens ?? { ...ZERO_TOKENS, cache: { ...ZERO_TOKENS.cache } },
          time: existing?.time ?? { created: event.created ?? Date.now(), updated: event.created ?? Date.now() },
          ...(d.title ? { title: d.title } : existing?.title ? { title: existing.title } : {}),
          ...(existing?.metadata ? { metadata: existing.metadata } : {}),
          location: d.location ?? existing?.location ?? { directory: config.directory },
        }
        setStore("session", "missing", sid, undefined)
        setStore("session", "info", sid, reconcile(info))
        return
      }
      case "session.deleted": {
        if (d.sessionID) removeSession(d.sessionID)
        return
      }
      case "session.renamed": {
        if (!d.sessionID) return
        if (store.session.info[d.sessionID]) {
          setStore("session", "info", d.sessionID, "title", d.title)
        } else if (sync.has(`session:${d.sessionID}`)) {
          sync.invalidate(`session:${d.sessionID}`)
          refresh(() =>
            syncSessionInfo(d.sessionID).then(() => {
              if (store.session.info[d.sessionID]) {
                setStore("session", "info", d.sessionID, "title", d.title)
              }
            }),
          )
        }
        return
      }
      case "session.agent.selected": {
        if (d.sessionID && store.session.info[d.sessionID]) {
          setStore("session", "info", d.sessionID, "agent", d.agent)
        }
        return
      }
      case "session.model.selected": {
        if (d.sessionID && store.session.info[d.sessionID]) {
          setStore("session", "info", d.sessionID, "model", d.model)
        }
        return
      }
      case "session.moved": {
        if (d.sessionID && store.session.info[d.sessionID]) {
          batch(() => {
            if (d.location) setStore("session", "info", d.sessionID, "location", d.location)
            if (d.projectID) setStore("session", "info", d.sessionID, "projectID", d.projectID)
          })
        }
        return
      }
      case "session.archived": {
        if (d.sessionID && store.session.info[d.sessionID]) {
          setStore("session", "info", d.sessionID, "time", "archived", event.created ?? Date.now())
        }
        return
      }
      case "session.unarchived": {
        if (d.sessionID && store.session.info[d.sessionID]) {
          setStore("session", "info", d.sessionID, "time", "archived", undefined)
        }
        return
      }
      case "session.metadata.updated": {
        if (d.sessionID && store.session.info[d.sessionID]) {
          setStore("session", "info", d.sessionID, "metadata", d.metadata)
        }
        return
      }
      case "session.usage.updated": {
        if (d.sessionID && store.session.info[d.sessionID]) {
          batch(() => {
            if (typeof d.cost === "number") setStore("session", "info", d.sessionID, "cost", d.cost)
            if (d.tokens) setStore("session", "info", d.sessionID, "tokens", d.tokens)
          })
        }
        return
      }
      case "session.viewed": {
        if (d.sessionID && (store.session.info[d.sessionID] || sync.has(`session:${d.sessionID}`))) {
          sync.invalidate(`session:${d.sessionID}`)
          refresh(() => syncSessionInfo(d.sessionID))
        }
        return
      }
      case "session.revert.staged": {
        if (d.sessionID && store.session.info[d.sessionID]) {
          setStore("session", "info", d.sessionID, "revert", d.revert)
        }
        return
      }
      case "session.revert.cleared": {
        if (d.sessionID && store.session.info[d.sessionID]) {
          setStore("session", "info", d.sessionID, "revert", undefined)
        }
        return
      }
      case "session.revert.committed": {
        const sid = d.sessionID as string
        const to = d.to as string
        if (store.session.info[sid]) setStore("session", "info", sid, "revert", undefined)
        const pending = store.session.pending[sid] ?? []
        if (pending.length) {
          setStore(
            "session",
            "pending",
            sid,
            pending.filter((item) => item.id < to),
          )
          sync.invalidate(`session.pending:${sid}`)
          refresh(() => syncPending(sid))
        }
        if (messageIndex.get(sid)?.has(to)) {
          updateMessages(sid, (draft, idx) => {
            const pos = idx.get(to)
            if (pos === undefined) return
            for (const item of draft.splice(pos)) idx.delete(item.id)
          })
          return
        }
        if (!store.session.message[sid]?.length) return
        updateMessages(sid, (draft, idx) => {
          const inputs = new Set(result.session.input.list(sid))
          const kept = draft.filter((item) => outbox.has(item.id) || inputs.has(item.id))
          draft.splice(0, draft.length, ...kept)
          idx.clear()
          kept.forEach((item, pos) => idx.set(item.id, pos))
        })
        sync.invalidate(`session.message:${sid}`)
        refresh(() => syncMessages(sid))
        return
      }
      case "session.inbox.enqueued": {
        const sid = d.sessionID as string
        const inboxID = d.inboxID as string
        outbox.delete(inboxID)
        const item: SessionInboxInfo = {
          id: inboxID,
          sessionID: sid,
          time: { created: event.created ?? Date.now() },
          ...d.item,
        }
        admitLocal(item)
        return
      }
      case "session.inbox.delivered": {
        const sid = d.sessionID as string
        const inboxID = d.inboxID as string
        const admitted = result.session.input.has(sid, inboxID)
        removePending(sid, inboxID)
        updateMessages(sid, (draft, idx) => {
          const pos = idx.get(inboxID)
          if (pos === undefined) return
          const existing = draft[pos]
          if (!existing || !admitted) return
          existing.time.created = event.created ?? Date.now()
          draft.splice(pos, 1)
          draft.push(existing)
          reindexFrom(draft, idx, pos)
        })
        return
      }
      case "session.inbox.delivery.changed": {
        updatePendingDelivery(d.sessionID, d.inboxID, d.delivery)
        return
      }
      case "session.inbox.cancelled": {
        retractLocal(d.sessionID, d.inboxID)
        return
      }
      case "session.synthetic": {
        insertMessage(d.sessionID, {
          id: messageIdFromEvent(event.id),
          type: "synthetic",
          text: d.text,
          description: d.description,
          metadata: d.metadata,
          time: { created: event.created ?? Date.now() },
        })
        return
      }
      case "session.shell.started": {
        insertMessage(d.sessionID, {
          id: messageIdFromEvent(event.id),
          type: "shell",
          shellID: d.shell.id,
          command: d.shell.command,
          status: d.shell.status,
          exit: d.shell.exit,
          metadata: d.shell.metadata?.background === true ? { background: true } : undefined,
          time: { created: event.created ?? Date.now() },
        })
        return
      }
      case "session.shell.ended": {
        if (!store.session.message[d.sessionID]) return
        updateMessages(d.sessionID, (draft) => {
          const match = draft.findLast((item) => item.type === "shell" && item.shellID === d.shell.id)
          if (match?.type !== "shell") return
          match.status = d.shell.status
          match.exit = d.shell.exit
          match.output = d.output
          match.time.completed = event.created ?? Date.now()
        })
        return
      }
      case "session.step.started": {
        const sid = d.sessionID as string
        const mid = d.assistantMessageID as string
        updateMessages(sid, (draft, idx) => {
          const pos = idx.get(mid)
          const existing = pos === undefined ? undefined : draft[pos]
          if (existing?.type === "assistant") {
            existing.agent = d.agent
            existing.model = d.model
            existing.retry = undefined
            existing.error = undefined
            existing.finish = undefined
            return
          }
          appendMessage(draft, idx, {
            id: mid,
            type: "assistant",
            agent: d.agent,
            model: d.model,
            content: [],
            time: { created: d.started ?? event.created ?? Date.now() },
          })
        })
        return
      }
      case "session.step.first-token": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          a.time.firstToken = event.created ?? Date.now()
        })
        return
      }
      case "session.step.streamed": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          a.time.streamed = event.created ?? Date.now()
        })
        return
      }
      case "session.step.ended": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          a.finish = d.finish
          a.cost = d.cost
          a.tokens = d.tokens
          a.time.completed = event.created ?? Date.now()
        })
        return
      }
      case "session.step.failed": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          a.error = d.error
          a.time.completed = event.created ?? Date.now()
        })
        return
      }
      case "session.retry.scheduled": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          a.retry = { attempt: d.attempt, at: d.at, error: d.error }
        })
        return
      }
      case "session.text.started": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          a.content.push({ type: "text", text: "" })
        })
        return
      }
      case "session.text.delta": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          let part = a.content.findLast((p) => p.type === "text")
          if (!part) {
            part = { type: "text", text: "" }
            a.content.push(part)
          }
          if (part.type === "text") part.text += d.delta ?? ""
        })
        return
      }
      case "session.text.ended": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          const part = a.content.findLast((p) => p.type === "text")
          if (part?.type === "text" && typeof d.text === "string") part.text = d.text
        })
        return
      }
      case "session.reasoning.started": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          a.content.push({ type: "reasoning", text: "", time: { created: event.created ?? Date.now() } })
        })
        return
      }
      case "session.reasoning.delta": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          let part = a.content.findLast((p) => p.type === "reasoning" && !p.time?.completed)
          if (!part) {
            part = { type: "reasoning", text: "", time: { created: event.created ?? Date.now() } }
            a.content.push(part)
          }
          if (part.type === "reasoning") part.text += d.delta ?? ""
        })
        return
      }
      case "session.reasoning.ended": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          const part = a.content.findLast((p) => p.type === "reasoning" && !p.time?.completed)
          if (part?.type === "reasoning") {
            if (typeof d.text === "string") part.text = d.text
            part.time = { created: part.time?.created ?? event.created ?? Date.now(), completed: event.created ?? Date.now() }
          }
        })
        return
      }
      case "session.tool.input.started": {
        editAssistant(d.sessionID, d.assistantMessageID, (a) => {
          if (a.content.some((p) => p.type === "tool" && p.id === d.id)) return
          a.content.push({
            type: "tool",
            id: d.id,
            name: d.name,
            state: { status: "streaming", input: "" },
            time: { created: event.created ?? Date.now() },
          })
        })
        return
      }
      case "session.tool.input.delta": {
        editTool(d.sessionID, d.assistantMessageID, d.id, (tool) => {
          if (tool.state.status === "streaming") tool.state.input += d.delta ?? ""
        })
        return
      }
      case "session.tool.called": {
        editTool(d.sessionID, d.assistantMessageID, d.id, (tool) => {
          tool.executed = d.executed
          tool.state = { status: "running", input: d.input ?? {}, metadata: {} }
          tool.time.ran = event.created ?? Date.now()
        })
        return
      }
      case "session.tool.progress": {
        editTool(d.sessionID, d.assistantMessageID, d.id, (tool) => {
          if (tool.state.status === "running") {
            tool.state.metadata = d.metadata ?? tool.state.metadata
            if (d.data !== undefined) tool.state.data = d.data
          }
        })
        return
      }
      case "session.tool.success": {
        editTool(d.sessionID, d.assistantMessageID, d.id, (tool) => {
          const input = tool.state.status === "streaming" ? {} : tool.state.input
          let content: ToolContent[] = d.content ?? [{ type: "text", text: "" }]
          if (shouldOmitToolData()) {
            const stripped = omitFileData(content)
            if (stripped.omitted) markOmitted(d.sessionID, d.assistantMessageID)
            content = stripped.content
          }
          tool.executed = d.executed
          tool.state = {
            status: "completed",
            input,
            content: content as [ToolContent, ...ToolContent[]],
            ...(d.metadata !== undefined ? { metadata: d.metadata } : {}),
          }
          tool.time.completed = event.created ?? Date.now()
        })
        return
      }
      case "session.tool.failed": {
        editTool(d.sessionID, d.assistantMessageID, d.id, (tool) => {
          const input = tool.state.status === "streaming" ? {} : tool.state.input
          let content: ToolContent[] | undefined = d.content
          if (content && shouldOmitToolData()) {
            const stripped = omitFileData(content)
            if (stripped.omitted) markOmitted(d.sessionID, d.assistantMessageID)
            content = stripped.content
          }
          tool.executed = d.executed
          tool.state = {
            status: "error",
            input,
            error: d.error,
            ...(content ? { content: content as [ToolContent, ...ToolContent[]] } : {}),
            ...(d.metadata !== undefined ? { metadata: d.metadata } : {}),
          }
          tool.time.completed = event.created ?? Date.now()
        })
        return
      }
      case "session.execution.started": {
        setStore("session", "status", d.sessionID, "running")
        if (store.session.info[d.sessionID] || sync.has(`session:${d.sessionID}`)) {
          sync.invalidate(`session:${d.sessionID}`)
          refresh(() => syncSessionInfo(d.sessionID))
        }
        return
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        const sid = d.sessionID as string
        setStore("session", "status", sid, "idle")
        updateMessages(sid, (draft) => {
          const latest = draft.findLast((m) => m.type === "assistant")
          if (latest?.type === "assistant") latest.retry = undefined
        })
        if (event.type === "session.execution.interrupted" && d.reason === "shutdown") return
        insertMessage(sid, {
          id: messageIdFromEvent(event.id),
          type: "idle",
          outcome:
            event.type === "session.execution.succeeded"
              ? "succeeded"
              : event.type === "session.execution.failed"
                ? "failed"
                : "interrupted",
          ...(event.type === "session.execution.failed" ? { error: d.error } : {}),
          time: { created: event.created ?? Date.now() },
        })
        if (
          store.session.message[sid]?.some(
            (item) =>
              item.type === "assistant" &&
              item.content.some(
                (part) => part.type === "tool" && (part.state.status === "streaming" || part.state.status === "running"),
              ),
          )
        ) {
          sync.invalidate(`session.message:${sid}`)
          refresh(() => syncMessages(sid))
        }
        if (store.session.info[sid] || sync.has(`session:${sid}`)) {
          sync.invalidate(`session:${sid}`)
          refresh(() => syncSessionInfo(sid))
        }
        // Refresh usage limits after a turn completes.
        const loc = store.session.info[sid]?.location
        refresh(() => refreshUsage(loc))
        return
      }
      case "session.compaction.started": {
        if (d.inputID) removePending(d.sessionID, d.inputID)
        insertMessage(d.sessionID, {
          id: d.inputID ?? messageIdFromEvent(event.id),
          type: "compaction",
          status: "running",
          reason: d.reason ?? "manual",
          summary: "",
          time: { created: event.created ?? Date.now() },
        })
        return
      }
      case "session.compaction.delta": {
        updateMessages(d.sessionID, (draft) => {
          const cur = draft.findLast((m) => m.type === "compaction" && m.status === "running")
          if (cur?.type === "compaction" && cur.status === "running") cur.summary += d.text ?? ""
        })
        return
      }
      case "session.compaction.ended": {
        updateMessages(d.sessionID, (draft, idx) => {
          const pos = draft.findLastIndex((m) => m.type === "compaction" && m.status === "running")
          const cur = draft[pos]
          if (cur?.type === "compaction") {
            Object.assign(cur, {
              status: "completed",
              reason: d.reason ?? cur.reason,
              model: d.model,
              summary: d.text ?? (cur.status !== "failed" ? cur.summary : ""),
              cost: d.cost,
              tokens: d.tokens,
            })
            return
          }
          appendMessage(draft, idx, {
            id: messageIdFromEvent(event.id),
            type: "compaction",
            status: "completed",
            reason: d.reason ?? "manual",
            model: d.model,
            summary: d.text ?? "",
            cost: d.cost,
            tokens: d.tokens,
            time: { created: event.created ?? Date.now() },
          })
        })
        return
      }
      case "session.compaction.failed": {
        if (d.inputID) removePending(d.sessionID, d.inputID)
        updateMessages(d.sessionID, (draft, idx) => {
          const pos = draft.findLastIndex((m) => m.type === "compaction" && m.status === "running")
          const cur = draft[pos]
          const failed: SessionMessageInfo = {
            id: cur?.id ?? d.inputID ?? messageIdFromEvent(event.id),
            type: "compaction",
            status: "failed",
            reason: d.reason ?? "manual",
            error: d.error,
            cost: d.cost,
            tokens: d.tokens,
            time: cur?.type === "compaction" ? cur.time : { created: event.created ?? Date.now() },
          }
          if (cur?.type === "compaction") draft[pos] = failed
          else appendMessage(draft, idx, failed)
        })
        return
      }
      case "permission.asked": {
        const sid = d.sessionID as string
        if (store.session.permission[sid]?.some((r) => r.id === d.id)) return
        setStore("session", "permission", sid, [...(store.session.permission[sid] ?? []), d as PermissionRequest])
        return
      }
      case "permission.replied": {
        removePermission(d.sessionID, d.requestID)
        return
      }
      case "form.created": {
        const form = d.form as FormWithLocation | undefined
        if (!form) return
        const sid = form.sessionID
        if (store.session.form[sid]?.some((f) => f.id === form.id)) return
        setStore("session", "form", sid, [
          ...(store.session.form[sid] ?? []),
          event.location ? { ...form, location: event.location } : form,
        ])
        return
      }
      case "form.replied":
      case "form.cancelled": {
        removeForm(d.sessionID, d.id)
        return
      }
      case "provider.updated": {
        providerRes.invalidate(event.location)
        modelRes.invalidate(event.location)
        usageRes.invalidate(event.location)
        refresh(() => providerRes.sync(event.location))
        refresh(() => modelRes.sync(event.location))
        refresh(() => usageRes.sync(event.location))
        return
      }
      case "model.updated": {
        modelRes.invalidate(event.location)
        refresh(() => modelRes.sync(event.location))
        return
      }
      case "agent.updated": {
        agentRes.invalidate(event.location)
        refresh(() => agentRes.sync(event.location))
        return
      }
      case "command.updated": {
        commandRes.invalidate(event.location)
        refresh(() => commandRes.sync(event.location))
        return
      }
      case "skill.updated": {
        skillRes.invalidate(event.location)
        refresh(() => skillRes.sync(event.location))
        return
      }
      case "vcs.branch.updated": {
        vcsRes.invalidate(event.location)
        refresh(() => vcsRes.sync(event.location))
        return
      }
      case "shell.created": {
        const info = d.info as ShellInfo | undefined
        if (info?.id) {
          setStore("shell", info.id, { ...info, location: event.location ?? defaultRef })
        }
        return
      }
      case "shell.exited":
      case "shell.deleted": {
        if (d.id) setStore("shell", d.id, undefined)
        return
      }
    }
  }

  onCleanup(config.event.listen(({ details }) => handleEvent(details)))

  function sequence<Value>(
    sessionID: string,
    send: () => Promise<Value>,
    prepare?: () => Promise<unknown>,
    gate?: Promise<unknown>,
  ): Promise<Value> {
    const createPromise = creating.get(sessionID)
    const prev = sending.get(sessionID)
    const request = Promise.resolve()
      .then(() => Promise.all([gate, createPromise, prev]))
      .then(() => prepare?.())
      .then(send)
    track(
      sending,
      sessionID,
      request.catch(() => {}),
    )
    return request
  }

  const result = {
    on: config.event.on,
    listen: config.event.listen,
    session: {
      list: (): SessionInfo[] => sessions(),
      get: (sessionID: string): SessionInfo | undefined => store.session.info[sessionID],
      missing: (sessionID: string): boolean => store.session.missing[sessionID] === true,
      forget: (sessionID: string) => removeSession(sessionID),
      creating: (sessionID: string): boolean => creating.has(sessionID),
      remember: (info: SessionInfo) => {
        batch(() => {
          deleted.delete(info.id)
          setStore("session", "missing", info.id, undefined)
          setStore("session", "info", info.id, reconcile(info))
          sync.complete(`session:${info.id}`)
        })
      },
      setStatus: (sessionID: string, status: DataSessionStatus) => setStore("session", "status", sessionID, status),
      root: resolveRoot,
      family: familyOf,
      evict: evictSession,
      cost: (sessionID: string): number => store.session.info[sessionID]?.cost ?? 0,
      status: (sessionID: string): DataSessionStatus => store.session.status[sessionID] ?? "idle",
      active: (): string[] =>
        Object.entries(store.session.status)
          .filter(([, s]) => s === "running")
          .map(([id]) => id),
      input: {
        list: (sessionID: string): string[] =>
          (store.session.pending[sessionID] ?? [])
            .filter((item) => item.type === "user" || item.type === "synthetic")
            .map((item) => item.id),
        has: (sessionID: string, inboxID: string): boolean =>
          (store.session.pending[sessionID] ?? []).some(
            (item) => (item.type === "user" || item.type === "synthetic") && item.id === inboxID,
          ),
      },
      pending: {
        list: (sessionID: string): SessionInboxInfo[] => store.session.pending[sessionID] ?? [],
        status: (sessionID: string, inboxID: string): DataPendingStatus | undefined => {
          const item = (store.session.pending[sessionID] ?? []).find((entry) => entry.id === inboxID)
          if (!item) return undefined
          if (item.delivery === "queue") return "queued"
          return store.session.status[sessionID] === "running" ? "steering" : "starting"
        },
        sync: syncPending,
        invalidate: (sessionID: string) => sync.invalidate(`session.pending:${sessionID}`),
      },
      create: (input: {
        id?: string
        title?: string
        agent?: string
        model?: ModelRef
        metadata?: { permissionMode?: string }
        location?: LocationRef
        projectID?: string
      }) => {
        const id = input.id ?? `ses_${crypto.randomUUID()}`
        const now = Date.now()
        deleted.delete(id)
        const optimistic: SessionInfo = {
          id,
          projectID: input.projectID ?? store.location[refKey(input.location)]?.info?.project.id ?? "",
          agent: input.agent ?? "build",
          model: input.model,
          cost: 0,
          tokens: { ...ZERO_TOKENS, cache: { ...ZERO_TOKENS.cache } },
          time: { created: now, updated: now },
          ...(input.title ? { title: input.title } : {}),
          ...(input.metadata ? { metadata: input.metadata } : {}),
          location: { directory: input.location?.directory ?? config.directory },
        }
        setStore("session", "info", id, reconcile(optimistic))
        sync.complete(`session:${id}`)
        sync.complete(`session.family:${id}`)
        sync.complete(`session.message:${id}`)
        sync.complete(`session.pending:${id}`)
        sync.complete(`session.permission:${id}`)
        sync.complete(`session.form:${id}`)
        const request = Promise.resolve()
          .then(() =>
            config.api().session.create({
              id,
              title: input.title,
              agent: input.agent,
              model: input.model,
              metadata: input.metadata,
              location: input.location,
            }),
          )
          .then((created) => {
            setStore("session", "info", created.id, reconcile(created))
            return created
          })
          .catch((error) => {
            removeSession(id, false)
            throw error
          })
        track(creating, id, request)
        return { id, request }
      },
      compact: (input: { sessionID: string; model?: ModelRef }): Promise<SessionInboxCompaction> => {
        const active = compacting.get(input.sessionID)
        if (active) return active
        const id = `msg_${crypto.randomUUID()}`
        const item: SessionInboxCompaction = {
          id,
          sessionID: input.sessionID,
          time: { created: Date.now() },
          type: "compaction",
          delivery: "steer",
          payload: input.model ? { model: input.model } : {},
        }
        outbox.add(id)
        admitLocal(item)
        const request = sequence(input.sessionID, async () => {
          if (input.model) {
            await config.api().session.switchModel({ sessionID: input.sessionID, model: input.model })
          }
          const res = await config.api().session.compact({ sessionID: input.sessionID, id, model: input.model })
          return res.data
        }).then(
          (data) => {
            outbox.delete(id)
            return data
          },
          (error) => {
            outbox.delete(id)
            removePending(input.sessionID, id)
            throw error
          },
        )
        track(compacting, input.sessionID, request)
        return request
      },
      sequence,
      prompt: async (
        input: SessionPromptInput & { gate?: Promise<unknown>; prepare?: () => Promise<unknown> },
      ): Promise<SessionInboxUser> => {
        const id = input.id ?? `msg_${crypto.randomUUID()}`
        const delivery: SessionInboxDelivery = input.delivery ?? "steer"
        const item: SessionInboxUser = {
          id,
          sessionID: input.sessionID,
          time: { created: Date.now() },
          type: "user",
          delivery,
          payload: {
            text: input.text ?? "",
            ...(input.files?.length ? { files: optimisticFiles(input.files) } : {}),
            ...(input.agents?.length ? { agents: input.agents } : {}),
            ...(input.skills?.length
              ? { skills: input.skills.map((s) => ({ id: s.id, name: s.id, ...(s.mention ? { mention: s.mention } : {}) })) }
              : {}),
          },
        }
        outbox.add(id)
        admitLocal(item)
        try {
          const res = await sequence(
            input.sessionID,
            () =>
              config.api().session.prompt({
                sessionID: input.sessionID,
                id,
                text: input.text,
                files: input.files,
                agents: input.agents,
                skills: input.skills,
                delivery,
              }),
            input.prepare,
            input.gate,
          )
          outbox.delete(id)
          return res.data
        } catch (error) {
          outbox.delete(id)
          retractLocal(input.sessionID, id)
          throw error
        }
      },
      sync: syncSessionInfo,
      invalidate: (sessionID: string) => sync.invalidate(`session:${sessionID}`),
      message: {
        list: (sessionID: string): SessionMessageInfo[] => store.session.message[sessionID] ?? [],
        get: (sessionID: string, messageID: string): SessionMessageInfo | undefined => {
          const pos = messageIndex.get(sessionID)?.get(messageID)
          return pos === undefined ? undefined : store.session.message[sessionID]?.[pos]
        },
        restoreFiles,
        sync: syncMessages,
        more: (sessionID: string): boolean => Boolean(store.session.cursor[sessionID]),
        loading: (sessionID: string): boolean => store.session.loadingMore[sessionID] === true,
        loadMore: loadMoreMessages,
        invalidate: (sessionID: string) => sync.invalidate(`session.message:${sessionID}`),
      },
      permission: {
        list: (sessionID: string): PermissionRequest[] => store.session.permission[sessionID] ?? [],
        sessions: (): string[] =>
          Object.entries(store.session.permission)
            .filter(([, list]) => (list?.length ?? 0) > 0)
            .map(([id]) => id),
        sync: syncPermissions,
        invalidate: (sessionID: string) => sync.invalidate(`session.permission:${sessionID}`),
        reply: async (input: PermissionReplyInput) => {
          await config.api().session.permission.reply(input)
          removePermission(input.sessionID, input.requestID)
        },
      },
      form: {
        list: (sessionID: string, _ref?: LocationRef): FormWithLocation[] | undefined => store.session.form[sessionID],
        sessions: (): string[] =>
          Object.entries(store.session.form)
            .filter(([, list]) => (list?.length ?? 0) > 0)
            .map(([id]) => id),
        sync: syncForms,
        invalidate: (sessionID: string, _ref?: LocationRef) => sync.invalidate(`session.form:${sessionID}`),
        reply: (input: SessionFormReplyInput, ref?: LocationRef) =>
          settleForm(
            input.sessionID,
            input.formID,
            ref,
            config.api().session.form.reply({ ...input, location: ref }),
          ),
        cancel: (input: SessionFormCancelInput, ref?: LocationRef) =>
          settleForm(
            input.sessionID,
            input.formID,
            ref,
            config.api().session.form.cancel({ ...input, location: ref }),
          ),
      },
    },
    project: {
      list: (): Project[] => Object.values(store.project).filter((p): p is Project => p !== undefined),
      get: (projectID: string): Project | undefined => store.project[projectID],
      sync: syncProjects,
      invalidate: () => sync.invalidate("projects"),
    },
    shell: {
      list: () => Object.values(store.shell).filter((s): s is ShellInfo & { location: LocationRef } => s !== undefined),
      get: (id: string) => store.shell[id],
    },
    location: {
      info: (ref?: LocationRef): LocationPublicInfo | undefined => store.location[refKey(ref)]?.info,
      default: (): LocationRef => defaultRef,
      syncInfo: syncLocationInfo,
      sync: syncLocation,
      invalidate: (ref?: LocationRef) => sync.invalidatePrefix(`location.`),
      config: { list: configRes.get, sync: configRes.sync, invalidate: configRes.invalidate },
      vcs: { info: vcsRes.get, sync: vcsRes.sync, invalidate: vcsRes.invalidate },
      usage: { limits: usageRes.get, sync: usageRes.sync, refresh: refreshUsage, invalidate: usageRes.invalidate },
      agent: { list: agentRes.get, sync: agentRes.sync, invalidate: agentRes.invalidate },
      command: { list: commandRes.get, sync: commandRes.sync, invalidate: commandRes.invalidate },
      model: { list: modelRes.get, sync: modelRes.sync, invalidate: modelRes.invalidate },
      provider: { list: providerRes.get, sync: providerRes.sync, invalidate: providerRes.invalidate },
      skill: { list: skillRes.get, sync: skillRes.sync, invalidate: skillRes.invalidate },
    },
  }

  return result
}

export type Data = ReturnType<typeof createData>
