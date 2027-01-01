// GitHub Copilot headless JSON-RPC tool calls, permission requests, results, and MCP server configs as Mi's types.
import type { ToolCall } from "../driver"
import { resolveMcpCwd, type McpServer } from "../mcp"
import { asRecord, defined, isRecord, makeFilePatch, patchMeta, pickString, toolCall, type FilePatchMeta } from "./driver-base"

export interface CopilotToolCallInput {
  readonly toolCallId: string
  readonly toolName?: string
  readonly toolTitle?: string
  readonly arguments?: unknown
  readonly mcpServerName?: string
  readonly mcpToolName?: string
}

export interface CopilotToolResult {
  readonly output: string
  readonly error?: string
  readonly metadata?: Record<string, unknown>
}

const REPORT_INTENT_RE = /^report[_ ]intent$/i
const ASK_USER_RE = /^ask(?:ing)?[_ ](?:user|you a question)$/i

const SHELL_TOOLS = new Set(["bash", "powershell", "shell", "run_in_terminal"])
const READ_TOOLS = new Set(["view", "read"])
const WRITE_TOOLS = new Set(["create", "write"])
const EDIT_TOOLS = new Set(["edit", "apply_patch"])
const GREP_TOOLS = new Set(["grep", "rg", "lexical_code_search", "semantic_code_search"])

const PATH_KEYS = ["path", "file_path", "filePath"] as const
const SEARCH_PATH_KEYS = ["path", "paths", "directory"] as const
const COMMAND_KEYS = ["command", "cmd"] as const

/** Formats Mi's MCP servers for Copilot headless session config (`mcp.servers`). */
export function copilotMcpServers(
  servers?: ReadonlyArray<McpServer>,
  home?: string,
  directory?: string,
): Record<string, Record<string, unknown>> | undefined {
  if (!servers || servers.length === 0) return undefined
  const out: Record<string, Record<string, unknown>> = {}
  for (const server of servers) {
    if (server.type === "local") {
      out[server.name] = {
        type: "stdio",
        command: server.command,
        args: server.args,
        ...(Object.keys(server.env).length ? { env: server.env } : {}),
        ...(server.cwd ? { cwd: resolveMcpCwd(server.cwd, home, directory) } : {}),
        ...(server.timeout !== undefined ? { timeout: server.timeout } : {}),
        tools: ["*"],
      }
    } else {
      const timeoutMs = server.timeout ?? (server.toolTimeout ? server.toolTimeout * 1000 : undefined)
      out[server.name] = {
        type: "http",
        url: server.url,
        ...(Object.keys(server.headers).length ? { headers: server.headers } : {}),
        ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
        tools: ["*"],
      }
    }
  }
  return out
}

export const isReportIntentTool = (toolName?: string): boolean => Boolean(toolName && REPORT_INTENT_RE.test(toolName.trim()))

export const isAskUserTool = (toolName?: string): boolean => Boolean(toolName && ASK_USER_RE.test(toolName.trim()))

/** Normalizes Copilot headless `tool.execution_start` into a Mi `ToolCall`. */
export function copilotToolCall(input: CopilotToolCallInput): ToolCall {
  const id = input.toolCallId
  const args = parseArguments(input.arguments)
  const rawName = input.toolName?.trim()
  const normalized = rawName?.toLowerCase()

  if (input.mcpServerName && input.mcpToolName) {
    const server = input.mcpServerName
    const tool = input.mcpToolName
    return toolCall(id, `${server}_${tool}`, args, { name: `mcp__${server}__${tool}`, input: args })
  }

  if (isAskUserTool(rawName) || isAskUserTool(input.toolTitle)) {
    return toolCall(id, "question", { questions: copilotQuestions(args) }, { name: "ask_user", input: args })
  }

  if (normalized === "task" || normalized === "agent" || (typeof args.agent_type === "string" && typeof args.prompt === "string")) {
    const prompt = pickString(args, ["prompt"])
    const mapped = defined({
      description: pickString(args, ["description"]) ?? (prompt ? prompt.split("\n")[0]!.slice(0, 80) : undefined),
      subagent_type: pickString(args, ["agent_type", "subagent_type", "agent"]),
      prompt,
      model: pickString(args, ["model"]),
    })
    return toolCall(id, "task", mapped, { name: "task", input: mapped })
  }

  if (normalized && SHELL_TOOLS.has(normalized)) {
    return toolCall(id, "bash", { command: pickString(args, COMMAND_KEYS) ?? "" }, { name: rawName!, input: args })
  }

  if (normalized && READ_TOOLS.has(normalized)) {
    const path = pickString(args, PATH_KEYS) ?? ""
    let offset = typeof args.offset === "number" ? args.offset : undefined
    let limit = typeof args.limit === "number" ? args.limit : undefined
    if (offset === undefined && Array.isArray(args.view_range) && typeof args.view_range[0] === "number") {
      offset = args.view_range[0]
      if (limit === undefined && typeof args.view_range[1] === "number" && args.view_range[1] >= args.view_range[0]) {
        limit = args.view_range[1] - args.view_range[0] + 1
      }
    }
    return toolCall(id, "read", { path, offset, limit }, { name: rawName!, input: args })
  }

  if (normalized && WRITE_TOOLS.has(normalized)) {
    const path = pickString(args, PATH_KEYS) ?? ""
    const content = typeof args.file_text === "string" ? args.file_text : typeof args.content === "string" ? args.content : undefined
    return toolCall(id, "write", { path, content }, { name: rawName!, input: args })
  }

  if (normalized && EDIT_TOOLS.has(normalized)) {
    const patchPaths = normalized === "apply_patch" ? parseApplyPatchPaths(input.arguments) : []
    const first = pickString(args, PATH_KEYS) ?? patchPaths[0] ?? ""
    const rest = patchPaths.filter((p) => p !== first)
    const name = rest.length > 0 ? "apply_patch" : "edit"
    const nativeInput =
      normalized === "apply_patch"
        ? { path: first, ...(rest.length > 0 ? { paths: rest } : {}) }
        : args
    return toolCall(id, name, { path: first }, { name: normalized === "apply_patch" ? "edit" : rawName!, input: nativeInput })
  }

  if (normalized === "glob") {
    const pattern = pickString(args, ["pattern", "glob"]) ?? ""
    const path = pickPath(args, SEARCH_PATH_KEYS)
    return toolCall(id, "glob", { pattern, path }, { name: rawName!, input: args })
  }

  if (normalized && GREP_TOOLS.has(normalized)) {
    const pattern = pickString(args, ["pattern", "query"]) ?? ""
    const path = pickPath(args, SEARCH_PATH_KEYS)
    return toolCall(id, "grep", { pattern, path }, { name: rawName!, input: args })
  }

  if (normalized === "web_fetch") {
    const url = pickString(args, ["url"]) ?? ""
    return toolCall(id, "webfetch", { url }, { name: rawName!, input: args })
  }

  if (normalized === "web_search") {
    const query = pickString(args, ["query"]) ?? ""
    return toolCall(id, "websearch", { query }, { name: rawName!, input: args })
  }

  if (normalized === "skill") {
    const name = pickString(args, ["skill", "name"]) ?? ""
    return toolCall(id, "skill", { name }, { name: rawName!, input: args })
  }

  const fallback = rawName || input.toolTitle?.trim() || "tool"
  return toolCall(id, fallback, args, { name: fallback, input: args })
}

/** Translates Copilot's `permission.requested` payload into a Mi `ToolCall` that `subjectFor` classifies accurately. */
export function copilotPermissionToolCall(requestId: string, permissionRequest: Record<string, unknown>): ToolCall {
  const kind = pickString(permissionRequest, ["kind"])
  switch (kind) {
    case "shell": {
      const command = pickString(permissionRequest, ["fullCommandText", "intention"]) ?? ""
      return toolCall(requestId, "bash", { command })
    }
    case "write": {
      const paths = extractWritePaths(permissionRequest)
      const path = paths[0] ?? ""
      return toolCall(
        requestId,
        "edit",
        { path },
        { name: "edit", input: { path, ...(paths.length > 1 ? { paths: paths.slice(1) } : {}) } },
      )
    }
    case "read": {
      const path = pickString(permissionRequest, ["resolvedPath", "path", "fileName"]) ?? ""
      return toolCall(requestId, "read", { path })
    }
    case "mcp": {
      const server = pickString(permissionRequest, ["serverName"])
      const rawTool = pickString(permissionRequest, ["toolName"])
      // Copilot CLI prefixes MCP permission `toolName` with `<serverName>-` (e.g. `demo-ping`).
      const tool =
        server && rawTool && rawTool.startsWith(`${server}-`) && rawTool.length > server.length + 1
          ? rawTool.slice(server.length + 1)
          : rawTool
      const args = parseArguments(permissionRequest.args)
      const name = server && tool ? `${server}_${tool}` : tool || "mcp"
      const nativeName = server && tool ? `mcp__${server}__${tool}` : tool || "mcp"
      return toolCall(requestId, name, args, { name: nativeName, input: args })
    }
    case "url": {
      const url = pickString(permissionRequest, ["url"]) ?? ""
      return toolCall(requestId, "webfetch", { url })
    }
    default: {
      const name = kind || "permission"
      return toolCall(requestId, name, permissionRequest, { name, input: permissionRequest })
    }
  }
}

/** Extracts `FilePatchMeta` entries from a Copilot `write` permission request (`fileEdits` and/or unified `diff`). */
export function copilotWritePermissionPatches(permissionRequest: Record<string, unknown>): FilePatchMeta[] {
  if (permissionRequest.kind !== "write") return []
  const fileEdits = Array.isArray(permissionRequest.fileEdits) ? permissionRequest.fileEdits : []
  if (fileEdits.length > 1) {
    const patches: FilePatchMeta[] = []
    for (const raw of fileEdits) {
      const entry = asRecord(raw)
      const before = asRecord(entry.before)
      const after = asRecord(entry.after)
      const filePath = pickString(after, ["path"]) ?? pickString(before, ["path"]) ?? pickString(entry, ["path"])
      if (!filePath) continue
      const oldText = typeof before.content === "string" ? before.content : null
      const newText = typeof after.content === "string" ? after.content : ""
      patches.push(makeFilePatch({ filePath, oldText, newText }))
    }
    if (patches.length > 0) return patches
  }

  const diff = typeof permissionRequest.diff === "string" ? permissionRequest.diff : undefined
  const filePath = pickString(permissionRequest, ["resolvedPath", "fileName", "path"]) ?? extractWritePaths(permissionRequest)[0]
  if (diff && diff.trim() && filePath) return [patchMeta(filePath, inferPatchType(diff), diff)]

  if (fileEdits.length === 1) {
    const entry = asRecord(fileEdits[0])
    const before = asRecord(entry.before)
    const after = asRecord(entry.after)
    const target = pickString(after, ["path"]) ?? pickString(before, ["path"]) ?? pickString(entry, ["path"]) ?? filePath
    if (target && (typeof before.content === "string" || typeof after.content === "string")) {
      return [
        makeFilePatch({
          filePath: target,
          oldText: typeof before.content === "string" ? before.content : null,
          newText: typeof after.content === "string" ? after.content : "",
        }),
      ]
    }
  }
  return []
}

/** Extracts edited file paths reported on `tool.execution_complete` (`data.fileEdits`). */
export function copilotResultFilePaths(data: Record<string, unknown>): string[] {
  if (!Array.isArray(data.fileEdits)) return []
  const out: string[] = []
  for (const raw of data.fileEdits) {
    const file = pickString(raw, ["path"])
    if (file && !out.includes(file)) out.push(file)
  }
  return out
}

/** Extracts a Mi tool result (output, error, diff/exit metadata) from Copilot's `tool.execution_complete` data. */
export function copilotToolResult(
  data: Record<string, unknown>,
  options?: { readonly liveOutput?: string; readonly patches?: ReadonlyArray<FilePatchMeta> },
): CopilotToolResult {
  const result = asRecord(data.result)
  const content = typeof result.content === "string" ? result.content : undefined
  const detailed = typeof result.detailedContent === "string" ? result.detailedContent : undefined
  const blocks = Array.isArray(result.contents) ? contentBlocksText(result.contents) : undefined
  const output =
    (content && content.length > 0 ? content : undefined) ??
    (detailed && detailed.length > 0 ? detailed : undefined) ??
    (blocks && blocks.length > 0 ? blocks : undefined) ??
    options?.liveOutput ??
    content ??
    detailed ??
    ""

  const shellExec = asRecord(data.shellExecution)
  const exitCode = typeof shellExec.exitCode === "number" ? shellExec.exitCode : undefined

  const errorObj = asRecord(data.error)
  const errorMessage =
    (typeof errorObj.message === "string" && errorObj.message.trim() ? errorObj.message : undefined) ??
    (typeof data.error === "string" && data.error.trim() ? data.error : undefined)
  const error =
    data.success === false
      ? (errorMessage ?? (output || "Tool failed"))
      : exitCode !== undefined && exitCode !== 0
        ? (errorMessage ?? `Exit code ${exitCode}`)
        : undefined

  const files = data.success !== false && options?.patches?.length ? [...options.patches] : undefined
  const metadata =
    files || exitCode !== undefined
      ? { ...(files ? { files } : {}), ...(exitCode !== undefined ? { exit: exitCode } : {}) }
      : undefined

  return {
    output,
    ...(error !== undefined ? { error } : {}),
    ...(metadata ? { metadata } : {}),
  }
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      return asRecord(JSON.parse(value))
    } catch {
      return {}
    }
  }
  return {}
}

function parseApplyPatchPaths(value: unknown): string[] {
  if (typeof value !== "string") return []
  const paths: string[] = []
  for (const match of value.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$|^\*\*\* Move to:\s*(.+)$/gm)) {
    const file = (match[1] ?? match[2])?.trim()
    if (file && !paths.includes(file)) paths.push(file)
  }
  return paths
}

function extractWritePaths(permissionRequest: Record<string, unknown>): string[] {
  const paths: string[] = []
  const add = (value: string | undefined) => {
    if (value && !paths.includes(value)) paths.push(value)
  }
  if (Array.isArray(permissionRequest.fileEdits)) {
    for (const raw of permissionRequest.fileEdits) {
      const entry = asRecord(raw)
      add(pickString(entry.after, ["path"]))
      add(pickString(entry.before, ["path"]))
      add(pickString(entry, ["path"]))
    }
  }
  if (paths.length === 0) add(pickString(permissionRequest, ["resolvedPath", "fileName", "path"]))
  return paths
}

function pickPath(args: Record<string, unknown>, keys: ReadonlyArray<string>): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === "string" && value.trim()) return value
    if (Array.isArray(value)) {
      const first = value.find((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
      if (first) return first
    }
  }
  return undefined
}

function copilotQuestions(fields: Record<string, unknown>): Array<{ question: string; options?: Array<{ label: string }> }> {
  const question = pickString(fields, ["question", "message"])?.trim()
  if (!question) return []
  const choices = Array.isArray(fields.choices)
    ? fields.choices.filter((choice): choice is string => typeof choice === "string" && choice.trim() !== "")
    : []
  return [{ question, ...(choices.length > 0 ? { options: choices.map((label) => ({ label })) } : {}) }]
}

function inferPatchType(diff: string): FilePatchMeta["type"] {
  if (/^--- \/dev\/null(?:\s|$)/m.test(diff)) return "add"
  if (/^\+\+\+ \/dev\/null(?:\s|$)/m.test(diff)) return "delete"
  return "update"
}

function contentBlocksText(contents: ReadonlyArray<unknown>): string {
  return contents
    .flatMap((entry) => {
      if (typeof entry === "string") return [entry]
      const block = asRecord(entry)
      if (block.type === "text" || block.type === "terminal" || block.type === undefined) {
        if (typeof block.text === "string") return [block.text]
        if (typeof block.value === "string") return [block.value]
      }
      return []
    })
    .join("\n")
}
