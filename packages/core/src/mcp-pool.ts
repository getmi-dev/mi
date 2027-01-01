// Session-scoped persistent MCP connection pool for `mi host`. Keeps local stdio subprocesses and remote
// Streamable HTTP sessions alive across `mi mcp` CLI invocations so stateful servers (like `browse`) retain
// process state and tab ownership per Mi session, and cleans them up when the session idles, is deleted, or closes.
import os from "node:os"
import pkg from "../package.json"
import { buildProcessEnv, isRecord } from "./drivers/driver-base"
import { StdioRpcError, type StdioRpc } from "./drivers/stdio-rpc"
import {
  MCP_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSIONS,
  MCP_PROXY_TIMEOUT_HEADER,
  effectiveMcpTimeoutMs,
  resolveMcpCwd,
  type McpServer,
} from "./mcp"
import { McpHttpClient, McpHttpStatusError, McpRpcError, openLocalMcpStdio } from "./mcp-client"

const CLIENT_INFO = { name: "mi-host", version: pkg.version }

export interface SessionMcpPoolOptions {
  readonly log?: (message: string, extra?: unknown) => void
}

export interface ServeProxyOptions {
  readonly sessionId: string
  readonly server: McpServer
  readonly directory: string
  readonly baseEnv?: Readonly<Record<string, string>>
  readonly isSessionValid?: () => boolean
}

interface RpcMessage {
  readonly jsonrpc?: string
  readonly id?: string | number | null
  readonly method?: unknown
  readonly params?: Record<string, unknown>
}

interface PoolEntry {
  readonly signature: string
  readonly alive: boolean
  request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown>
  close(): Promise<void>
}

function isSessionExpiredError(error: unknown, hadSessionId: boolean): boolean {
  if (!hadSessionId || !(error instanceof McpHttpStatusError)) return false
  if (error.status === 404) return true
  if (error.status === 400 || error.status === 410) return /session/i.test(error.body)
  return false
}

function parseTimeoutHeader(value: string | null): number | undefined {
  if (value === null) return undefined
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function raceWait<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  abortMessage: string,
  timeoutMessage: string,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new Error(abortMessage))
  if (!signal && timeoutMs <= 0) return promise
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener("abort", onAbort)
    }
    const fail = (message: string) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(message))
    }
    const onAbort = () => fail(abortMessage)
    const timer = timeoutMs > 0 ? setTimeout(() => fail(timeoutMessage), timeoutMs) : undefined
    if (signal) signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

function combineSignals(primary: AbortSignal, secondary?: AbortSignal): AbortSignal {
  return secondary ? AbortSignal.any([primary, secondary]) : primary
}

function serverSignature(server: McpServer, cwd: string): string {
  return server.type === "local"
    ? JSON.stringify({ type: server.type, name: server.name, command: server.command, args: server.args, env: server.env, cwd })
    : JSON.stringify({ type: server.type, name: server.name, url: server.url, headers: server.headers })
}

class LocalPoolEntry implements PoolEntry {
  private client: StdioRpc | undefined
  private closed = false
  private closePromise: Promise<void> | undefined
  private readonly ready: Promise<StdioRpc>

  constructor(
    readonly signature: string,
    private readonly server: Extract<McpServer, { type: "local" }>,
    private readonly cwd: string,
    private readonly env: Record<string, string>,
    private readonly onDead: (entry: LocalPoolEntry) => void,
    private readonly log?: (message: string, extra?: unknown) => void,
    waitBeforeSpawn?: Promise<void>,
  ) {
    this.ready = this.start(waitBeforeSpawn)
    this.ready.catch(() => undefined)
  }

  get alive(): boolean {
    if (this.closed) return false
    return this.client ? this.client.running : true
  }

  private async start(waitBeforeSpawn?: Promise<void>): Promise<StdioRpc> {
    if (waitBeforeSpawn) await waitBeforeSpawn.catch(() => undefined)
    if (this.closed) throw new Error(`MCP server "${this.server.name}" was closed`)
    try {
      const client = await openLocalMcpStdio({
        server: this.server,
        cwd: this.cwd,
        env: this.env,
        clientInfo: CLIENT_INFO,
        timeoutMs: effectiveMcpTimeoutMs(this.server),
        onCreated: (created) => {
          this.client = created
        },
        onExit: () => this.onDead(this),
        ...(this.log ? { log: this.log } : {}),
      })
      if (this.closed) {
        await client.close().catch(() => undefined)
        throw new Error(`MCP server "${this.server.name}" was closed`)
      }
      return client
    } catch (error) {
      this.onDead(this)
      await this.close()
      throw error
    }
  }

  async request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const startedAt = Date.now()
    const abortMessage = `MCP server "${this.server.name}" request aborted: ${method}`
    const timeoutMessage = `MCP server "${this.server.name}" request timed out: ${method} (${timeoutMs}ms)`
    const client = await raceWait(this.ready, signal, timeoutMs, abortMessage, timeoutMessage)
    if (this.closed || !client.running) {
      this.onDead(this)
      throw new StdioRpcError(method, { message: `MCP server "${this.server.name}" is not running` })
    }
    const remaining = timeoutMs > 0 ? timeoutMs - (Date.now() - startedAt) : undefined
    if (remaining !== undefined && remaining <= 0) {
      throw new StdioRpcError(method, { message: timeoutMessage })
    }
    try {
      const result = await client.request<unknown>(method, params, remaining, signal)
      return isRecord(result) ? result : {}
    } catch (error) {
      if (timeoutMs > 0 && error instanceof StdioRpcError && error.message.includes("request timed out:")) {
        throw new StdioRpcError(method, { message: timeoutMessage })
      }
      throw error
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    this.closePromise = (async () => {
      if (this.client) await this.client.close().catch(() => undefined)
    })()
    return this.closePromise
  }
}

class RemotePoolEntry implements PoolEntry {
  private readonly http: McpHttpClient
  private readonly closeController = new AbortController()
  private closed = false
  private initPromise: Promise<void> | undefined

  constructor(
    readonly signature: string,
    private readonly server: Extract<McpServer, { type: "remote" }>,
    private readonly waitBeforeInit?: Promise<void>,
  ) {
    this.http = new McpHttpClient(server)
  }

  get alive(): boolean {
    return !this.closed
  }

  private ensureInitialized(): Promise<void> {
    if (this.closed) return Promise.reject(new Error(`MCP server "${this.server.name}" was closed`))
    if (!this.initPromise) {
      const run = this.initialize()
      this.initPromise = run
      run.catch(() => {
        if (this.initPromise === run) this.initPromise = undefined
      })
    }
    return this.initPromise
  }

  private async initialize(): Promise<void> {
    if (this.waitBeforeInit) await this.waitBeforeInit.catch(() => undefined)
    if (this.closed) throw new Error(`MCP server "${this.server.name}" was closed`)
    await this.http.initialize(CLIENT_INFO, effectiveMcpTimeoutMs(this.server), this.closeController.signal)
    if (this.closed) throw new Error(`MCP server "${this.server.name}" was closed`)
  }

  async request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const startedAt = Date.now()
    const combinedSignal = combineSignals(this.closeController.signal, signal)
    const abortMessage = `MCP server "${this.server.name}" request aborted: ${method}`
    const timeoutMessage = `MCP request to "${this.server.name}" timed out after ${timeoutMs}ms`
    const remainingBudget = () => {
      if (timeoutMs <= 0) return timeoutMs
      const left = timeoutMs - (Date.now() - startedAt)
      if (left <= 0) throw new Error(timeoutMessage)
      return left
    }
    const forwardHttp = async () => {
      try {
        return await this.http.request(method, params, remainingBudget(), combinedSignal)
      } catch (error) {
        if (timeoutMs > 0 && error instanceof Error && /timed out after \d+ms/.test(error.message)) {
          throw new Error(timeoutMessage)
        }
        throw error
      }
    }
    await raceWait(this.ensureInitialized(), combinedSignal, timeoutMs, abortMessage, timeoutMessage)
    const usedSessionId = this.http.sessionId
    try {
      return await forwardHttp()
    } catch (error) {
      if (!this.closed && !signal?.aborted && isSessionExpiredError(error, Boolean(usedSessionId))) {
        if (this.http.sessionId === usedSessionId) {
          this.initPromise = undefined
          this.http.sessionId = undefined
        }
        await raceWait(this.ensureInitialized(), combinedSignal, remainingBudget(), abortMessage, timeoutMessage)
        return await forwardHttp()
      }
      throw error
    }
  }

  close(): Promise<void> {
    this.closed = true
    this.closeController.abort(new Error(`MCP server "${this.server.name}" was closed`))
    this.http.sessionId = undefined
    this.initPromise = undefined
    return Promise.resolve()
  }
}

/** Persistent, session-scoped pool of upstream MCP servers exposed via Streamable HTTP JSON-RPC. */
export class SessionMcpPool {
  private readonly sessions = new Map<string, Map<string, PoolEntry>>()

  constructor(private readonly options: SessionMcpPoolOptions = {}) {}

  async serveProxy(request: Request, options: ServeProxyOptions): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 })
    }
    if (!isRecord(body)) {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, { status: 400 })
    }
    const headerTimeout = parseTimeoutHeader(request.headers.get(MCP_PROXY_TIMEOUT_HEADER))
    const reply = await this.handleMessage(body as RpcMessage, options, headerTimeout, request.signal)
    if (reply === undefined) return new Response(null, { status: 202 })
    return Response.json(reply)
  }

  async closeServer(sessionId: string, serverName: string): Promise<void> {
    const entries = this.sessions.get(sessionId)
    const entry = entries?.get(serverName)
    if (!entry) return
    entries!.delete(serverName)
    if (entries!.size === 0) this.sessions.delete(sessionId)
    await entry.close().catch(() => undefined)
  }

  async closeSession(sessionId: string): Promise<void> {
    const entries = this.sessions.get(sessionId)
    if (!entries) return
    this.sessions.delete(sessionId)
    await Promise.all([...entries.values()].map((entry) => entry.close().catch(() => undefined)))
  }

  async closeAll(): Promise<void> {
    const all = [...this.sessions.values()].flatMap((entries) => [...entries.values()])
    this.sessions.clear()
    await Promise.all(all.map((entry) => entry.close().catch(() => undefined)))
  }

  private async handleMessage(
    message: RpcMessage,
    options: ServeProxyOptions,
    headerTimeout: number | undefined,
    signal: AbortSignal,
  ): Promise<Record<string, unknown> | undefined> {
    const hasId = message.id !== undefined && message.id !== null
    const validMethod = typeof message.method === "string" && message.method.length > 0
    if (!validMethod) {
      if (hasId || message.method !== undefined) {
        return { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32600, message: "Invalid Request" } }
      }
      return undefined
    }
    if (!hasId) return undefined
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result })
    switch (message.method) {
      case "initialize": {
        const asked = message.params?.protocolVersion
        return reply({
          protocolVersion:
            typeof asked === "string" && (MCP_PROTOCOL_VERSIONS as ReadonlyArray<string>).includes(asked)
              ? asked
              : MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: options.server.name, version: pkg.version },
        })
      }
      case "ping":
        return reply({})
      case "tools/list": {
        const params = isRecord(message.params) ? message.params : {}
        const timeoutMs = effectiveMcpTimeoutMs(options.server, headerTimeout)
        return this.forward(message.id, options, "tools/list", params, timeoutMs, signal)
      }
      case "tools/call": {
        const name = message.params?.name
        if (typeof name !== "string" || !name) {
          return {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32602, message: "Invalid params: `name` must be a non-empty string" },
          }
        }
        const args = isRecord(message.params?.arguments) ? message.params.arguments : {}
        const timeoutMs = effectiveMcpTimeoutMs(options.server, headerTimeout)
        return this.forward(message.id, options, "tools/call", { name, arguments: args }, timeoutMs, signal)
      }
      default:
        return {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Method not found: ${message.method}` },
        }
    }
  }

  private async forward(
    id: string | number,
    options: ServeProxyOptions,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    try {
      const entry = this.getOrCreateEntry(options)
      const result = await entry.request(method, params, timeoutMs, signal)
      return { jsonrpc: "2.0", id, result }
    } catch (error) {
      const code =
        error instanceof McpRpcError
          ? error.code
          : error instanceof StdioRpcError && typeof error.error.code === "number"
            ? error.error.code
            : -32000
      const message = error instanceof Error ? error.message : String(error)
      return { jsonrpc: "2.0", id, error: { code, message } }
    }
  }

  private getOrCreateEntry(options: ServeProxyOptions): PoolEntry {
    const { sessionId, server, directory, baseEnv, isSessionValid } = options
    if (isSessionValid && !isSessionValid()) {
      void this.closeSession(sessionId)
      throw new Error(`Session "${sessionId}" is no longer active`)
    }
    const home = baseEnv?.HOME || os.homedir()
    const cwd = server.type === "local" && server.cwd ? resolveMcpCwd(server.cwd, home, directory) : directory
    const signature = serverSignature(server, cwd)

    const sessionMap = this.sessions.get(sessionId)
    const existing = sessionMap?.get(server.name)
    if (existing && existing.signature === signature && existing.alive) return existing

    let prevClose: Promise<void> | undefined
    if (existing) {
      sessionMap!.delete(server.name)
      if (sessionMap!.size === 0) this.sessions.delete(sessionId)
      prevClose = existing.close().catch(() => undefined)
    }

    const onDead = (dead: PoolEntry) => {
      const current = this.sessions.get(sessionId)
      if (current?.get(server.name) === dead) {
        current.delete(server.name)
        if (current.size === 0) this.sessions.delete(sessionId)
      }
    }

    const entry: PoolEntry =
      server.type === "local"
        ? new LocalPoolEntry(
            signature,
            server,
            cwd,
            { ...buildProcessEnv(cwd, baseEnv), ...server.env },
            onDead,
            this.options.log,
            prevClose,
          )
        : new RemotePoolEntry(signature, server, prevClose)

    if (entry.alive) {
      let map = this.sessions.get(sessionId)
      if (!map) {
        map = new Map()
        this.sessions.set(sessionId, map)
      }
      map.set(server.name, entry)
    }
    return entry
  }
}
