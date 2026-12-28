import { MiClientError, type LocationRef, type MiClient, type MiEvent } from "../../src/client"

export const worktree = "/tmp/opencode"
export const directory = `${worktree}/packages/tui`

export function json(data: unknown, init?: ResponseInit) {
  const headers = new Headers(init?.headers)
  if (!headers.has("content-type")) headers.set("content-type", "application/json")
  return new Response(JSON.stringify(data), {
    ...init,
    headers,
  })
}

export function createEventStream() {
  const encoder = new TextEncoder()
  const v2 = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const pending: Uint8Array[] = []
  const response = (
    controllers: Set<ReadableStreamDefaultController<Uint8Array>>,
    queued: Uint8Array[],
    initial?: unknown,
  ) => {
    let current: ReadableStreamDefaultController<Uint8Array> | undefined
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          current = controller
          controllers.add(controller)
          if (initial) controller.enqueue(encoder.encode(`data: ${JSON.stringify(initial)}\n\n`))
          for (const chunk of queued.splice(0)) controller.enqueue(chunk)
        },
        cancel() {
          if (current) controllers.delete(current)
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )
  }
  const send = (
    controllers: Set<ReadableStreamDefaultController<Uint8Array>>,
    queued: Uint8Array[],
    event: unknown,
  ) => {
    const chunk = encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
    if (controllers.size === 0) {
      queued.push(chunk)
      return
    }
    for (const controller of controllers) controller.enqueue(chunk)
  }

  return {
    emit(event: MiEvent) {
      send(v2, pending, event)
    },
    v2() {
      return response(v2, pending, { id: "evt_connected", type: "server.connected", data: {} })
    },
    disconnect() {
      for (const controller of v2) controller.close()
      v2.clear()
    },
  }
}

export type FetchHandler = (url: URL, request: Request) => Response | undefined | Promise<Response | undefined>

export function createFetch(override?: FetchHandler, events?: ReturnType<typeof createEventStream>) {
  const session = [] as URL[]
  async function fetch(input: RequestInfo | URL, init?: RequestInit) {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    if (url.pathname === "/session") session.push(url)
    const overridden = await override?.(url, request)
    if (overridden) return overridden
    if (url.pathname === "/api/event" && events) return events.v2()

    if (
      [
        "/agent",
        "/command",
        "/experimental/workspace",
        "/experimental/workspace/status",
        "/formatter",
        "/lsp",
      ].includes(url.pathname)
    )
      return json([])
    if (["/config", "/experimental/resource", "/mcp", "/provider/auth", "/session/status"].includes(url.pathname))
      return json({})
    if (url.pathname === "/config/providers") return json({ providers: {}, default: {} })
    if (url.pathname === "/experimental/console") return json({ consoleManagedProviders: [], switchableOrgCount: 0 })
    if (url.pathname === "/experimental/capabilities") return json({ backgroundSubagents: true })
    if (url.pathname === "/path") return json({ home: "", state: "", config: "", worktree, directory })
    if (url.pathname === "/api/info")
      return json({ version: "test", pid: 0, urls: [], paths: { tmp: "/tmp" }, capabilities: { persistentPty: false } })
    if (url.pathname === "/api/location")
      return json({ directory, project: { id: "proj_test", directory: worktree, canonical: worktree } })
    if (url.pathname === "/api/config") return json([])
    if (url.pathname === "/api/vcs")
      return json({
        location: { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } },
        data: { branch: { current: "main", default: "main" } },
      })
    if (url.pathname === "/api/vcs/status")
      return json({
        location: { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } },
        data: [],
      })
    if (url.pathname === "/api/fs/list" || url.pathname === "/api/fs/find")
      return json({
        location: { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } },
        data: [],
      })
    if (url.pathname === "/api/project") return json([])
    if (url.pathname === "/api/worktree") {
      if (request.method === "GET") return json([{ directory: worktree }])
      return new Response(null, { status: 204 })
    }
    if (url.pathname === "/api/worktree/refresh") return new Response(null, { status: 204 })
    if (url.pathname === "/api/shell")
      return json({
        location: { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } },
        data: [],
      })
    if (url.pathname === "/api/session") return json({ data: [], cursor: {} })
    if (url.pathname === "/api/session/active") return json({ data: {} })
    if (request.method === "POST" && /^\/api\/session\/[^/]+\/model$/.test(url.pathname))
      return new Response(null, { status: 204 })
    if (/^\/api\/session\/[^/]+\/permission$/.test(url.pathname)) return json({ data: [] })
    if (/^\/api\/session\/[^/]+\/form$/.test(url.pathname)) return json({ data: [] })
    if (/^\/api\/session\/[^/]+\/inbox$/.test(url.pathname)) return json({ data: [] })
    if (["/api/agent", "/api/model", "/api/provider", "/api/command", "/api/skill"].includes(url.pathname))
      return json({
        location: { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } },
        data: [],
      })
    if (url.pathname === "/api/experimental/usage/limits")
      return json({
        location: { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } },
        data: null,
      })
    if (url.pathname === "/api/rpc/mi.harness/list" || url.pathname === "/api/rpc/mi.harness/refresh")
      return json({ output: { harnesses: [] } })
    if (url.pathname === "/api/rpc/mi.native/list") return json({ output: { sessions: [] } })
    if (url.pathname === "/api/rpc/mi.worktree/list") return json({ output: [] })
    if (url.pathname === "/api/rpc/mi.worktree/cleanup")
      return json({ output: { remove: [], kept: [], removed: [], failed: [] } })
    if (url.pathname === "/api/rpc/mi.host/instructions.status")
      return json({
        output: {
          sourcePath: "",
          sourceExists: false,
          generatedDir: "",
          sidecars: [],
          targets: [],
          driftCount: 0,
          staleCount: 0,
          managedBrokenOrDrifted: [],
        },
      })
    if (url.pathname === "/api/rpc/mi.host/skills.status")
      return json({
        output: {
          sourceDir: "",
          sourceExists: false,
          sourceIsDefaultAgents: true,
          disabledDir: "",
          skills: [],
          harnesses: [],
          driftCount: 0,
          staleCount: 0,
          pendingCount: 0,
          managedBrokenOrDrifted: [],
        },
      })
    if (/^\/api\/session\/[^/]+\/diff$/.test(url.pathname)) return json({ data: [] })
    throw new Error(`unexpected request: ${url.pathname}`)
  }
  fetch.preconnect = () => {}
  return { fetch, session }
}

function appendLocation(params: URLSearchParams, location?: LocationRef) {
  if (!location) return
  if (location.directory) params.set("location[directory]", location.directory)
  if (location.workspaceID) params.set("location[workspaceID]", location.workspaceID)
}

async function decodeError(response: Response): Promise<Error> {
  const text = await response.text().catch(() => "")
  try {
    const parsed = JSON.parse(text) as {
      _tag?: string
      name?: string
      id?: string
      message?: string
      data?: Record<string, unknown>
    }
    const tag = parsed._tag ?? parsed.name ?? (response.status === 404 ? "NotFoundError" : "RequestError")
    const msg =
      parsed.message ?? (typeof parsed.data?.message === "string" ? parsed.data.message : text || `HTTP ${response.status}`)
    const err = new MiClientError(tag, msg, parsed.data)
    const meta = err as unknown as { status?: number; _tag?: string; id?: string }
    meta.status = response.status
    meta._tag = tag
    if (typeof parsed.id === "string") meta.id = parsed.id
    return err
  } catch {
    const tag = response.status === 404 ? "NotFoundError" : "RequestError"
    const err = new MiClientError(tag, text || `HTTP ${response.status}`)
    ;(err as unknown as { status?: number; _tag?: string }).status = response.status
    ;(err as unknown as { _tag?: string })._tag = tag
    return err
  }
}

/** Test adapter: bridges legacy `FetchHandler` test mocks to Mi's direct `MiClient` interface without `Bun.serve`. */
export function createApi(fetchFn: typeof globalThis.fetch, rawBaseUrl = "http://test"): MiClient {
  const baseUrl = rawBaseUrl.replace(/\/+$/, "")
  const req = async <T = any>(
    method: string,
    pathname: string,
    opts?: {
      params?: URLSearchParams
      body?: unknown
      raw?: boolean
      signal?: AbortSignal
      headers?: Record<string, string>
    },
  ): Promise<T> => {
    const query = opts?.params && [...opts.params.keys()].length > 0 ? `?${opts.params.toString()}` : ""
    const headers: Record<string, string> = { ...opts?.headers }
    const init: RequestInit = { method, signal: opts?.signal }
    if (opts?.body !== undefined) {
      headers["content-type"] = "application/json"
      init.body = JSON.stringify(opts.body)
    }
    if (Object.keys(headers).length > 0) init.headers = headers
    const response = await fetchFn(new Request(`${baseUrl}${pathname}${query}`, init))
    if (!response.ok) throw await decodeError(response)
    if (opts?.raw) return new Uint8Array(await response.arrayBuffer()) as T
    if (response.status === 204) return undefined as T
    const text = await response.text()
    return (text ? JSON.parse(text) : undefined) as T
  }

  const locParams = (location?: LocationRef) => {
    const p = new URLSearchParams()
    appendLocation(p, location)
    return p
  }

  return {
    subscribe(listener) {
      const abort = new AbortController()
      let closed = false
      void (async () => {
        try {
          const response = await fetchFn(new Request(`${baseUrl}/api/event`, { signal: abort.signal }))
          if (!response.ok || !response.body) {
            if (!closed)
              listener({ id: "evt_disconnected", created: Date.now(), type: "server.disconnected", data: { error: `HTTP ${response.status}` } })
            return
          }
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ""
          while (!closed) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let idx = buffer.indexOf("\n\n")
            while (idx >= 0) {
              const block = buffer.slice(0, idx)
              buffer = buffer.slice(idx + 2)
              for (const line of block.split("\n")) {
                if (line.startsWith("data:")) {
                  const raw = line.slice(5).trim()
                  if (!raw) continue
                  try {
                    const parsed = JSON.parse(raw) as MiEvent
                    if (!closed) listener(parsed)
                  } catch {}
                }
              }
              idx = buffer.indexOf("\n\n")
            }
          }
          if (!closed)
            listener({ id: "evt_disconnected", created: Date.now(), type: "server.disconnected", data: { error: "Event stream closed" } })
        } catch (error) {
          if (!closed && !abort.signal.aborted) {
            listener({
              id: "evt_disconnected",
              created: Date.now(),
              type: "server.disconnected",
              data: { error: error instanceof Error ? error.message : String(error) },
            })
          }
        }
      })()
      return () => {
        closed = true
        abort.abort()
      }
    },

    info: () => req("GET", "/api/info"),

    location: {
      get: (input) => req("GET", "/api/location", { params: locParams(input?.location) }),
    },

    config: {
      get: (input) => req("GET", "/api/config", { params: locParams(input?.location) }),
    },

    project: {
      list: () => req("GET", "/api/project"),
    },

    file: {
      find: (input) => {
        const params = locParams(input.location)
        if (input.query !== undefined) params.set("query", input.query)
        if (input.type !== undefined) params.set("type", input.type)
        if (input.limit !== undefined) params.set("limit", String(input.limit))
        return req("GET", "/api/fs/find", { params })
      },
      list: (input) => {
        const params = locParams(input?.location)
        if (input?.path !== undefined) params.set("path", input.path)
        return req("GET", "/api/fs/list", { params })
      },
      read: (input) => {
        const encoded = input.path
          .split("/")
          .map((seg) => encodeURIComponent(seg))
          .join("/")
        return req("GET", `/api/fs/read/${encoded}`, { params: locParams(input.location), raw: true })
      },
    },

    media: {
      get: (input) => req("GET", `/api/experimental/media/${encodeURIComponent(input.hash)}`, { raw: true }),
    },

    vcs: {
      get: (input) => req("GET", "/api/vcs", { params: locParams(input?.location) }),
      status: (input) => req("GET", "/api/vcs/status", { params: locParams(input?.location) }),
    },

    worktree: {
      list: async () => (await req<{ output: any }>("POST", "/api/rpc/mi.worktree/list", { body: { input: {} } })).output,
      cleanup: async (input) =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.worktree/cleanup", { body: { input } })).output,
      remove: (input) => req("DELETE", "/api/worktree", { body: input }),
      refresh: (input) => req("POST", "/api/worktree/refresh", { body: input ?? {} }),
    },

    agent: {
      list: (input) => req("GET", "/api/agent", { params: locParams(input?.location) }),
    },

    provider: {
      list: (input) => req("GET", "/api/provider", { params: locParams(input?.location) }),
    },

    model: {
      list: (input) => req("GET", "/api/model", { params: locParams(input?.location) }),
      default: (input) => req("GET", "/api/model/default", { params: locParams(input?.location) }),
    },

    command: {
      list: (input) => req("GET", "/api/command", { params: locParams(input?.location) }),
    },

    skill: {
      list: (input) => req("GET", "/api/skill", { params: locParams(input?.location) }),
    },

    usage: {
      limits: (input) => req("GET", "/api/experimental/usage/limits", { params: locParams(input?.location) }),
    },

    harness: {
      list: async () =>
        (await req<{ output: { harnesses: any[] } }>("POST", "/api/rpc/mi.harness/list", { body: { input: {} } })).output
          .harnesses,
      refresh: async (id) =>
        (
          await req<{ output: { harnesses: any[] } }>("POST", "/api/rpc/mi.harness/refresh", {
            body: { input: id ? { id } : {} },
          })
        ).output.harnesses,
      get: async (id) =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.harness/get", { body: { input: { id } } })).output,
    },

    native: {
      list: async (input) =>
        (await req<{ output: { sessions: any[] } }>("POST", "/api/rpc/mi.native/list", { body: { input } })).output
          .sessions,
      import: async (input) =>
        (await req<{ output: { session: any } }>("POST", "/api/rpc/mi.native/import", { body: { input } })).output
          .session,
    },

    host: {
      info: async () => (await req<{ output: any }>("POST", "/api/rpc/mi.host/info", { body: { input: {} } })).output,
      restart: async () =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.host/restart", { body: { input: {} } })).output,
    },

    instructions: {
      status: async () =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.host/instructions.status", { body: { input: {} } })).output,
      sync: async (input) =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.host/instructions.sync", { body: { input: input ?? {} } }))
          .output,
      unlink: async (input) =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.host/instructions.unlink", { body: { input: input ?? {} } }))
          .output,
      adopt: async (input) =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.host/instructions.adopt", { body: { input } })).output,
    },

    skills: {
      status: async () =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.host/skills.status", { body: { input: {} } })).output,
      sync: async (input) =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.host/skills.sync", { body: { input: input ?? {} } })).output,
      toggle: async (input) =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.host/skills.toggle", { body: { input } })).output,
      adopt: async (input) =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.host/skills.adopt", { body: { input } })).output,
      unlink: async (input) =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.host/skills.unlink", { body: { input: input ?? {} } })).output,
    },

    mcp: {
      installSkill: async (input) =>
        (await req<{ output: any }>("POST", "/api/rpc/mi.host/mcp.installSkill", { body: { input: input ?? {} } }))
          .output,
    },

    shell: {
      list: (input) => req("GET", "/api/shell", { params: locParams(input?.location) }),
      output: (input) => {
        const params = locParams(input.location)
        if (input.cursor !== undefined) params.set("cursor", String(input.cursor))
        if (input.limit !== undefined) params.set("limit", String(input.limit))
        return req("GET", `/api/shell/${encodeURIComponent(input.id)}/output`, { params })
      },
    },

    session: {
      list: (input) => {
        const params = new URLSearchParams()
        if (input?.parentID !== undefined) params.set("parentID", input.parentID === null ? "null" : input.parentID)
        if (input?.archived !== undefined) params.set("archived", String(input.archived))
        if (input?.search !== undefined) params.set("search", input.search)
        if (input?.directory !== undefined) params.set("directory", input.directory)
        if (input?.project !== undefined) params.set("project", input.project)
        if (input?.limit !== undefined) params.set("limit", String(input.limit))
        if (input?.order !== undefined) params.set("order", input.order)
        return req("GET", "/api/session", { params })
      },
      active: () => req("GET", "/api/session/active"),
      get: async (input) => (await req<{ data: any }>("GET", `/api/session/${encodeURIComponent(input.sessionID)}`)).data,
      create: async (input) => (await req<{ data: any }>("POST", "/api/session", { body: input })).data,
      update: (input) => {
        const { sessionID, ...rest } = input
        return req("PATCH", `/api/session/${encodeURIComponent(sessionID)}`, { body: rest })
      },
      delete: (input) => req("DELETE", `/api/session/${encodeURIComponent(input.sessionID)}`),
      remove: (input) => req("DELETE", `/api/session/${encodeURIComponent(input.sessionID)}`),
      view: (input) => req("POST", `/api/session/${encodeURIComponent(input.sessionID)}/view`, { body: { idle: input.idle } }),
      export: async (input) =>
        (await req<{ data: any }>("GET", `/api/session/${encodeURIComponent(input.sessionID)}/export`)).data,
      interrupt: (input) => req("POST", `/api/session/${encodeURIComponent(input.sessionID)}/interrupt`),
      wait: (input) => req("POST", `/api/experimental/session/${encodeURIComponent(input.sessionID)}/wait`),
      switchAgent: (input) =>
        req("POST", `/api/session/${encodeURIComponent(input.sessionID)}/agent`, { body: { agent: input.agent } }),
      switchModel: (input) =>
        req("POST", `/api/session/${encodeURIComponent(input.sessionID)}/model`, { body: { model: input.model } }),
      prompt: (input) => {
        const { sessionID, ...rest } = input
        return req("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { body: rest })
      },
      command: (input) => {
        const { sessionID, ...rest } = input
        return req("POST", `/api/session/${encodeURIComponent(sessionID)}/command`, { body: rest })
      },
      skill: (input) =>
        req("POST", `/api/session/${encodeURIComponent(input.sessionID)}/skill`, { body: { id: input.id } }),
      context: (input) => {
        const { sessionID, ...rest } = input
        return req("POST", `/api/session/${encodeURIComponent(sessionID)}/synthetic`, { body: rest })
      },
      shell: (input) => {
        const { sessionID, ...rest } = input
        return req("POST", `/api/session/${encodeURIComponent(sessionID)}/shell`, { body: rest })
      },
      compact: (input) => {
        const { sessionID, ...rest } = input
        return req("POST", `/api/session/${encodeURIComponent(sessionID)}/compact`, { body: rest })
      },
      fork: async (input) => {
        const { sessionID, ...rest } = input
        return (await req<{ data: any }>("POST", `/api/session/${encodeURIComponent(sessionID)}/fork`, { body: rest })).data
      },
      diff: (input) => req("GET", `/api/session/${encodeURIComponent(input.sessionID)}/diff`),
      revert: {
        stage: (input) => {
          const { sessionID, ...rest } = input
          return req("POST", `/api/session/${encodeURIComponent(sessionID)}/revert/stage`, { body: rest })
        },
        clear: (input) => req("DELETE", `/api/session/${encodeURIComponent(input.sessionID)}/revert`),
        commit: (input) => req("POST", `/api/session/${encodeURIComponent(input.sessionID)}/revert/commit`),
      },
      message: {
        list: (input) => {
          const params = new URLSearchParams()
          if (input.limit !== undefined) params.set("limit", String(input.limit))
          if (input.before !== undefined) params.set("cursor", input.before)
          return req("GET", `/api/session/${encodeURIComponent(input.sessionID)}/message`, {
            params,
            signal: input.signal,
            headers: { "x-opencode-capabilities": "experimental-media-uri" },
          })
        },
        get: (input) =>
          req("GET", `/api/session/${encodeURIComponent(input.sessionID)}/message/${encodeURIComponent(input.messageID)}`),
      },
      inbox: {
        list: (input) => req("GET", `/api/session/${encodeURIComponent(input.sessionID)}/inbox`),
        update: (input) =>
          req("PATCH", `/api/session/${encodeURIComponent(input.sessionID)}/inbox/${encodeURIComponent(input.inboxID)}`, {
            body: { delivery: input.delivery },
          }),
        cancel: (input) =>
          req("DELETE", `/api/session/${encodeURIComponent(input.sessionID)}/inbox/${encodeURIComponent(input.inboxID)}`),
      },
      permission: {
        list: (input) => req("GET", `/api/session/${encodeURIComponent(input.sessionID)}/permission`),
        reply: (input) =>
          req("POST", `/api/session/${encodeURIComponent(input.sessionID)}/permission/${encodeURIComponent(input.requestID)}/reply`, {
            body: { decision: input.decision, ...(input.message ? { message: input.message } : {}) },
          }),
      },
      form: {
        list: (input) =>
          req("GET", `/api/session/${encodeURIComponent(input.sessionID)}/form`, { params: locParams(input.location) }),
        reply: (input) =>
          req("POST", `/api/session/${encodeURIComponent(input.sessionID)}/form/${encodeURIComponent(input.formID)}/reply`, {
            params: locParams(input.location),
            body: { answer: input.answer },
          }),
        cancel: (input) =>
          req("DELETE", `/api/session/${encodeURIComponent(input.sessionID)}/form/${encodeURIComponent(input.formID)}`, {
            params: locParams(input.location),
          }),
      },
    },
  }
}
