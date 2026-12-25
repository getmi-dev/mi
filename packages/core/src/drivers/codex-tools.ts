// Codex's thread items as OpenCode's tools: commands as bash (unwrapped from Codex's `bash -lc`), patches as edits with
// their diffs, MCP and dynamic tools, web searches and viewed images.
import type { ThreadItem } from "./codex-protocol/v2/ThreadItem"
import type { ToolCall } from "../driver"
import { asRecord, patchMeta } from "./driver-base"

export interface CodexToolResult {
  readonly output: string
  readonly error?: string
  readonly metadata?: Record<string, unknown>
}

/** Item types that are tool calls. */
export const TOOL_ITEMS = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "imageView", "collabAgentToolCall"])

/** `bash -lc 'ls -la'` → `ls -la`, as Codex runs every command through a login shell. */
export function unwrapCommand(command: string) {
  const trimmed = command.trim()
  const prefix = /^(?:\/usr)?(?:\/bin\/)?(?:ba|z|da)?sh -l?c (?:-- )?/.exec(trimmed)
  if (!prefix) return command
  const rest = trimmed.slice(prefix[0].length)
  const quote = rest[0]
  if (quote !== "'" && quote !== '"') return command
  if (quote === "'") {
    let out = ""
    let index = 1
    while (index < rest.length) {
      if (rest[index] === "'") {
        if (rest.slice(index, index + 4) === "'\\''") {
          out += "'"
          index += 4
          continue
        }
        return index === rest.length - 1 ? out : command
      }
      out += rest[index++]
    }
    return command
  }
  let out = ""
  let index = 1
  while (index < rest.length) {
    if (rest[index] === "\\" && index + 1 < rest.length && '"\\$`'.includes(rest[index + 1]!)) {
      out += rest[index + 1]
      index += 2
      continue
    }
    if (rest[index] === '"') return index === rest.length - 1 ? out : command
    out += rest[index++]
  }
  return command
}

export function codexTool(item: ThreadItem): ToolCall | undefined {
  const native = { name: item.type, input: item as unknown as Record<string, unknown> }
  switch (item.type) {
    case "commandExecution": {
      const command = unwrapCommand(item.command)
      return { id: item.id, name: "bash", input: { command }, native: { name: "bash", input: { command: item.command } } }
    }
    case "fileChange": {
      const paths = item.changes.flatMap((change) => [change.path, ...(change.kind.type === "update" && change.kind.move_path ? [change.kind.move_path] : [])])
      // One file shows as an edit; several as a patch, which lists each file's diff.
      const name = item.changes.length > 1 ? "apply_patch" : "edit"
      return { id: item.id, name, input: { path: paths[0] ?? "" }, native: { name: "edit", input: { path: paths[0] ?? "", paths: paths.slice(1) } } }
    }
    case "mcpToolCall": {
      const input = asRecord(item.arguments)
      return { id: item.id, name: `${item.server}_${item.tool}`, input, native: { name: `mcp__${item.server}__${item.tool}`, input } }
    }
    case "dynamicToolCall": {
      const input = asRecord(item.arguments)
      return { id: item.id, name: item.tool, input, native: { name: item.tool, input } }
    }
    case "webSearch": {
      const action = (item as { action?: { type: string; query?: string | null; url?: string | null } }).action
      const url = action?.type === "openPage" || action?.type === "findInPage" ? action.url : undefined
      if (url) return { id: item.id, name: "webfetch", input: { url }, native: { name: "webfetch", input: { url } } }
      const query = action?.query ?? (item as { query?: string }).query ?? ""
      return { id: item.id, name: "websearch", input: { query }, native: { name: "websearch", input: { query } } }
    }
    case "imageView":
      return { id: item.id, name: "read", input: { path: item.path }, native: { name: "read", input: { path: item.path } } }
    case "collabAgentToolCall": {
      const prompt = item.prompt?.trim() || undefined
      const description = prompt ? prompt.split("\n")[0]!.slice(0, 80) : String(item.tool)
      return {
        id: item.id,
        name: "task",
        input: {
          description,
          subagent_type: "Codex",
          ...(prompt ? { prompt } : {}),
          ...(item.model ? { model: item.model } : {}),
        },
        native,
      }
    }
    default:
      return undefined
  }
}

/** The result of a finished tool item. */
export function codexToolResult(item: ThreadItem): CodexToolResult {
  switch (item.type) {
    case "commandExecution": {
      const output = item.aggregatedOutput ?? ""
      const metadata = { output, ...(item.exitCode === null ? {} : { exit: item.exitCode }) }
      if (item.status === "completed") return { output, metadata }
      return {
        output,
        error: item.status === "declined" ? "Declined" : item.exitCode !== null ? `Exit code ${item.exitCode}` : item.status,
        metadata,
      }
    }
    case "fileChange": {
      const files = editedFiles(item)
      const summary = item.changes.map((change) => change.path).join("\n")
      if (item.status === "completed") return { output: `Changed ${summary}`, metadata: { files } }
      return { output: "", error: item.status === "declined" ? "Declined" : `The patch was not applied (${item.status})`, metadata: { files } }
    }
    case "mcpToolCall": {
      if (item.error) return { output: "", error: item.error.message }
      return { output: contentText(item.result?.content ?? []) }
    }
    case "dynamicToolCall": {
      const output = contentText(item.contentItems ?? [])
      return item.success === false ? { output, error: "The tool failed" } : { output }
    }
    case "collabAgentToolCall": {
      const states = Object.entries(item.agentsStates ?? {})
        .flatMap(([id, state]) => (state ? [`${state.message ?? `${id}: ${state.status}`}`] : []))
        .join("\n\n")
      const output = states || `${item.tool} (${item.status})`
      if (item.status === "failed" || item.status === "interrupted") return { output, error: output }
      return { output }
    }
    default:
      return { output: "" }
  }
}

/** A patch's diffs, as OpenCode's patch metadata. */
export const editedFiles = (item: Extract<ThreadItem, { type: "fileChange" }>) => item.changes.map(editedFile)

/** One file's diff, as OpenCode's patch metadata. */
function editedFile(change: Extract<ThreadItem, { type: "fileChange" }>["changes"][number]) {
  const type = change.kind.type === "add" ? "add" : change.kind.type === "delete" ? "delete" : "update"
  const target = change.kind.type === "update" && change.kind.move_path ? change.kind.move_path : change.path
  const empty = change.diff === ""
  const body = change.diff.endsWith("\n") ? change.diff.slice(0, -1) : change.diff
  const lines = empty ? [] : body.split("\n")
  // Codex sends an added file's content without hunk markers.
  const hunks =
    type === "add" && !body.startsWith("@@")
      ? lines.length
        ? [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)]
        : []
      : lines
  const header = (prefix: string, file: string) => `${prefix}/${file.replace(/^\/+/, "")}`
  const patch = [`--- ${type === "add" ? "/dev/null" : header("a", change.path)}`, `+++ ${type === "delete" ? "/dev/null" : header("b", target)}`, ...hunks].join("\n")
  return patchMeta(target, type, patch)
}

function contentText(content: ReadonlyArray<unknown>) {
  return content
    .flatMap((block) => {
      const value = asRecord(block)
      if (typeof value.text === "string") return [value.text]
      if (value.type === "image" || value.type === "inputImage") return ["(image)"]
      return []
    })
    .join("\n")
}
