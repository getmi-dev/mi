// Generic MCP-to-CLI client bridge. Speaks MCP JSON-RPC 2.0 over local stdio (via StdioRpc) or remote Streamable HTTP /
// SSE, covering both Mi's session-scoped built-in server (`MI_MCP_URL`) and enabled `mcp` entries in
// `~/.config/mi/config.json`.
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import pkg from "../package.json"
import { MI_SERVER, MI_TOOL_TIMEOUT_S } from "./delegation"
import { miDirs, resolveConfigFile } from "./dirs"
import { buildProcessEnv, isRecord } from "./drivers/driver-base"
import { StdioRpc } from "./drivers/stdio-rpc"
import {
  MCP_PROTOCOL_VERSION,
  MCP_PROXY_TIMEOUT_HEADER,
  MI_MCP_PROXY_URL_ENV,
  MI_MCP_URL_ENV,
  effectiveMcpTimeoutMs,
  isHttpUrl,
  parseMcp,
  resolveMcpCwd,
  type McpServer,
} from "./mcp"

const CLIENT_INFO = { name: "mi-cli", version: pkg.version }
const MAX_LIST_PAGES = 50
const PROXY_TIMEOUT_GRACE_MS = 5_000

export interface McpToolInfo {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly inputSchema?: Record<string, unknown>
}

export interface McpContentBlock {
  readonly type: string
  readonly text?: string
  readonly mimeType?: string
  readonly resource?: { readonly uri?: string; readonly text?: string }
  readonly [key: string]: unknown
}

export interface McpToolCallResult {
  readonly content: ReadonlyArray<McpContentBlock>
  readonly isError?: boolean
  readonly structuredContent?: unknown
}

interface JsonRpcResponse {
  readonly id?: string | number | null
  readonly result?: Record<string, unknown>
  readonly error?: { readonly code?: number; readonly message?: string }
}

export class McpHttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    message: string,
  ) {
    super(message)
  }
}

export class McpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

interface McpHttpJsonRpcOptions {
  readonly url: string
  readonly serverName: string
  readonly headers?: Readonly<Record<string, string>>
  readonly sessionId?: string
  readonly payload: Record<string, unknown>
  readonly expectReply: boolean
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

interface McpHttpJsonRpcResult {
  readonly reply?: JsonRpcResponse
  readonly sessionId?: string
}

interface RpcSession {
  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  notify(method: string, params?: Record<string, unknown>): Promise<void>
}

// ── Server Resolution ────────────────────────────────────────────────────────────────────────

/** Resolves the active session's `mi` server (when `MI_MCP_URL` is set) plus enabled `mcp` servers in `config.json`. */
export function resolveMcpServers(options: { configFile?: string; env?: NodeJS.ProcessEnv; home?: string } = {}) {
  const env = options.env ?? process.env
  const home = options.home ?? os.homedir()
  const configFile = options.configFile ?? resolveConfigFile(miDirs(env, home).config)

  let rawMcp: unknown
  if (existsSync(configFile)) {
    try {
      rawMcp = (JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>)?.mcp
    } catch {}
  }

  const { servers: parsed, invalid } = parseMcp(rawMcp)
  const sessionUrl = env[MI_MCP_URL_ENV]?.trim()
  const sessionMi: McpServer | undefined =
    sessionUrl && isHttpUrl(sessionUrl)
      ? { type: "remote", name: MI_SERVER, url: sessionUrl, headers: {}, builtInMi: true, toolTimeout: MI_TOOL_TIMEOUT_S }
      : undefined
  const servers: McpServer[] = [
    ...(sessionMi ? [sessionMi] : []),
    ...parsed.filter((server) => server.name !== MI_SERVER),
  ]
  return { servers, invalid, hasSessionMi: Boolean(sessionMi) }
}

// ── MCP Client Operations ────────────────────────────────────────────────────────────────────

/** Lists all tools exposed by an MCP server (handling cursor pagination). */
export async function listMcpTools(
  server: McpServer,
  timeoutMs?: number,
  env?: NodeJS.ProcessEnv,
): Promise<McpToolInfo[]> {
  const effectiveTimeout = effectiveMcpTimeoutMs(server, timeoutMs)
  return withMcpClient(server, effectiveTimeout, env, async (rpc) => {
    const tools: McpToolInfo[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const result = await rpc.request("tools/list", cursor ? { cursor } : {})
      for (const item of Array.isArray(result.tools) ? result.tools : []) {
        if (!isRecord(item) || typeof item.name !== "string") continue
        tools.push({
          name: item.name,
          ...(typeof item.title === "string" ? { title: item.title } : {}),
          ...(typeof item.description === "string" ? { description: item.description } : {}),
          ...(isRecord(item.inputSchema) ? { inputSchema: item.inputSchema } : {}),
        })
      }
      const next = typeof result.nextCursor === "string" && result.nextCursor.trim() ? result.nextCursor : undefined
      if (!next || next === cursor) break
      cursor = next
    }
    return tools
  })
}

/** Invokes a tool on an MCP server with JSON arguments. */
export async function callMcpTool(
  server: McpServer,
  toolName: string,
  args: Record<string, unknown> = {},
  timeoutMs?: number,
  env?: NodeJS.ProcessEnv,
): Promise<McpToolCallResult> {
  const effectiveTimeout = effectiveMcpTimeoutMs(server, timeoutMs)
  return withMcpClient(server, effectiveTimeout, env, async (rpc) => {
    const result = await rpc.request("tools/call", { name: toolName, arguments: args })
    const content = (Array.isArray(result.content) ? result.content : [])
      .filter(isRecord)
      .map((block): McpContentBlock => ({ ...block, type: typeof block.type === "string" ? block.type : "unknown" }))
    return {
      content,
      ...(result.isError === true ? { isError: true } : {}),
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    }
  })
}

/** Renders an MCP `tools/call` result's content blocks as plain text. */
export function formatMcpToolResult(result: McpToolCallResult): string {
  const parts = result.content.map((block) => {
    if (block.type === "text" && typeof block.text === "string") return block.text
    if (block.type === "resource" && isRecord(block.resource)) {
      if (typeof block.resource.text === "string") return block.resource.text
      if (typeof block.resource.uri === "string") return block.resource.uri
    }
    if (block.type === "image" || block.type === "audio") {
      return `[${block.type}${block.mimeType ? `: ${block.mimeType}` : ""}]`
    }
    return JSON.stringify(block)
  })
  if (parts.length === 0 && result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent, null, 2)
  }
  return parts.join("\n")
}

// ── Transport Internals ──────────────────────────────────────────────────────────────────────

/** Sends a single JSON-RPC 2.0 message over Streamable HTTP (handling JSON and SSE replies, timeouts, and session IDs). */
async function sendMcpHttpJsonRpc(options: McpHttpJsonRpcOptions): Promise<McpHttpJsonRpcResult> {
  const { url, serverName, headers, sessionId, payload, expectReply, timeoutMs, signal } = options
  const controller = new AbortController()
  let timedOut = false
  let aborted = false
  const abortMessage = () => `MCP request to "${serverName}" aborted`
  const onAbort = () => {
    aborted = true
    controller.abort(signal?.reason ?? new Error(abortMessage()))
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  const timeoutMessage = () => `MCP request to "${serverName}" timed out after ${timeoutMs}ms`
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          controller.abort(new Error(timeoutMessage()))
        }, timeoutMs)
      : undefined
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    }).catch((error: unknown) => {
      if (timedOut) throw new Error(timeoutMessage())
      if (aborted) throw new Error(abortMessage())
      throw new Error(
        `Could not connect to MCP server "${serverName}" (${url}): ${error instanceof Error ? error.message : String(error)}`,
      )
    })

    const nextSessionId = response.headers.get("mcp-session-id") ?? undefined
    const session = nextSessionId ? { sessionId: nextSessionId } : {}
    if (response.status === 202 || response.status === 204) return session
    if (!response.ok) {
      const body = (await response.text().catch(() => "")).trim()
      if (timedOut) throw new Error(timeoutMessage())
      if (aborted) throw new Error(abortMessage())
      throw new McpHttpStatusError(
        response.status,
        body,
        `MCP server "${serverName}" returned HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`,
      )
    }
    if (!expectReply) {
      await response.body?.cancel().catch(() => undefined)
      return session
    }

    const id = payload.id as number | string | undefined
    const isSse = (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")
    if (isSse) {
      if (!response.body) throw new Error(`MCP server "${serverName}" returned an unexpected response`)
      const parsed = await readSseJsonRpc(response.body, id)
      if (!parsed) throw new Error(`MCP server "${serverName}" returned an unexpected response`)
      return { reply: parsed, ...session }
    }

    const raw = await response.text()
    if (!raw.trim()) return session
    const parsed = parseJsonRpcBody(raw, id)
    if (!parsed) throw new Error(`MCP server "${serverName}" returned an unexpected response`)
    return { reply: parsed, ...session }
  } catch (error) {
    if (timedOut) throw new Error(timeoutMessage())
    if (aborted) throw new Error(abortMessage())
    throw error
  } finally {
    if (timer) clearTimeout(timer)
    if (signal) signal.removeEventListener("abort", onAbort)
  }
}

/** Stateful Streamable HTTP JSON-RPC 2.0 client tracking `mcp-session-id` across calls. */
export class McpHttpClient {
  private nextId = 1
  sessionId: string | undefined

  constructor(private readonly server: Extract<McpServer, { type: "remote" }>) {}

  async initialize(
    clientInfo: { readonly name: string; readonly version: string },
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    this.sessionId = undefined
    await this.request("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo }, timeoutMs, signal)
    await this.notify("notifications/initialized", {}, timeoutMs, signal).catch(() => undefined)
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const reply = await this.send({ jsonrpc: "2.0", id: this.nextId++, method, params }, true, timeoutMs, signal)
    if (!reply) throw new Error(`MCP server "${this.server.name}" returned an empty reply for ${method}`)
    if (reply.error) {
      throw new McpRpcError(
        typeof reply.error.code === "number" ? reply.error.code : -32000,
        reply.error.message || `MCP error ${reply.error.code ?? ""} on ${method}`,
      )
    }
    return isRecord(reply.result) ? reply.result : {}
  }

  async notify(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    await this.send({ jsonrpc: "2.0", method, params }, false, timeoutMs, signal)
  }

  private async send(
    payload: Record<string, unknown>,
    expectReply: boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<JsonRpcResponse | undefined> {
    const result = await sendMcpHttpJsonRpc({
      url: this.server.url,
      serverName: this.server.name,
      headers: this.server.headers,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      payload,
      expectReply,
      timeoutMs,
      ...(signal ? { signal } : {}),
    })
    if (result.sessionId) this.sessionId = result.sessionId
    return result.reply
  }
}

/** Spawns a local stdio MCP server and performs the MCP `initialize` + `notifications/initialized` handshake. */
export async function openLocalMcpStdio(options: {
  readonly server: Extract<McpServer, { type: "local" }>
  readonly cwd: string
  readonly env: Record<string, string>
  readonly clientInfo: { readonly name: string; readonly version: string }
  readonly timeoutMs: number
  readonly onExit?: () => void
  readonly onCreated?: (client: StdioRpc) => void
  readonly log?: (message: string, extra?: unknown) => void
}): Promise<StdioRpc> {
  const client = new StdioRpc({
    label: `MCP server "${options.server.name}"`,
    jsonrpcVersion: true,
    command: [options.server.command, ...options.server.args],
    cwd: options.cwd,
    env: options.env,
    killTimeoutMs: 1_000,
    onNotification: () => {},
    onRequest: async () => ({}),
    onExit: () => options.onExit?.(),
    onCancel: (requestId, _method, reason) => client.notify("notifications/cancelled", { requestId, reason }),
    ...(options.log ? { log: options.log } : {}),
  })
  options.onCreated?.(client)
  try {
    await client.request(
      "initialize",
      { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: options.clientInfo },
      options.timeoutMs > 0 ? options.timeoutMs : undefined,
    )
    client.notify("notifications/initialized")
    return client
  } catch (error) {
    await client.close().catch(() => undefined)
    throw error
  }
}

async function withMcpClient<T>(
  server: McpServer,
  timeoutMs: number,
  envOverride: NodeJS.ProcessEnv | undefined,
  fn: (rpc: RpcSession) => Promise<T>,
): Promise<T> {
  const env = envOverride ?? process.env
  const proxyBase = server.name !== MI_SERVER ? env[MI_MCP_PROXY_URL_ENV]?.trim() : undefined
  if (proxyBase && isHttpUrl(proxyBase)) {
    const proxyServer: Extract<McpServer, { type: "remote" }> = {
      type: "remote",
      name: server.name,
      url: `${proxyBase.replace(/\/$/, "")}/${encodeURIComponent(server.name)}`,
      headers: { [MCP_PROXY_TIMEOUT_HEADER]: String(timeoutMs) },
    }
    const clientTimeoutMs = timeoutMs > 0 ? timeoutMs + PROXY_TIMEOUT_GRACE_MS : timeoutMs
    return withHttpClient(proxyServer, clientTimeoutMs, fn)
  }
  return server.type === "remote" ? withHttpClient(server, timeoutMs, fn) : withStdioClient(server, timeoutMs, env, fn)
}

async function withHttpClient<T>(
  server: Extract<McpServer, { type: "remote" }>,
  timeoutMs: number,
  fn: (rpc: RpcSession) => Promise<T>,
): Promise<T> {
  const client = new McpHttpClient(server)
  await client.initialize(CLIENT_INFO, timeoutMs)
  return fn({
    request: (method, params = {}) => client.request(method, params, timeoutMs),
    notify: (method, params = {}) => client.notify(method, params, timeoutMs).catch(() => undefined),
  })
}

async function withStdioClient<T>(
  server: Extract<McpServer, { type: "local" }>,
  timeoutMs: number,
  baseEnv: NodeJS.ProcessEnv,
  fn: (rpc: RpcSession) => Promise<T>,
): Promise<T> {
  const cwd = server.cwd ? resolveMcpCwd(server.cwd, baseEnv.HOME || os.homedir(), process.cwd()) : process.cwd()
  const env = { ...buildProcessEnv(cwd, baseEnv), ...server.env }
  const client = await openLocalMcpStdio({ server, cwd, env, clientInfo: CLIENT_INFO, timeoutMs })
  try {
    return await fn({
      async request(method, params = {}) {
        const result = await client.request<unknown>(method, params, timeoutMs > 0 ? timeoutMs : undefined)
        return isRecord(result) ? result : {}
      },
      async notify(method, params = {}) {
        client.notify(method, params)
      },
    })
  } finally {
    await client.close()
  }
}

function isJsonRpcReply(value: unknown): value is JsonRpcResponse {
  return isRecord(value) && (value.result !== undefined || value.error !== undefined)
}

function parseJsonRpcBody(raw: string, expectedId: number | string | undefined): JsonRpcResponse | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (Array.isArray(parsed)) {
    return parsed.find((item) => isJsonRpcReply(item) && (expectedId === undefined || item.id === expectedId)) as
      | JsonRpcResponse
      | undefined
  }
  return isJsonRpcReply(parsed) ? parsed : undefined
}

/** Reads an SSE stream incrementally and resolves as soon as the matching JSON-RPC reply arrives. */
async function readSseJsonRpc(
  body: ReadableStream<Uint8Array>,
  expectedId: number | string | undefined,
): Promise<JsonRpcResponse | undefined> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let dataLines: string[] = []
  let fallback: JsonRpcResponse | undefined

  const flush = (): JsonRpcResponse | undefined => {
    if (dataLines.length === 0) return undefined
    const parsed = parseJsonRpcBody(dataLines.join("\n").trim(), expectedId)
    dataLines = []
    if (!parsed || (parsed.result === undefined && parsed.error === undefined)) return undefined
    if (expectedId !== undefined && parsed.id === expectedId) return parsed
    fallback = parsed
    return undefined
  }

  const processLine = (rawLine: string): JsonRpcResponse | undefined => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (line === "") return flush()
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart())
    return undefined
  }

  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (value) {
        buffer += decoder.decode(value, { stream: true })
        for (;;) {
          const nl = buffer.indexOf("\n")
          if (nl < 0) break
          const match = processLine(buffer.slice(0, nl))
          buffer = buffer.slice(nl + 1)
          if (match) {
            await reader.cancel().catch(() => undefined)
            return match
          }
        }
      }
      if (done) {
        buffer += decoder.decode()
        if (buffer.length > 0) {
          const match = processLine(buffer)
          if (match) return match
        }
        return flush() ?? fallback
      }
    }
  } finally {
    reader.releaseLock()
  }
}
