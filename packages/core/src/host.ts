// The host: `mi host` (from the repository, `bun packages/core/src/host.ts`), started detached by the first Mi
// window and shared by every later one. It runs the core, so harness sessions live here, and serves it over a
// loopback WebSocket that only holders of its token (in a file readable by the user only) can use, and Mi's MCP server
// to harness sessions at /mcp/<session token>. It stops once no window has been connected for a while and no session
// is running a turn.
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { ServerWebSocket } from "bun"
import { Core, NotFound } from "./core"
import { miDirs, resolveConfigFile } from "./dirs"
import { methods } from "./methods"
import { PROTOCOL, TRANSCRIPT_EVENTS, eventSessionId, readRuntime, runtimeFile, type HostRuntime, type Reply, type Request } from "./protocol"

export { PROTOCOL, readRuntime, runtimeFile, type HostRuntime, type Reply, type Request } from "./protocol"

const IDLE_MS = 10_000
const POLL_MS = 2_000
const MAX_LOG_BYTES = 5 * 1024 * 1024

/**
 * Shuts down the host in safe order: close Core (flushing and closing SQLite) BEFORE removing
 * `host.json` and disconnecting WebSocket clients, so reconnecting windows never spawn a new host
 * while the old one is still holding or checkpointing `mi.db`.
 */
export async function teardownHost(deps: {
  closeCore: () => Promise<void>
  unlinkRuntime: () => void
  stopServer: () => void
  log: (message: string, extra?: unknown) => void
}) {
  await deps.closeCore().catch((error: unknown) => deps.log("close failed", { error: String(error) }))
  deps.unlinkRuntime()
  deps.stopServer()
}

function formatRpcDebugParams(method: string, params: unknown): string {
  if (method === "sudo.reply" || method === "secret.reply" || method === "secret.set") return "[REDACTED]"
  if (method === "session.shell" && params && typeof params === "object") {
    const { env: _, ...rest } = params as Record<string, unknown>
    return JSON.stringify(rest).slice(0, 300)
  }
  return JSON.stringify(params ?? {}).slice(0, 300)
}

export async function runHost(options: { build: string }) {
  const dirs = miDirs()
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  const logFile = path.join(dirs.state, "host.log")
  try {
    if (statSync(logFile).size > MAX_LOG_BYTES) renameSync(logFile, `${logFile}.old`)
  } catch {}
  const log = (message: string, extra?: unknown) => {
    try {
      appendFileSync(logFile, `${new Date().toISOString()} ${message}${extra === undefined ? "" : ` ${JSON.stringify(extra)}`}\n`)
    } catch {}
  }
  // A hangup of the terminal that launched it must not stop the sessions.
  process.on("SIGHUP", () => {})
  if (process.platform === "linux")
    try {
      writeFileSync("/proc/self/comm", "mi-host")
    } catch {}

  const core = new Core({ dataDir: dirs.data, configFile: resolveConfigFile(dirs.config), log })
  // Worktrees Mi created that are merged (or unused, per `worktrees.cleanup`) go at start; no polling after.
  void core.cleanupWorktrees({ apply: true }).catch((error: unknown) => log("worktree cleanup failed", { error: String(error) }))
  const token = crypto.randomUUID()
  const clients = new Set<ServerWebSocket<unknown>>()
  /** Per-socket watched session IDs; sockets without an entry receive all events (legacy/unfiltered). */
  const watched = new WeakMap<ServerWebSocket<unknown>, Set<string>>()
  let stopping = false
  let idleTimer: ReturnType<typeof setInterval> | undefined
  const stop = async (why: string) => {
    if (stopping) return
    stopping = true
    if (idleTimer) clearInterval(idleTimer)
    log(`host stopping: ${why}`)
    await teardownHost({
      closeCore: () => core.close(),
      unlinkRuntime: () => {
        if (readRuntime(dirs.data)?.pid === process.pid) rmSync(runtimeFile(dirs.data), { force: true })
      },
      stopServer: () => server.stop(true),
      log,
    })
    process.exit(0)
  }
  const handlers = methods(core, {
    stop: (why) => void stop(why),
    pid: process.pid,
    build: options.build,
    clients: () => clients.size,
  }) as Record<
    string,
    (params: unknown) => unknown
  >

  const send = (socket: ServerWebSocket<unknown>, payload: string) => {
    try {
      socket.send(payload)
    } catch {
      clients.delete(socket)
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (stopping) return new Response("Host is stopping", { status: 503 })
      const url = new URL(request.url)
      const mcp = /^\/mcp\/([\w-]+)$/.exec(url.pathname)
      if (mcp) {
        // A subagent's call stays open until it finishes.
        server.timeout(request, 0)
        return core.serveMcp(request, mcp[1]!) ?? new Response("Not found", { status: 404 })
      }
      const askpass = /^\/sudo\/askpass\/([\w-]+)$/.exec(url.pathname)
      if (askpass) {
        // Stays open until the user answers or cancels the TUI sudo popup.
        server.timeout(request, 0)
        return core.serveSudoAskpass(request, askpass[1]!) ?? new Response("Not found", { status: 404 })
      }
      if (url.searchParams.get("token") !== token) return new Response("Forbidden", { status: 403 })
      return server.upgrade(request) ? undefined : new Response("Upgrade required", { status: 426 })
    },
    websocket: {
      open: (socket) => void clients.add(socket),
      close: (socket) => void clients.delete(socket),
      message: async (socket, data) => {
        let request: Request
        try {
          request = JSON.parse(String(data)) as Request
        } catch {
          return
        }
        if (stopping) {
          if (request.id) send(socket, JSON.stringify({ id: request.id, error: { message: "Mi's host is restarting", status: 400 } }))
          return
        }
        if (process.env.MI_DEBUG_RPC) {
          log("rpc", { method: request.method, params: formatRpcDebugParams(request.method, request.params) })
        }
        if ((request.method as string) === "client.watch") {
          const sessions = (request.params as { sessions?: unknown } | undefined)?.sessions
          if (Array.isArray(sessions)) {
            watched.set(socket, new Set(sessions.filter((id): id is string => typeof id === "string")))
          }
          if (request.id) send(socket, JSON.stringify({ id: request.id, result: null }))
          return
        }
        const handler = handlers[request.method]
        let reply: Reply
        try {
          if (!handler) throw new Error(`Unknown method ${request.method}`)
          reply = { id: request.id, result: (await handler(request.params ?? {})) ?? null }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (!(error instanceof NotFound)) log("request failed", { method: request.method, error: error instanceof Error ? error.stack : message })
          reply = { id: request.id, error: error instanceof NotFound ? { message, tag: error.tag, status: 404 } : { message, status: 400 } }
        }
        send(socket, JSON.stringify(reply))
      },
    },
  })
  core.subscribe((events) => {
    if (clients.size === 0 || events.length === 0) return
    let hasTranscript = false
    for (const event of events) {
      if (TRANSCRIPT_EVENTS.has(event.type)) {
        hasTranscript = true
        break
      }
    }
    let fullPayload: string | undefined
    let sharedPayload: string | null | undefined
    for (const client of [...clients]) {
      const scope = watched.get(client)
      if (!hasTranscript || !scope) {
        fullPayload ??= JSON.stringify({ events })
        send(client, fullPayload)
        continue
      }
      let hasWatchedTranscript = false
      for (const event of events) {
        if (TRANSCRIPT_EVENTS.has(event.type)) {
          const sid = eventSessionId(event)
          if (!sid || scope.has(sid)) {
            hasWatchedTranscript = true
            break
          }
        }
      }
      if (!hasWatchedTranscript) {
        if (sharedPayload === undefined) {
          const shared = events.filter((event) => !TRANSCRIPT_EVENTS.has(event.type))
          sharedPayload = shared.length > 0 ? JSON.stringify({ events: shared }) : null
        }
        if (sharedPayload) send(client, sharedPayload)
        continue
      }
      const filtered = events.filter((event) => {
        if (!TRANSCRIPT_EVENTS.has(event.type)) return true
        const sid = eventSessionId(event)
        return !sid || scope.has(sid)
      })
      if (filtered.length > 0) send(client, JSON.stringify({ events: filtered }))
    }
  })

  core.mcpEndpoint = `http://127.0.0.1:${server.port}/mcp`
  core.sudoEndpoint = `http://127.0.0.1:${server.port}/sudo/askpass`
  const isBuilt = import.meta.url.includes("/$bunfs/") || import.meta.url.includes("/~BUN/")
  core.askpassCommand = isBuilt ? [process.execPath, "askpass"] : [process.execPath, path.join(import.meta.dir, "askpass.ts")]
  const runtime: HostRuntime = { protocol: PROTOCOL, build: options.build, pid: process.pid, port: server.port!, token }
  const file = runtimeFile(dirs.data)
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(runtime), { mode: 0o600 })
  renameSync(temporary, file)
  log(`host ${process.pid} listening on ${server.port}`)

  let idleSince = Date.now()
  idleTimer = setInterval(() => {
    if (clients.size > 0 || core.working) idleSince = Date.now()
    else if (Date.now() - idleSince > IDLE_MS) void stop("no window is connected")
  }, POLL_MS)
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void stop(signal))
  process.on("uncaughtException", (error) => log("uncaught exception", { error: error.stack ?? String(error) }))
  process.on("unhandledRejection", (reason) => log("unhandled rejection", { error: reason instanceof Error ? reason.stack : String(reason) }))
}

if (import.meta.main) await runHost({ build: process.env.MI_BUILD ?? "dev" })
