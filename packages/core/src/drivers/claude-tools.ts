// Claude Code's tools as OpenCode's: names and input keys the TUI's renderers read, and their results as output
// text and metadata (an edit's diff, a command's exit code, match counts).
import type { ToolCall } from "../driver"
import { asRecord, defined, isRecord, patchMeta } from "./driver-base"

export interface ToolResult {
  readonly output: string
  readonly error?: string
  readonly metadata?: Record<string, unknown>
}

type Input = Record<string, unknown>

const text = (value: unknown) => (typeof value === "string" ? value : undefined)

/** A Claude tool call in OpenCode's terms; `native` keeps Claude's own for permission rules. */
export function claudeTool(id: string, name: string, input: Input): ToolCall {
  const native = { name, input }
  const call = (mapped: string, mappedInput: Input): ToolCall => ({ id, name: mapped, input: defined(mappedInput), native })
  switch (name) {
    case "Bash":
      return call("bash", { command: input.command, description: input.description })
    case "Read":
      return call("read", { path: input.file_path, offset: input.offset, limit: input.limit })
    case "Write":
      return call("write", { path: input.file_path, content: input.content })
    case "Edit":
    case "MultiEdit":
      return call("edit", { path: input.file_path })
    case "NotebookEdit":
      return call("edit", { path: input.notebook_path })
    case "Glob":
      return call("glob", { pattern: input.pattern, path: input.path })
    case "Grep":
      return call("grep", { pattern: input.pattern, path: input.path ?? input.glob })
    case "WebFetch":
      return call("webfetch", { url: input.url })
    case "WebSearch":
      return call("websearch", { query: input.query })
    case "Task":
    case "Agent":
      return call("task", { description: input.description, prompt: input.prompt, subagent_type: input.subagent_type, model: input.model })
    case "TodoWrite":
      return call("todowrite", {
        todos: (Array.isArray(input.todos) ? input.todos : []).filter(isRecord).map((todo) => ({ content: todo.content, status: todo.status })),
      })
    case "AskUserQuestion":
      return call("question", {
        questions: (Array.isArray(input.questions) ? input.questions : []).filter(isRecord).map((question) => ({
          question: question.question,
          header: question.header,
          options: question.options,
          multiple: question.multiSelect,
        })),
      })
    case "Skill":
      return call("skill", { id: input.skill ?? input.command })
    default:
      return call(name, input)
  }
}

/** A `tool_result` block (and the structured result Claude attaches to it) as output and metadata. */
export function claudeToolResult(
  call: ToolCall,
  block: { content?: unknown; is_error?: boolean },
  structured: unknown,
): ToolResult {
  const output = resultText(block.content)
  if (block.is_error) return { output: "", error: stripErrorTags(output) || "The tool failed" }
  const result = asRecord(structured)
  switch (call.native.name) {
    case "Bash": {
      const stdout = text(result.stdout)
      const stderr = text(result.stderr)
      const combined = stdout || stderr ? [stdout, stderr].filter(Boolean).join("\n") : output
      return { output: combined, metadata: defined({ output: combined, description: call.input.description }) }
    }
    case "Read": {
      const content = text(asRecord(result.file).content)
      return { output: content ?? output }
    }
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit": {
      const file = editedFile(call, result)
      return { output: output || `Edited ${file?.filePath ?? call.input.path}`, ...(file ? { metadata: { files: [file] } } : {}) }
    }
    case "Glob":
      return { output: lines(result.filenames) ?? output, metadata: defined({ count: result.numFiles }) }
    case "Grep":
      return {
        output: text(result.content) ?? lines(result.filenames) ?? output,
        metadata: defined({ matches: result.numMatches ?? result.numLines ?? result.numFiles }),
      }
    default:
      return { output }
  }
}

/** OpenCode's patch metadata for an edit, from Claude's structured patch. */
function editedFile(call: ToolCall, result: Input) {
  const filePath = text(result.filePath) ?? text(call.input.path)
  const hunks = Array.isArray(result.structuredPatch) ? (result.structuredPatch as Hunk[]) : undefined
  if (!filePath || !hunks) return undefined
  const added = result.type === "create" || (result.originalFile === null && call.native.name === "Write")
  const body = hunks.flatMap((hunk) => [
    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    ...hunk.lines,
  ])
  // A new file's whole content, when Claude sends no hunks for it.
  const content = text(result.content)
  const diffLines =
    body.length || !added || !content
      ? body
      : [`@@ -0,0 +1,${content.split("\n").length} @@`, ...content.split("\n").map((line) => `+${line}`)]
  const relative = filePath.replace(/^\/+/, "")
  const patch = [`--- ${added ? "/dev/null" : `a/${relative}`}`, `+++ b/${relative}`, ...diffLines].join("\n")
  return patchMeta(filePath, added ? "add" : "update", patch)
}

interface Hunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

const lines = (value: unknown) => (Array.isArray(value) ? value.filter((item) => typeof item === "string").join("\n") : undefined)

/** A tool result's text: a string, or its text blocks (images are left out). */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((block: Input) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : block?.type === "image" ? ["(image)"] : []))
    .join("\n")
}

/** Claude wraps tool errors as `<tool_use_error>…</tool_use_error>`. */
const stripErrorTags = (value: string) => value.trim().replace(/^<tool_use_error>([\s\S]*)<\/tool_use_error>$/, "$1").trim()
