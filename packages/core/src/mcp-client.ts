// Generic MCP-to-CLI client bridge, blocked-MCP warning detection, and opt-in `mi-mcp` fallback skill generator.
// Speaks MCP JSON-RPC 2.0 over local stdio (via StdioRpc) or remote Streamable HTTP / SSE, covering both Mi's
// session-scoped built-in server (`MI_MCP_URL`) and enabled `mcp` entries in `~/.config/mi/config.json`.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { MI_SERVER, MI_TOOL_TIMEOUT_S } from "./delegation"
import { miDirs, resolveConfigFile } from "./dirs"
import { StdioRpc } from "./drivers/stdio-rpc"
import { isHttpUrl, isRecord, parseMcp, type McpServer } from "./mcp"
import { readSkillsConfigFile, resolveDisabledSkillsDir, resolveSkillsSourceDir, syncSkills, type SkillsConfig } from "./skills"

export const MI_MCP_URL_ENV = "MI_MCP_URL"
export const MCP_FALLBACK_SKILL_NAME = "mi-mcp"

const PROTOCOL_VERSION = "2025-11-25"
const CLIENT_INFO = { name: "mi-cli", version: "0.2.1" }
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

export interface InstallMcpSkillOptions {
  readonly configDir?: string
  readonly dataDir?: string
  readonly configFile?: string
  readonly home?: string
  readonly env?: NodeJS.ProcessEnv
  readonly skillsConfig?: SkillsConfig
  readonly customHarnessNames?: Readonly<Record<string, string>>
  readonly blockedServers?: ReadonlyArray<string>
  readonly sync?: boolean
  readonly which?: (binary: string) => string | null | undefined
}

export interface InstallMcpSkillResult {
  readonly name: string
  readonly path: string
  readonly content: string
  readonly servers: ReadonlyArray<string>
  readonly syncedHarnesses: ReadonlyArray<string>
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
export async function listMcpTools(server: McpServer, timeoutMs?: number): Promise<McpToolInfo[]> {
  return withMcpClient(server, timeoutMs, async (rpc) => {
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
): Promise<McpToolCallResult> {
  return withMcpClient(server, timeoutMs, async (rpc) => {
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

async function withMcpClient<T>(server: McpServer, timeoutOverride: number | undefined, fn: (rpc: RpcSession) => Promise<T>): Promise<T> {
  const timeoutMs =
    timeoutOverride ?? (server.type === "remote" && server.toolTimeout ? server.toolTimeout * 1000 : DEFAULT_TIMEOUT_MS)
  return server.type === "remote" ? withHttpClient(server, timeoutMs, fn) : withStdioClient(server, timeoutMs, fn)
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
      if (!expectReply) return undefined

      const raw = await response.text()
      if (!raw.trim()) return undefined
      const id = payload.id as number | string | undefined
      const parsed = (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")
        ? parseSseJsonRpc(raw, id)
        : parseJsonRpcBody(raw, id)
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
  fn: (rpc: RpcSession) => Promise<T>,
): Promise<T> {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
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

// ── Blocked MCP Detection ────────────────────────────────────────────────────────────────────

const BLOCKED_POLICY_RE =
  /(?:warning:\s*)?(?:\d+\s+)?mcp\s+servers?\s+(?:were|was|are|is)\s+blocked(?:\s+by\s+(?:org(?:anization)?\s+|enterprise\s+)?policy)?\s*:\s*([^\n\r]+)/i

/**
 * Detects harness warnings that MCP servers were blocked by policy (e.g. Copilot CLI's
 * `Warning: 3 MCP servers were blocked by policy: 'browse', 'grounded-docs', 'mi'`).
 */
export function detectBlockedMcpMessage(text: string): { readonly servers: ReadonlyArray<string>; readonly reason: string } | undefined {
  const match = BLOCKED_POLICY_RE.exec(text)
  if (!match) return undefined
  const rawList = match[1]?.trim() ?? ""
  // Copilot sometimes concatenates assistant text right after the final quote with no newline.
  const quoted = [...rawList.matchAll(/['"`]([\w-]+)['"`]/g)].map((m) => m[1]!).filter(Boolean)
  const servers =
    quoted.length > 0
      ? [...new Set(quoted)]
      : [...new Set((rawList.split(/[.!?;]/)[0] ?? rawList).split(",").map((part) => part.trim()).filter((part) => /^[\w-]+$/.test(part)))]
  if (servers.length === 0) return undefined
  return {
    servers,
    reason: `${servers.length} MCP server${servers.length === 1 ? "" : "s"} blocked by policy`,
  }
}

// ── Fallback Skill Generation & Installation ─────────────────────────────────────────────────

/** Renders the `mi-mcp` `SKILL.md` for calling Mi's built-in server and configured MCP servers via `mi mcp`. */
export function renderMcpFallbackSkill(options: { servers?: ReadonlyArray<Pick<McpServer, "name">>; blockedServers?: ReadonlyArray<string> } = {}): string {
  const serverNames = [
    ...new Set([
      ...(options.servers ?? []).map((s) => s.name),
      ...(options.blockedServers ?? []),
    ].filter((name) => name !== MI_SERVER)),
  ]
  const lines = [
    "---",
    `name: ${MCP_FALLBACK_SKILL_NAME}`,
    "description: Use `mi mcp` to discover and invoke Mi's built-in session tools (`mi`) and configured MCP servers over the shell when native MCP servers are blocked or unavailable.",
    "---",
    "",
    "# Mi MCP CLI Bridge",
    "",
    "When native MCP servers are blocked by policy or unavailable in the current harness, use `mi mcp` over the shell.",
    "",
    "```sh",
    "mi mcp list                                    # list available servers (`mi` in active Mi sessions + config.json)",
    "mi mcp list <server>                           # list tools on a server (e.g. `mi mcp list mi`)",
    "mi mcp describe <server> <tool>                # inspect a tool's description and parameters",
    "mi mcp call <server> <tool> '{\"key\":\"value\"}'  # invoke a tool with JSON arguments (or `--stdin`)",
    "```",
    "",
    "Inside a Mi session (`MI_MCP_URL` is set), the `mi` server exposes Mi's built-in tools (`subagent`, `switch_harness`, `session_read`, `sudo`) with the same permissions, sandbox, and TUI confirmation rules as native MCP.",
    ...(serverNames.length > 0 ? ["", `Configured servers: ${serverNames.map((name) => `\`${name}\``).join(", ")}.`] : []),
    "",
  ]
  return lines.join("\n")
}

/** Writes `mi-mcp/SKILL.md` into the shared skills directory and optionally syncs it across installed harnesses. */
export function installMcpFallbackSkill(options: InstallMcpSkillOptions = {}): InstallMcpSkillResult {
  const env = options.env ?? process.env
  const home = options.home ?? os.homedir()
  const dirs = miDirs(env, home)
  const configDir = options.configDir ?? dirs.config
  const dataDir = options.dataDir ?? dirs.data
  const configFile = options.configFile ?? resolveConfigFile(configDir)

  const loadedSkills = options.skillsConfig
    ? { config: options.skillsConfig, customHarnessNames: options.customHarnessNames ?? {} }
    : readSkillsConfigFile(configFile)
  const resolved = resolveMcpServers({ configFile, env, home })
  const content = renderMcpFallbackSkill({ servers: resolved.servers, blockedServers: options.blockedServers })

  const sourceDir = resolveSkillsSourceDir(loadedSkills.config, home)
  rmSync(path.join(resolveDisabledSkillsDir(sourceDir), MCP_FALLBACK_SKILL_NAME), { recursive: true, force: true })

  const skillDir = path.join(sourceDir, MCP_FALLBACK_SKILL_NAME)
  mkdirSync(skillDir, { recursive: true })
  const skillFile = path.join(skillDir, "SKILL.md")
  const temp = `${skillFile}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, content, "utf8")
  renameSync(temp, skillFile)

  let syncedHarnesses: string[] = []
  if (options.sync !== false) {
    const synced = syncSkills({
      configDir,
      dataDir,
      home,
      env,
      config: loadedSkills.config,
      customHarnessNames: loadedSkills.customHarnessNames,
      ...(options.which ? { which: options.which } : {}),
    })
    syncedHarnesses = synced.status.harnesses
      .filter((h) => h.enabled && (h.mode === "native" || h.mode === "via-claude" || h.state === "synced"))
      .map((h) => h.id)
  }

  return {
    name: MCP_FALLBACK_SKILL_NAME,
    path: skillFile,
    content,
    servers: [...new Set([MI_SERVER, ...resolved.servers.map((s) => s.name), ...(options.blockedServers ?? [])])],
    syncedHarnesses,
  }
}
