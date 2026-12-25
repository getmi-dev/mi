// Antigravity's ACP tool calls as OpenCode's tools. agy names a call by its title ("Run update_steps", "Running
// client_view_file") and puts its own field names in rawInput (CommandLine, TargetFile, AbsolutePath…); its ACP
// `kind` says what the call does.
import type { ToolCall } from "../driver"
import { kindTool, namedTool, pick, record, sessionRefOf, taskTool, toolCall, type AcpToolState } from "./acp-tools"

export type { AcpToolState }
export { sessionRefOf }

/** The tool a title names: "Running client_view_file" → "client_view_file", "Run git push?" stays a title. */
export function toolName(title: string | undefined) {
  const match = /^(?:Running|Run)\s+([A-Za-z0-9_.-]+)\??$/.exec(title?.trim() ?? "")
  return match?.[1]
}

/** agy's checklist tool, reported only as tool calls; Mi shows it as the todo list. */
export const isStepsCall = (state: AcpToolState) => toolName(state.title) === "update_steps"

/** agy's native subagent tool call. */
export const isSubagentCall = (state: AcpToolState) => toolName(state.title) === "invoke_subagent"

/** agy's inter-agent messaging tool (used to send follow-ups to an existing subagent). */
export const isSendMessageCall = (state: AcpToolState) => toolName(state.title) === "send_message"

/** agy's subagent lifecycle management tool (`list`, `kill`, `kill_all`). */
export const isManageSubagentsCall = (state: AcpToolState) => toolName(state.title) === "manage_subagents"

const SUBAGENT_TOOL_PREFIX_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i

/** Parses agy's `<subagentConversationId>:<toolCallId>` prefix on subagent tool calls sent over the parent stream. */
export function parseSubagentToolId(toolCallId: string): { convId: string; callId: string } | undefined {
  const match = SUBAGENT_TOOL_PREFIX_RE.exec(toolCallId)
  if (!match?.[1] || !match[2]) return undefined
  return { convId: match[1].toLowerCase(), callId: match[2] }
}

/** agy's interactive question tool; answered via ACP elicitation when the client advertises it. */
export const isQuestionCall = (state: AcpToolState) => toolName(state.title) === "ask_question"

/** The checklist an update_steps call carries. */
export function stepsOf(state: AcpToolState) {
  const steps = record(state.rawInput).steps
  if (!Array.isArray(steps)) return undefined
  return steps.flatMap((step) => {
    const value = record(step)
    if (typeof value.title !== "string") return []
    const status = value.status === "done" ? "completed" : value.status === "in_progress" || value.status === "inProgress" ? "in_progress" : String(value.status ?? "pending")
    return [{ content: value.title, status }]
  })
}

export function agyTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
  const byKind = kindTool(state)
  if (byKind) return byKind
  // Other tools by the name in their title; MCP tools as `server_tool`.
  const id = state.toolCallId
  const input = state.rawInput
  const name = toolName(state.title) ?? state.title ?? "tool"
  const fields = record(input)
  if (name === "ask_question") {
    const questions = Array.isArray(fields.questions) ? fields.questions : []
    return toolCall(
      id,
      "question",
      {
        questions: questions.map((entry) => {
          const item = record(entry)
          return {
            question: item.question,
            ...(Array.isArray(item.options)
              ? { options: item.options.map((option) => (typeof option === "string" ? { label: option } : option)) }
              : {}),
            ...(item.is_multi_select !== undefined ? { multiple: item.is_multi_select } : {}),
          }
        }),
      },
      { name, input: fields },
    )
  }
  if (isSubagentCall(state) || sessionRefOf(state.content)) {
    const prompt = pick(input, ["Prompt", "prompt"])
    const role = pick(input, ["Role", "role", "Description", "description"])
    const typeName = pick(input, ["TypeName", "type_name"])
    const model = pick(input, ["Model", "model"])
    return taskTool(id, {
      description: role ?? (prompt ? prompt.split("\n")[0]!.slice(0, 80) : undefined) ?? state.title ?? "Subagent",
      subagent_type: typeName ?? role ?? "Antigravity",
      prompt,
      model,
    })
  }
  return namedTool(state, name, mcpServers)
}
