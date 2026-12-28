// ACP tool calls as OpenCode's tools. An ACP `kind` says what a call does (execute, read, edit, search, fetch…);
// rawInput carries the agent's own field names, so each mapping reads the common spellings. Drivers name the calls
// `kind` doesn't cover (agy from its titles, Copilot from its own tool names).
import type { ToolCall } from "../driver"
import { asRecord, makeFilePatch, pickString, toolCall } from "./driver-base"

/** What Mi keeps of a tool call: ACP's fields, merged across its updates. */
export interface AcpToolState {
  readonly toolCallId: string
  name?: string
  title?: string
  kind?: string | null
  status?: string | null
  rawInput?: unknown
  rawOutput?: unknown
  content?: ReadonlyArray<unknown> | null
  locations?: ReadonlyArray<{ readonly path: string }> | null
  _meta?: Record<string, unknown> | null
}

export interface AcpToolResult {
  readonly output: string
  readonly error?: string
  readonly metadata?: Record<string, unknown>
}

const COMMAND_KEYS = ["CommandLine", "command_line", "commandLine", "command", "cmd"]
const EDIT_PATH_KEYS = ["TargetFile", "target_file", "file_path", "AbsolutePath", "absolute_path", "Path", "path", "SourcePath", "DestinationPath"]
const READ_PATH_KEYS = ["AbsolutePath", "absolute_path", "Path", "File", "DirectoryPath", "path", "file_path"]
const QUERY_KEYS = ["Query", "query", "Pattern", "pattern", "SearchPattern"]
const URL_KEYS = ["Url", "url", "URL"]

export const record = asRecord
export const pick = pickString
export { toolCall }

function pickAll(value: unknown, keys: ReadonlyArray<string>): string[] {
  const fields = record(value)
  const out: string[] = []
  for (const key of keys) {
    const found = fields[key]
    if (typeof found === "string" && found.trim()) out.push(found)
  }
  return out
}

const isEmptyCollection = (value: unknown) =>
  (Array.isArray(value) && value.length === 0) ||
  (Boolean(value) && typeof value === "object" && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length === 0)

/** Merges an ACP tool update into what Mi keeps of the call without clobbering populated fields with empty placeholders. */
export function mergeTool(state: AcpToolState, update: object) {
  const target = state as unknown as Record<string, unknown>
  for (const [key, value] of Object.entries(update)) {
    if (key === "sessionUpdate" || value === undefined || value === null) continue
    if ((key === "rawInput" || key === "_meta" || key === "locations") && isEmptyCollection(value)) {
      const existing = target[key]
      if (existing !== undefined && existing !== null && !isEmptyCollection(existing)) continue
    }
    target[key] = value
  }
  return state
}

/** Collects deduplicated file paths from ACP `locations` and `rawInput` keys. */
export function collectPaths(state: AcpToolState, keys: ReadonlyArray<string>): string[] {
  return [...new Set([...(state.locations ?? []).map((item) => item.path), ...pickAll(state.rawInput, keys)].filter(Boolean))]
}

/** Builds a canonical `task` ToolCall with normalized `native` so permission rules match `task` by subagent type. */
export function taskTool(
  id: string,
  input: { readonly description?: string; readonly subagent_type?: string; readonly prompt?: string; readonly model?: string },
): ToolCall {
  const mapped = {
    description: input.description ?? (input.prompt ? input.prompt.split("\n")[0]!.slice(0, 80) : undefined),
    subagent_type: input.subagent_type,
    prompt: input.prompt,
    model: input.model,
  }
  return toolCall(id, "task", mapped)
}

const isBashTool = (state: AcpToolState) => state.kind === "execute" || (!state.kind && Boolean(pick(state.rawInput, COMMAND_KEYS)))

function splitMcpName(name: string, servers?: ReadonlyArray<string>): [string, string] | undefined {
  const double = /^mcp__([^_]+)__(.+)$/.exec(name)
  if (double) return [double[1]!, double[2]!]
  if (!name.startsWith("mcp_")) return undefined
  if (servers?.length) {
    const sorted = [...servers].sort((a, b) => b.length - a.length)
    for (const server of sorted) {
      for (const prefix of [`mcp__${server}__`, `mcp_${server}_`]) {
        if (name.startsWith(prefix) && name.length > prefix.length) return [server, name.slice(prefix.length)]
      }
    }
  }
  const match = /^mcp_([^_]+)_(.+)$/.exec(name)
  return match ? [match[1]!, match[2]!] : undefined
}

/** An ACP display-only SessionReference carried in a tool call's content, if any. */
export function sessionRefOf(content: ReadonlyArray<unknown> | null | undefined): string | undefined {
  for (const entry of content ?? []) {
    const value = record(entry)
    if (value.type === "session" && typeof value.sessionId === "string" && value.sessionId) return value.sessionId
  }
  return undefined
}

/** The call as one of OpenCode's tools by its ACP kind; undefined when the kind doesn't say. */
export function kindTool(state: AcpToolState): ToolCall | undefined {
  const id = state.toolCallId
  const input = state.rawInput
  const location = state.locations?.[0]?.path
  if (isBashTool(state)) return toolCall(id, "bash", { command: pick(input, COMMAND_KEYS) ?? "" })
  switch (state.kind) {
    case "edit":
    case "delete":
    case "move": {
      const paths = [...new Set([...(state.locations ?? []).map((item) => item.path), ...pickAll(input, EDIT_PATH_KEYS)].filter(Boolean))]
      return toolCall(id, "edit", { path: paths[0] ?? "" }, { name: "edit", input: { path: paths[0] ?? "", paths: paths.slice(1) } })
    }
    case "read": {
      const paths = [...new Set([...(state.locations ?? []).map((item) => item.path), ...pickAll(input, READ_PATH_KEYS)].filter(Boolean))]
      return toolCall(id, "read", { path: paths[0] ?? "" }, { name: "read", input: { path: paths[0] ?? "", ...(paths.length > 1 ? { paths: paths.slice(1) } : {}) } })
    }
    case "search": {
      const pattern = pick(input, QUERY_KEYS) ?? state.title ?? ""
      return toolCall(id, "grep", { pattern, path: location ?? pick(input, ["SearchPath", "Path", "DirectoryPath", "path"]) })
    }
    case "fetch": {
      const url = pick(input, URL_KEYS)
      if (url) return toolCall(id, "webfetch", { url })
      return toolCall(id, "websearch", { query: pick(input, QUERY_KEYS) ?? state.title ?? "" })
    }
  }
  return undefined
}

/** A call by name: an MCP tool (`mcp_<server>_<tool>`) as `server_tool`, anything else as itself. */
export function namedTool(state: AcpToolState, name: string, mcpServers?: ReadonlyArray<string>): ToolCall {
  const fields = record(state.rawInput)
  const mcp = splitMcpName(name, mcpServers)
  return mcp
    ? toolCall(state.toolCallId, `${mcp[0]}_${mcp[1]}`, fields, { name: `mcp__${mcp[0]}__${mcp[1]}`, input: fields })
    : toolCall(state.toolCallId, name, fields, { name, input: fields })
}

/** A finished call's output, its error when it failed, and an edit's diff. */
export function acpToolResult(state: AcpToolState): AcpToolResult {
  const output = record(state.rawOutput)
  const rawMeta = record(output.metadata)
  const combined = pick(output, ["combinedOutput", "combined_output", "output"])
  const text = contentText(state.content) || combined || pick(output, ["content", "detailedContent"]) || (typeof state.rawOutput === "string" ? state.rawOutput : "")
  const exit =
    typeof output.exitCode === "number"
      ? output.exitCode
      : typeof output.exit_code === "number"
        ? output.exit_code
        : typeof rawMeta.exit === "number"
          ? rawMeta.exit
          : undefined
  const files = diffs(state.content)
  const metadata = {
    ...(files.length ? { files } : {}),
    ...(exit === undefined ? {} : { exit }),
    ...(isBashTool(state) ? { output: combined ?? text } : {}),
  }
  // Some agents (agy) report a command as completed when it exits non-zero.
  const failed = state.status === "failed" || (exit !== undefined && exit !== 0)
  if (!failed) return { output: text, ...(Object.keys(metadata).length ? { metadata } : {}) }
  return {
    output: text,
    error: exit !== undefined && exit !== 0 ? `Exit code ${exit}` : text.trim() || "The tool failed",
    ...(Object.keys(metadata).length ? { metadata } : {}),
  }
}

function contentText(content: ReadonlyArray<unknown> | null | undefined) {
  return (content ?? [])
    .flatMap((entry) => {
      const value = record(entry)
      const block = record(value.content)
      return value.type === "content" && block.type === "text" && typeof block.text === "string" ? [block.text] : []
    })
    .join("\n")
}

/** ACP diffs as OpenCode's patch metadata. */
function diffs(content: ReadonlyArray<unknown> | null | undefined) {
  return (content ?? []).flatMap((entry) => {
    const value = record(entry)
    if (value.type !== "diff" || typeof value.path !== "string") return []
    const oldText = typeof value.oldText === "string" ? value.oldText : null
    const newText = typeof value.newText === "string" ? value.newText : ""
    return [makeFilePatch({ filePath: value.path, oldText, newText })]
  })
}
