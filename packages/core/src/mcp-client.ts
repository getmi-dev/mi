// Generic MCP-to-CLI client bridge. Speaks MCP JSON-RPC 2.0 over local stdio (via StdioRpc) or remote Streamable HTTP /
// SSE, covering both Mi's session-scoped built-in server (`MI_MCP_URL`) and enabled `mcp` entries in
// `~/.config/mi/config.json`.
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import pkg from "../package.json"
import { MI_SERVER, MI_TOOL_TIMEOUT_S } from "./delegation"
import { miDirs, resolveConfigFile } from "./dirs"
import { StdioRpc } from "./drivers/stdio-rpc"
import { isHttpUrl, isRecord, parseMcp, type McpServer } from "./mcp"

export const MI_MCP_URL_ENV = "MI_MCP_URL"

const PROTOCOL_VERSION = "2025-11-25"
const CLIENT_INFO = { name: "mi-cli", version: pkg.version }
const DEFAULT_TIMEOUT_MS = 60_000
const MAX_LIST_PAGES = 50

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
  return withMcpClient(server, timeoutMs, env, async (rpc) => {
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
  return withMcpClient(server, timeoutMs, env, async (rpc) => {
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

async function withMcpClient<T>(
  server: McpServer,
  timeoutOverride: number | undefined,
  envOverride: NodeJS.ProcessEnv | undefined,
  fn: (rpc: RpcSession) => Promise<T>,
): Promise<T> {
  const timeoutMs =
    timeoutOverride ?? (server.type === "remote" && server.toolTimeout ? server.toolTimeout * 1000 : DEFAULT_TIMEOUT_MS)
  return server.type === "remote" ? withHttpClient(server, timeoutMs, fn) : withStdioClient(server, timeoutMs, envOverride, fn)
}

async function withHttpClient<T>(
  server: Extract<McpServer, { type: "remote" }>,
  timeoutMs: number,
  fn: (rpc: RpcSession) => Promise<T>,
): Promise<T> {
  let nextId = 1
  let sessionId: string | undefined

  const send = async (payload: Record<string, unknown>, expectReply: boolean): Promise<JsonRpcResponse | undefined> => {
    const controller = new AbortController()
    const timer =
      timeoutMs > 0
        ? setTimeout(() => controller.abort(new Error(`MCP request to "${server.name}" timed out after ${timeoutMs}ms`)), timeoutMs)
        : undefined
    try {
      const response = await fetch(server.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...server.headers,
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      }).catch((error: unknown) => {
        throw new Error(`Could not connect to MCP server "${server.name}" (${server.url}): ${error instanceof Error ? error.message : String(error)}`)
      })

      sessionId = response.headers.get("mcp-session-id") ?? sessionId
      if (response.status === 202 || response.status === 204) return undefined
      if (!response.ok) {
        const body = (await response.text().catch(() => "")).trim()
        throw new Error(`MCP server "${server.name}" returned HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`)
      }
      if (!expectReply) {
        await response.body?.cancel().catch(() => undefined)
        return undefined
      }

      const id = payload.id as number | string | undefined
      const isSse = (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")
      if (isSse && response.body) {
        const parsed = await readSseJsonRpc(response.body, id)
        if (!parsed) throw new Error(`MCP server "${server.name}" returned an unexpected response`)
        return parsed
      }

      const raw = await response.text()
      if (!raw.trim()) return undefined
      const parsed = isSse ? parseSseJsonRpc(raw, id) : parseJsonRpcBody(raw, id)
      if (!parsed) throw new Error(`MCP server "${server.name}" returned an unexpected response`)
      return parsed
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const rpc: RpcSession = {
    async request(method, params = {}) {
      const reply = await send({ jsonrpc: "2.0", id: nextId++, method, params }, true)
      if (!reply) throw new Error(`MCP server "${server.name}" returned an empty reply for ${method}`)
      if (reply.error) throw new Error(reply.error.message || `MCP error ${reply.error.code ?? ""} on ${method}`)
      return isRecord(reply.result) ? reply.result : {}
    },
    async notify(method, params = {}) {
      await send({ jsonrpc: "2.0", method, params }, false).catch(() => undefined)
    },
  }

  await rpc.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO })
  await rpc.notify("notifications/initialized")
  return fn(rpc)
}

async function withStdioClient<T>(
  server: Extract<McpServer, { type: "local" }>,
  timeoutMs: number,
  envOverride: NodeJS.ProcessEnv | undefined,
  fn: (rpc: RpcSession) => Promise<T>,
): Promise<T> {
  const baseEnv = envOverride ?? process.env
  const env = {
    ...Object.fromEntries(Object.entries(baseEnv).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    ...server.env,
  }
  const client = new StdioRpc({
    label: `MCP server "${server.name}"`,
    jsonrpcVersion: true,
    command: [server.command, ...server.args],
    cwd: process.cwd(),
    env,
    killTimeoutMs: 1_000,
    onNotification: () => {},
    onRequest: async () => ({}),
    onExit: () => {},
  })

  const rpc: RpcSession = {
    async request(method, params = {}) {
      const result = await client.request<unknown>(method, params, timeoutMs > 0 ? timeoutMs : undefined)
      return isRecord(result) ? result : {}
    },
    async notify(method, params = {}) {
      client.notify(method, params)
    },
  }

  try {
    await rpc.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO })
    await rpc.notify("notifications/initialized")
    return await fn(rpc)
  } finally {
    await client.close()
  }
}

function parseJsonRpcBody(raw: string, expectedId: number | string | undefined): JsonRpcResponse | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (Array.isArray(parsed)) {
    return parsed.find((item) => isRecord(item) && (expectedId === undefined || item.id === expectedId)) as JsonRpcResponse | undefined
  }
  return isRecord(parsed) ? (parsed as JsonRpcResponse) : undefined
}

function parseSseJsonRpc(raw: string, expectedId: number | string | undefined): JsonRpcResponse | undefined {
  let fallback: JsonRpcResponse | undefined
  let dataLines: string[] = []
  const flush = (): JsonRpcResponse | undefined => {
    if (dataLines.length === 0) return undefined
    const parsed = parseJsonRpcBody(dataLines.join("\n").trim(), expectedId)
    dataLines = []
    if (!parsed) return undefined
    if (expectedId !== undefined && parsed.id === expectedId) return parsed
    if (parsed.result !== undefined || parsed.error !== undefined) fallback = parsed
    return undefined
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (line === "") {
      const match = flush()
      if (match) return match
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart())
    }
  }
  return flush() ?? fallback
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
    if (!parsed) return undefined
    if (expectedId !== undefined && parsed.id === expectedId) return parsed
    if (parsed.result !== undefined || parsed.error !== undefined) fallback = parsed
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
