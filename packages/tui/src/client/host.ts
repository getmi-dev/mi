// Direct in-process MiClient backed by Mi's `HostConnection` (no HTTP, no SSE, no bridge).
import { statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { batch } from "solid-js"
import {
  MODES,
  TRANSCRIPT_EVENTS,
  eventSessionId,
  modeOf,
  parsePatch,
  type HarnessEntry,
  type HostConnection,
  type HostEvent,
  type Mode,
} from "@mi-code/core"
import { savePromptFiles } from "./attachments"
import * as Catalog from "./catalog"
import { Files } from "./files"
import {
  MiClientError,
  type LocationRef,
  type MiClient,
  type MiEvent,
  type MiEventInput,
  type ModelRef,
  type Project,
  type PromptFileInput,
  type SessionInboxDelivery,
  type SessionInboxUser,
} from "./types"
import { gitBranch, gitVcsStatus, linkedWorktrees, projectId, removeGitWorktree } from "./vcs"

export const HARNESS_UPDATED_EVENT = "harness.updated"

const CATALOG_EVENTS = new Set(["provider.updated", "model.updated", "command.updated", "skill.updated"])
const MAX_FILES_CACHE = 8
const MAX_DIRECTORIES = 64
const MAX_WATCHED_SESSIONS = 12
const MAX_WORKTREES_CACHE = 32
const WORKTREES_TTL_MS = 10_000

export interface HostClientAdapterOptions {
  readonly host: HostConnection
  readonly directory: string
  readonly env?: Readonly<Record<string, string>>
  readonly mode?: Mode
  readonly version?: string
  readonly dataDir: string
  readonly shared?: MiClientSharedCache
  readonly log?: (message: string, extra?: unknown) => void
}

/** Shared per-daemon cache for read-only repo file indexes, linked worktrees, and `harness.list`. */
export class MiClientSharedCache {
  private readonly filesCache = new Map<string, Files>()
  private readonly worktreesCache = new Map<string, { readonly at: number; readonly promise: Promise<string[]> }>()
  private harnessList: Promise<ReadonlyArray<HarnessEntry>> | undefined

  filesFor(directory: string): Files {
    const key = path.resolve(directory)
    const existing = this.filesCache.get(key)
    if (existing) {
      this.filesCache.delete(key)
      this.filesCache.set(key, existing)
      return existing
    }
    const instance = new Files(key)
    this.filesCache.set(key, instance)
    if (this.filesCache.size > MAX_FILES_CACHE) {
      const oldest = this.filesCache.keys().next().value
      if (oldest !== undefined) {
        this.filesCache.get(oldest)?.dispose()
        this.filesCache.delete(oldest)
      }
    }
    return instance
  }

  harnesses(load: () => Promise<ReadonlyArray<HarnessEntry>>): Promise<ReadonlyArray<HarnessEntry>> {
    if (!this.harnessList) {
      const pending = load().catch((error: unknown) => {
        if (this.harnessList === pending) this.harnessList = undefined
        throw error
      })
      this.harnessList = pending
    }
    return this.harnessList
  }

  invalidateHarnesses() {
    this.harnessList = undefined
  }

  invalidateWorktrees(directory: string) {
    this.worktreesCache.delete(path.resolve(directory))
  }

  linkedWorktrees(directory: string, now = Date.now()): Promise<string[]> {
    const key = path.resolve(directory)
    const existing = this.worktreesCache.get(key)
    if (existing && now - existing.at < WORKTREES_TTL_MS) {
      this.worktreesCache.delete(key)
      this.worktreesCache.set(key, existing)
      return existing.promise
    }
    const promise = linkedWorktrees(key).catch((error: unknown) => {
      if (this.worktreesCache.get(key)?.promise === promise) this.worktreesCache.delete(key)
      throw error
    })
    this.worktreesCache.set(key, { at: now, promise })
    if (this.worktreesCache.size > MAX_WORKTREES_CACHE) {
      const oldest = this.worktreesCache.keys().next().value
      if (oldest !== undefined) this.worktreesCache.delete(oldest)
    }
    return promise
  }

  dispose() {
    for (const files of this.filesCache.values()) files.dispose()
    this.filesCache.clear()
    this.worktreesCache.clear()
    this.harnessList = undefined
  }
}

async function withSessionViewFallback<T>(
  host: HostConnection,
  method: string,
  id: string,
  call: () => Promise<T>,
  pick: (view: Awaited<ReturnType<HostConnection["call"] & ((m: "session.view", p: { id: string }) => any)>>) => T,
): Promise<T> {
  try {
    return await call()
  } catch (error) {
    if (!(error instanceof Error) || error.message !== `Unknown method ${method}`) throw error
    return pick(await host.call("session.view", { id }))
  }
}

export function createHostClient(options: HostClientAdapterOptions): MiClient {
  const { host, directory, env, shared } = options
  const defaultMode: Mode = options.mode ?? "full-access"
  const version = options.version ?? "dev"
  const startedAt = Date.now()
  const attachmentsDir = path.join(options.dataDir, "attachments")
  const listeners = new Set<(event: MiEvent) => void>()
  const filesCache = new Map<string, Files>()
  const activeDirectories = new Set<string>([directory])
  const watchedSessions = new Set<string>()
  const worktrees = new Set<string>()
  const warnedAgents = new Set<string>()
  const inflightChecks = new Map<string, Promise<void>>()
  let harnessList: Promise<ReadonlyArray<HarnessEntry>> | undefined
  let inflightLimits: Promise<ReadonlyArray<HarnessEntry>> | undefined
  let limitsRefreshedOnBoot = false
  let harnessId: string | undefined
  let sequence = 0

  const rootFiles = shared ? shared.filesFor(directory) : new Files(directory)
  if (!shared) filesCache.set(path.resolve(directory), rootFiles)

  const worktreesPromise = shared ? shared.linkedWorktrees(directory) : linkedWorktrees(directory)
  const worktreesReady = worktreesPromise
    .then((list) => {
      for (const worktree of list) worktrees.add(worktree)
    })
    .catch(() => {})

  function emit(event: MiEventInput) {
    const stamped: MiEvent = {
      ...event,
      id: event.id ?? `evt_${Date.now()}_${++sequence}`,
      created: event.created ?? Date.now(),
    }
    for (const listener of [...listeners]) {
      try {
        listener(stamped)
      } catch (error) {
        options.log?.("event listener failed", { type: event.type, error: String(error) })
      }
    }
  }

  function trackDirectory(dir: string) {
    if (activeDirectories.has(dir)) return
    if (activeDirectories.size >= MAX_DIRECTORIES) {
      for (const entry of activeDirectories) {
        if (entry !== directory) {
          activeDirectories.delete(entry)
          break
        }
      }
    }
    activeDirectories.add(dir)
  }

  function filesFor(dir: string): Files {
    const key = path.resolve(dir)
    trackDirectory(key)
    if (shared) return shared.filesFor(key)
    const existing = filesCache.get(key)
    if (existing) {
      filesCache.delete(key)
      filesCache.set(key, existing)
      return existing
    }
    const instance = new Files(key)
    filesCache.set(key, instance)
    if (filesCache.size > MAX_FILES_CACHE) {
      const oldest = filesCache.keys().next().value
      if (oldest !== undefined) {
        filesCache.get(oldest)?.dispose()
        filesCache.delete(oldest)
      }
    }
    return instance
  }

  function watchSession(id: string) {
    if (!id) return
    if (watchedSessions.has(id)) {
      watchedSessions.delete(id)
      watchedSessions.add(id)
      return
    }
    watchedSessions.add(id)
    if (watchedSessions.size > MAX_WATCHED_SESSIONS) {
      const oldest = watchedSessions.values().next().value
      if (oldest !== undefined) watchedSessions.delete(oldest)
    }
    host.watch?.([...watchedSessions])
  }

  function harnesses() {
    if (shared) return shared.harnesses(() => host.call("harness.list"))
    if (!harnessList) {
      const pending = host.call("harness.list").catch((error: unknown) => {
        if (harnessList === pending) harnessList = undefined
        throw error
      })
      harnessList = pending
    }
    return harnessList
  }

  function invalidateHarnesses() {
    harnessList = undefined
    shared?.invalidateHarnesses()
  }

  function refreshLimits(force = false): Promise<ReadonlyArray<HarnessEntry>> {
    if (!force && inflightLimits) return inflightLimits
    const pending = host
      .call("harness.limits", { ...(force ? { force: true } : {}) })
      .then((updated) => {
        invalidateHarnesses()
        return updated
      })
      .finally(() => {
        if (inflightLimits === pending) inflightLimits = undefined
      })
    inflightLimits = pending
    return pending
  }

  async function currentHarness() {
    const list = await harnesses()
    return list.find((entry) => entry.id === harnessId) ?? list.find((entry) => entry.status?.installed) ?? list[0]
  }

  function emitCatalog(...types: string[]) {
    for (const type of types) {
      for (const dir of activeDirectories) {
        emit({ type, data: {}, location: { directory: dir } })
      }
    }
  }

  function useHarness(id: string) {
    if (harnessId === id) return
    harnessId = id
    emitCatalog("command.updated", "skill.updated")
  }

  function belongsToProject(dir: string): boolean {
    return dir === directory || worktrees.has(dir)
  }

  function existingDirectory(ref?: LocationRef): string {
    const requested = ref?.directory
    const dir = requested ? (path.isAbsolute(requested) ? path.resolve(requested) : (() => { throw new MiClientError("BadRequestError", `${requested} is not an absolute path`) })()) : directory
    let info: ReturnType<typeof statSync>
    try {
      info = statSync(dir)
    } catch {
      throw new MiClientError("LocationNotFoundError", `${dir} does not exist`)
    }
    if (!info.isDirectory()) throw new MiClientError("BadRequestError", `${dir} is not a directory`)
    trackDirectory(dir)
    return dir
  }

  function requestedDirectory(ref?: LocationRef): string {
    const requested = ref?.directory
    if (requested && path.isAbsolute(requested)) {
      const resolved = path.resolve(requested)
      trackDirectory(resolved)
      return resolved
    }
    return directory
  }

  function projectInfo(): Project {
    return {
      id: projectId(directory),
      canonical: directory,
      name: path.basename(directory) || directory,
      time: { created: startedAt, updated: startedAt, active: startedAt },
      sandboxes: [],
    }
  }

  function notify(toast: {
    title?: string
    message: string
    variant: "info" | "success" | "warning" | "error"
    duration?: number
  }) {
    emit({ type: "tui.toast.show", data: { ...toast }, location: { directory } })
  }

  function forward(events: ReadonlyArray<HostEvent>) {
    batch(() => {
      for (const event of events) {
        if (TRANSCRIPT_EVENTS.has(event.type)) {
          const sid = eventSessionId(event)
          if (sid && !watchedSessions.has(sid)) continue
        }
        if (event.type === "session.deleted") {
          const sid = eventSessionId(event)
          if (sid && watchedSessions.delete(sid)) {
            host.watch?.([...watchedSessions])
          }
        }
        const { project: _, ...rest } = event
        if (CATALOG_EVENTS.has(event.type)) {
          invalidateHarnesses()
          for (const dir of activeDirectories) {
            emit({ ...rest, location: { directory: dir } })
          }
          continue
        }
        emit(rest)
      }
    })
  }

  function checkHarnessInBackground(entry: HarnessEntry): Promise<void> {
    const existing = inflightChecks.get(entry.id)
    if (existing) return existing
    const run = (async () => {
      try {
        const updated = await host.call("harness.check", { id: entry.id })
        inflightChecks.delete(entry.id)
        emit({
          type: HARNESS_UPDATED_EVENT,
          data: { harness: Catalog.harnessView(updated, false) },
          location: { directory },
        })
      } catch (error) {
        inflightChecks.delete(entry.id)
        options.log?.("harness check failed", { id: entry.id, error: String(error) })
        emit({
          type: HARNESS_UPDATED_EVENT,
          data: { harness: Catalog.harnessView(entry, false) },
          location: { directory },
        })
      }
    })()
    inflightChecks.set(entry.id, run)
    emit({
      type: HARNESS_UPDATED_EVENT,
      data: { harness: Catalog.harnessView(entry, true) },
      location: { directory },
    })
    return run
  }

  async function sendPrompt(input: {
    sessionID: string
    id?: string
    text: string
    files?: ReadonlyArray<PromptFileInput>
    delivery?: SessionInboxDelivery
  }): Promise<SessionInboxUser> {
    watchSession(input.sessionID)
    const id = input.id ?? `msg_${crypto.randomUUID()}`
    const delivery: SessionInboxDelivery = input.delivery ?? "steer"
    const dir =
      input.files && input.files.length > 0
        ? (
            await withSessionViewFallback(
              host,
              "session.info",
              input.sessionID,
              () => host.call("session.info", { id: input.sessionID }),
              (view) => view.info,
            )
          ).location.directory
        : directory
    const { files, shown } = await savePromptFiles({ files: input.files ?? [], directory: dir, attachmentsDir })
    await host.call("session.prompt", {
      session: input.sessionID,
      id,
      text: input.text,
      files,
      shown,
      delivery,
      ...(env ? { env: { ...env } } : {}),
    })
    const payload = {
      text: input.text,
      ...(shown.length > 0 ? { files: shown as SessionInboxUser["payload"]["files"] } : {}),
    }
    return { id, sessionID: input.sessionID, time: { created: Date.now() }, type: "user", delivery, payload }
  }

  // Scope host stream to [] initially so Home windows don't receive transcript traffic from other windows.
  host.watch?.([])
  const unsubEvents = host.onEvents((events) => forward(events))
  const unsubReconnect = host.onReconnect(() => {
    invalidateHarnesses()
    emit({ type: "server.connected", data: {} })
  })

  return {
    subscribe(listener) {
      listeners.add(listener)
      // Emit initial connected event asynchronously so subscribers always observe connection.
      queueMicrotask(() => {
        if (listeners.has(listener)) {
          listener({ id: "evt_connected", created: Date.now(), type: "server.connected", data: {} })
        }
      })
      return () => {
        listeners.delete(listener)
      }
    },

    close() {
      unsubEvents()
      unsubReconnect()
      listeners.clear()
      for (const files of filesCache.values()) files.dispose()
      filesCache.clear()
    },

    notify,

    async info() {
      return {
        version,
        pid: process.pid,
        urls: [],
        paths: { tmp: path.join(os.tmpdir(), "mi") },
        capabilities: { persistentPty: false },
      }
    },

    location: {
      async get(input) {
        const dir = existingDirectory(input?.location)
        const root = belongsToProject(dir) ? directory : dir
        return { directory: dir, project: { id: projectId(root), directory: root, canonical: root } }
      },
    },

    config: {
      async get() {
        return []
      },
    },

    project: {
      async list() {
        return [projectInfo()]
      },
    },

    file: {
      async find(input) {
        const dir = existingDirectory(input.location)
        const limit = input.limit ?? 50
        return {
          location: { directory: dir },
          data: await filesFor(dir).find(input.query ?? "", input.type, limit),
        }
      },
      async list(input) {
        const dir = existingDirectory(input?.location)
        return {
          location: { directory: dir },
          data: await filesFor(dir).list(input?.path ?? ""),
        }
      },
      async read(input) {
        const dir = existingDirectory(input.location)
        const file = Bun.file(filesFor(dir).resolve(input.path))
        if (!(await file.exists())) throw new MiClientError("FileNotFoundError", "File not found")
        return new Uint8Array(await file.arrayBuffer())
      },
    },

    media: {
      async get() {
        throw new MiClientError("FileNotFoundError", "Media blobs are stored locally on disk")
      },
    },

    vcs: {
      async get(input) {
        const dir = existingDirectory(input?.location)
        return { location: { directory: dir }, data: await gitBranch(dir) }
      },
      async status(input) {
        const dir = existingDirectory(input?.location)
        return { location: { directory: dir }, data: await gitVcsStatus(dir) }
      },
    },

    worktree: {
      async list() {
        const list = await host.call("worktree.list", { project: directory })
        worktrees.clear()
        for (const item of list) worktrees.add(item.directory)
        return list
      },
      async cleanup(input) {
        const result = await host.call("worktree.cleanup", {
          project: directory,
          apply: input.apply,
          manual: input.manual === true,
        })
        if (result.removed.length) {
          for (const removed of result.removed) worktrees.delete(path.resolve(removed))
          shared?.invalidateWorktrees(directory)
          emit({ type: "worktree.updated", data: { projectID: projectId(directory) }, location: { directory } })
        }
        return result
      },
      async remove(input) {
        if (!path.isAbsolute(input.directory)) {
          throw new MiClientError("BadRequestError", `${input.directory} is not an absolute worktree path`)
        }
        const target = path.resolve(input.directory)
        await removeGitWorktree(directory, target, input.force === true)
        worktrees.delete(target)
        shared?.invalidateWorktrees(directory)
        emit({
          type: "worktree.updated",
          data: { projectID: input.projectID?.trim() || projectId(directory) },
          location: { directory },
        })
      },
      async refresh(input) {
        emit({
          type: "worktree.updated",
          data: { projectID: input?.projectID?.trim() || projectId(directory) },
          location: { directory },
        })
      },
    },

    agent: {
      async list(input) {
        const dir = requestedDirectory(input?.location)
        const listed = await host.call("agent.list", { project: directory })
        const fresh = listed.warnings.filter((w) => !warnedAgents.has(w))
        for (const w of fresh) warnedAgents.add(w)
        if (fresh.length) notify({ title: "Agents", message: fresh.join("\n"), variant: "warning" })
        return { location: { directory: dir }, data: Catalog.agents(listed.agents) }
      },
    },

    provider: {
      async list(input) {
        const dir = requestedDirectory(input?.location)
        return { location: { directory: dir }, data: Catalog.providers(await harnesses()) }
      },
    },

    model: {
      async list(input) {
        const dir = requestedDirectory(input?.location)
        return { location: { directory: dir }, data: Catalog.models(await harnesses()) }
      },
      async default(input) {
        const dir = requestedDirectory(input?.location)
        const model = Catalog.defaultModel(await harnesses())
        if (!model) throw new MiClientError("ModelNotFoundError", "No coding agent harness is ready")
        return { location: { directory: dir }, data: model }
      },
    },

    command: {
      async list(input) {
        const dir = requestedDirectory(input?.location)
        return { location: { directory: dir }, data: Catalog.commands(await currentHarness()) }
      },
    },

    skill: {
      async list(input) {
        const dir = requestedDirectory(input?.location)
        return { location: { directory: dir }, data: Catalog.skills(await currentHarness()) }
      },
    },

    usage: {
      async limits(input) {
        const dir = requestedDirectory(input?.location)
        if (input?.refresh) {
          const list = await refreshLimits(true).catch(() => harnesses())
          return { location: { directory: dir }, data: Catalog.usageLimits(list) }
        }
        const list = await harnesses()
        if (!limitsRefreshedOnBoot) {
          limitsRefreshedOnBoot = true
          void refreshLimits().catch(() => {})
        }
        return { location: { directory: dir }, data: Catalog.usageLimits(list) }
      },
    },

    harness: {
      async list() {
        return (await harnesses()).map((entry) => Catalog.harnessView(entry, inflightChecks.has(entry.id)))
      },
      async refresh(id) {
        const all = await harnesses()
        const targets = id ? all.filter((e) => e.id === id) : all.filter((e) => e.status.installed)
        for (const entry of targets) void checkHarnessInBackground(entry)
        return all.map((entry) => Catalog.harnessView(entry, inflightChecks.has(entry.id)))
      },
      async get(id) {
        const entry = (await harnesses()).find((item) => item.id === id)
        if (!entry) throw new MiClientError("HarnessNotFoundError", `No harness ${id}`)
        return Catalog.harnessView(entry, inflightChecks.has(entry.id))
      },
    },

    native: {
      async list(input) {
        return host.call("native.list", input.all ? {} : { directory: input.directory ?? directory })
      },
      async import(input) {
        const dir = path.resolve(input.directory)
        const info = await host.call("native.import", {
          harness: input.harness,
          id: input.id,
          directory: dir,
          ...(input.title ? { title: input.title } : {}),
          ...(belongsToProject(dir) ? { project: directory } : {}),
          mode: defaultMode,
        })
        useHarness(input.harness)
        return info
      },
    },

    host: {
      info: () => host.call("host.info"),
      restart: () => host.call("host.restart"),
    },

    instructions: {
      status: () => host.call("instructions.status"),
      sync: (input) => host.call("instructions.sync", input ?? {}),
      unlink: (input) => host.call("instructions.unlink", input ?? {}),
      adopt: (input) => host.call("instructions.adopt", input),
    },

    skills: {
      status: () => host.call("skills.status"),
      sync: (input) => host.call("skills.sync", input ?? {}),
      toggle: (input) => host.call("skills.toggle", input),
      adopt: (input) => host.call("skills.adopt", input),
      unlink: (input) => host.call("skills.unlink", input ?? {}),
    },

    shell: {
      async list(input) {
        return { location: { directory: requestedDirectory(input?.location) }, data: [] }
      },
      async output() {
        return { data: { output: "", cursor: 0, size: 0, truncated: false } }
      },
    },

    session: {
      async list(input) {
        const scope = input?.project && input.project === projectId(directory) ? { project: directory } : {}
        const search = input?.search?.toLowerCase()
        const list = (await host.call("session.list", scope))
          .filter((info) =>
            input?.parentID !== undefined
              ? input.parentID === null
                ? !info.parentID
                : info.parentID === input.parentID
              : true,
          )
          .filter((info) => !input?.directory || info.location.directory === input.directory)
          .filter((info) => !input?.project || info.projectID === input.project)
          .filter((info) =>
            input?.archived === undefined ? true : input.archived ? Boolean(info.time.archived) : !info.time.archived,
          )
          .filter((info) => !search || (info.title ?? "").toLowerCase().includes(search))
          .sort((a, b) => (input?.order === "asc" ? a.time.updated - b.time.updated : b.time.updated - a.time.updated))
        return { data: input?.limit === undefined ? list : list.slice(0, input.limit) }
      },

      async active() {
        const active = await host.call("session.active")
        return { data: Object.fromEntries(active.map((id) => [id, { type: "running" as const }])) }
      },

      async get(input) {
        return withSessionViewFallback(
          host,
          "session.info",
          input.sessionID,
          () => host.call("session.info", { id: input.sessionID }),
          (view) => view.info,
        )
      },

      async create(input) {
        const requestedAgent = input.agent?.trim()
        const isCustom = Boolean(requestedAgent && requestedAgent !== "build" && requestedAgent !== "plan")
        const model: ModelRef | undefined =
          input.model ?? (isCustom ? undefined : (Catalog.defaultModel(await harnesses()) ?? { providerID: "claude", id: "default" }))
        const dir = input.location?.directory ?? directory
        if (dir !== directory) await worktreesReady
        const rawMode = input.metadata?.permissionMode
        let mode: Mode = defaultMode
        if (rawMode !== undefined) {
          const parsed = modeOf(rawMode)
          if (!parsed) throw new MiClientError("BadRequestError", `Unknown permission mode "${rawMode}"; use one of ${MODES.join(", ")}`)
          mode = parsed
        }
        const info = await host.call("session.create", {
          ...(input.id ? { id: input.id } : {}),
          directory: dir,
          ...(belongsToProject(dir) ? { project: directory } : {}),
          ...(model ? { harness: model.providerID, model: model.id, ...(model.variant ? { variant: model.variant } : {}) } : {}),
          agent: requestedAgent ?? "build",
          mode,
          ...(input.title ? { title: input.title } : {}),
        })
        watchSession(info.id)
        const usedHarness = info.model?.providerID ?? model?.providerID
        if (usedHarness) useHarness(usedHarness)
        return info
      },

      async update(input) {
        const rawMode = input.metadata?.permissionMode
        let mode: Mode | undefined
        if (rawMode !== undefined) {
          mode = modeOf(rawMode)
          if (!mode) throw new MiClientError("BadRequestError", `Unknown permission mode "${rawMode}"`)
        }
        await host.call("session.update", {
          session: input.sessionID,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.archived === undefined ? {} : { archived: input.archived }),
          ...(mode ? { mode } : {}),
        })
      },

      async delete(input) {
        await host.call("session.delete", { session: input.sessionID })
      },

      async remove(input) {
        await host.call("session.delete", { session: input.sessionID })
      },

      async view(input) {
        watchSession(input.sessionID)
      },

      async export(input) {
        const view = await host.call("session.view", { id: input.sessionID })
        return { info: view.info, messages: [...view.messages] }
      },

      async interrupt(input) {
        return { interrupted: await host.call("session.interrupt", { session: input.sessionID }) }
      },

      async wait(input) {
        await host.call("session.wait", { session: input.sessionID })
      },

      async switchAgent(input) {
        await host.call("session.update", { session: input.sessionID, agent: input.agent.trim() })
      },

      async switchModel(input) {
        await host.call("session.model", {
          session: input.sessionID,
          harness: input.model.providerID,
          model: input.model.id,
          ...(input.model.variant ? { variant: input.model.variant } : {}),
        })
        useHarness(input.model.providerID)
      },

      async prompt(input) {
        return {
          data: await sendPrompt({
            sessionID: input.sessionID,
            id: input.id,
            text: input.text ?? "",
            files: input.files,
            delivery: input.delivery,
          }),
        }
      },

      async command(input) {
        const name = input.name.trim().replace(/^\/+/, "")
        const args = input.text?.trim()
        await sendPrompt({
          sessionID: input.sessionID,
          files: input.files,
          delivery: input.delivery,
          text: `/${name}${args ? ` ${args}` : ""}`,
        })
      },

      async skill(input) {
        const id = input.id.trim().replace(/^\/+/, "")
        await sendPrompt({ sessionID: input.sessionID, text: `/${id}` })
      },

      async context(input) {
        await host.call("session.context", { session: input.sessionID, text: input.text })
        return {
          data: {
            id: `msg_${crypto.randomUUID()}`,
            sessionID: input.sessionID,
            time: { created: Date.now() },
            type: "synthetic",
            delivery: input.delivery ?? "steer",
            payload: { text: input.text, ...(input.description ? { description: input.description } : {}) },
          },
        }
      },

      async shell(input) {
        watchSession(input.sessionID)
        await host.call("session.shell", {
          session: input.sessionID,
          command: input.command,
          ...(input.id ? { id: input.id } : {}),
          ...(env ? { env: { ...env } } : {}),
        })
      },

      async compact(input) {
        const id = input.id ?? `msg_${crypto.randomUUID()}`
        watchSession(input.sessionID)
        await host.call("session.compact", {
          session: input.sessionID,
          id,
          ...(env ? { env: { ...env } } : {}),
        })
        return {
          data: {
            id,
            sessionID: input.sessionID,
            time: { created: Date.now() },
            type: "compaction",
            delivery: input.delivery ?? "steer",
            payload: {},
          },
        }
      },

      async fork(input) {
        return host.call("session.fork", {
          session: input.sessionID,
          ...(input.before ? { before: input.before } : {}),
        })
      },

      async diff(input) {
        return { data: parsePatch(await host.call("session.diff", { session: input.sessionID })) }
      },

      revert: {
        async stage(input) {
          await host.call("session.revert.stage", {
            session: input.sessionID,
            message: input.messageID,
            files: input.files ?? true,
          })
          return { data: { messageID: input.messageID } }
        },
        async clear(input) {
          await host.call("session.revert.clear", { session: input.sessionID })
        },
        async commit(input) {
          await host.call("session.revert.commit", { session: input.sessionID })
        },
      },

      message: {
        async list(input) {
          watchSession(input.sessionID)
          const messages = await withSessionViewFallback(
            host,
            "session.messages",
            input.sessionID,
            () => host.call("session.messages", { id: input.sessionID }),
            (view) => view.messages,
          )
          // Newest-first wire order matches pagination convention; data store reverses to chronological.
          return { data: [...messages].reverse(), cursor: {} }
        },
        async get(input) {
          const found = await withSessionViewFallback(
            host,
            "session.message",
            input.sessionID,
            () => host.call("session.message", { id: input.sessionID, messageID: input.messageID }),
            (view) => view.messages.find((item: { id: string }) => item.id === input.messageID) ?? null,
          )
          if (!found) throw new MiClientError("MessageNotFoundError", "Message not found")
          return { data: found }
        },
      },

      inbox: {
        async list(input) {
          const queued = await withSessionViewFallback(
            host,
            "session.inbox",
            input.sessionID,
            () => host.call("session.inbox", { id: input.sessionID }),
            (view) => view.queued,
          )
          return { data: [...queued] }
        },
        async update(input) {
          if (input.delivery === "queue") {
            throw new MiClientError("BadRequestError", "Steered prompts cannot be moved back to the queue")
          }
          const done = await host.call("session.dequeue", {
            session: input.sessionID,
            id: input.inboxID,
            action: "steer",
          })
          if (!done) throw new MiClientError("MessageNotFoundError", "That prompt is no longer queued")
        },
        async cancel(input) {
          const done = await host.call("session.dequeue", {
            session: input.sessionID,
            id: input.inboxID,
            action: "cancel",
          })
          if (!done) throw new MiClientError("MessageNotFoundError", "That prompt is no longer queued")
        },
      },

      permission: {
        async list(input) {
          const permissions = await withSessionViewFallback(
            host,
            "session.permissions",
            input.sessionID,
            () => host.call("session.permissions", { id: input.sessionID }),
            (view) => view.permissions,
          )
          return { data: [...permissions] }
        },
        async reply(input) {
          const found = await host.call("session.permission.reply", {
            session: input.sessionID,
            id: input.requestID,
            decision: input.decision,
            ...(input.message ? { message: input.message } : {}),
          })
          if (!found) throw new MiClientError("PermissionNotFoundError", "Permission request not found")
        },
      },

      form: {
        async list(input) {
          const forms = await withSessionViewFallback(
            host,
            "session.forms",
            input.sessionID,
            () => host.call("session.forms", { id: input.sessionID }),
            (view) => view.forms,
          )
          return { data: [...forms] }
        },
        async reply(input) {
          const found = await host.call("session.form.reply", {
            session: input.sessionID,
            id: input.formID,
            answers: input.answer,
          })
          if (!found) throw new MiClientError("FormNotFoundError", "Question not found")
        },
        async cancel(input) {
          const found = await host.call("session.form.reply", {
            session: input.sessionID,
            id: input.formID,
          })
          if (!found) throw new MiClientError("FormNotFoundError", "Question not found")
        },
      },
    },
  }
}
