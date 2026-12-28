// OpenCode through `opencode acp`, its Agent Client Protocol server: one unmodified `opencode` process per Mi
// session, using the user's own connected providers, AGENTS.md, skills, commands, and MCP servers. Mi passes its
// own MCP servers via ACP `session/new` / `session/resume`, injects `permission: { "*": "ask" }` via
// `OPENCODE_CONFIG_CONTENT` so every tool call routes through Mi's permission rules (never selecting `allow_always`),
// steers running turns via `_session/steering`, forks whole sessions via `session/fork`, and mirrors native
// subagents via `opencode/session/child_update`.
import type { ClientApp, SessionNotification } from "@agentclientprotocol/sdk"
import type { DriverHost, DriverSession, HarnessStatus, StartInput, ToolCall } from "../driver"
import { AcpDriver, AcpSession, type AcpRuntime } from "./acp"
import { collectPaths, kindTool, namedTool, pick, record, taskTool, toolCall, type AcpToolState } from "./acp-tools"

export const OPENCODE_SIGN_IN = "OpenCode has no connected providers or models. Run `opencode auth login` to connect a provider."

const CHILD_UPDATE_CAP = "opencode/child-session-updates"
const CHILD_UPDATE_METHOD = "opencode/session/child_update"
const RUNTIME: AcpRuntime = { executable: () => Bun.which("opencode") ?? undefined }

/**
 * Merges Mi's strict ask-all permission policy into `OPENCODE_CONFIG_CONTENT` so every OpenCode tool call
 * reaches Mi's permission handler instead of auto-allowing per user defaults, while preserving other config keys.
 */
export function mergeOpenCodePermissionConfig(existing?: string): string {
  let base: Record<string, unknown> = {}
  if (existing?.trim()) {
    try {
      const parsed = JSON.parse(existing)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = { ...(parsed as Record<string, unknown>) }
    } catch {
      // Malformed user env JSON: ignore and enforce Mi's permission gate.
    }
  }
  return JSON.stringify({
    ...base,
    permission: {
      "*": "ask",
      todowrite: "allow",
      question: "allow",
    },
  })
}

export class OpenCodeDriver extends AcpDriver {
  readonly id = "opencode"
  readonly name = "OpenCode"
  readonly binary = "opencode"
  readonly signIn = OPENCODE_SIGN_IN
  protected override readonly projectSkillDirs = [".agents/skills", ".agent/skills", ".opencode/skills", ".claude/skills"]
  protected override readonly homeSkillDirs = [".config/opencode/skills", ".claude/skills"]

  constructor(runtime: AcpRuntime = RUNTIME) {
    super(runtime)
  }

  args() {
    return ["acp"]
  }

  protected override env(baseEnv?: Readonly<Record<string, string>>) {
    return {
      OPENCODE_CONFIG_CONTENT: mergeOpenCodePermissionConfig(
        baseEnv ? baseEnv.OPENCODE_CONFIG_CONTENT : process.env.OPENCODE_CONFIG_CONTENT,
      ),
    }
  }

  override isSignInError(error: unknown) {
    const value = error as { code?: number; message?: string }
    return value?.code === -32000 || /no connected providers|opencode auth login|not (?:logged|signed) in|authenticat/i.test(value?.message ?? "")
  }

  override clientCapabilities(input: { session: boolean }) {
    return {
      subagents: {},
      _meta: { [CHILD_UPDATE_CAP]: true },
      ...(input.session ? { elicitation: { form: {} } } : {}),
    }
  }

  mapTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
    return openCodeTool(state, mcpServers)
  }

  protected override async probe(executable?: string): Promise<HarnessStatus> {
    const status = await super.probe(executable)
    if (status.signedIn && status.models.length === 0) {
      return { ...status, signedIn: false, problem: OPENCODE_SIGN_IN }
    }
    return status
  }

  async fork(input: { directory: string; id: string }) {
    return this.forkSession(input)
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new OpenCodeSession(input, host, this)
  }
}

class OpenCodeSession extends AcpSession<OpenCodeDriver> {
  protected override readonly reopen = "resume"
  protected override readonly buildMode = "build"
  private readonly toolCallByChild = new Map<string, string>()
  private readonly agentByChild = new Map<string, string>()

  protected override extend(app: ClientApp, current: () => boolean) {
    return app.onNotification("*", ({ method, params }) => {
      if (current() && method.replace(/^_/, "") === CHILD_UPDATE_METHOD) {
        this.handleChildUpdate(params as OpenCodeChildUpdate)
      }
    })
  }

  protected override toolChanged(state: AcpToolState, mapped: ToolCall, _finished: boolean) {
    if (mapped.name !== "task") return
    const meta = record(record(state.rawOutput).metadata)
    const childId = pick(meta, ["sessionID", "sessionId"])
    if (!childId) return
    const agent = pick(record(state.rawInput), ["agent", "subagent_type"])
    this.toolCallByChild.set(childId, state.toolCallId)
    if (agent) this.agentByChild.set(childId, agent)
    if (this.subagents.has(childId)) {
      this.host.emit({
        type: "subagent.updated",
        id: childId,
        toolCallId: state.toolCallId,
        ...(agent ? { agent } : {}),
      })
    }
  }

  protected override reset() {
    this.toolCallByChild.clear()
    this.agentByChild.clear()
  }

  private handleChildUpdate(event: OpenCodeChildUpdate) {
    if (!event || typeof event !== "object") return
    if (event.rootSessionId && this.nativeId && event.rootSessionId !== this.nativeId) return
    const id = typeof event.childSessionId === "string" && event.childSessionId ? event.childSessionId : undefined
    if (!id) return
    const parentId =
      typeof event.parentSessionId === "string" && event.parentSessionId && event.parentSessionId !== this.nativeId
        ? event.parentSessionId
        : undefined
    const title = typeof event.title === "string" && event.title.trim() ? event.title.trim() : undefined

    let child = this.subagents.get(id)
    if (!child) {
      if (event.type === "status" && (event.status === "completed" || event.status === "failed" || event.status === "error" || event.status === "cancelled" || event.status === "interrupted")) {
        return
      }
      const toolCallId = this.toolCallByChild.get(id)
      const agent = this.agentByChild.get(id) ?? "OpenCode"
      child = this.addSubagent({ id, acp: true, canCancel: false, running: true, ...(parentId ? { parentId } : {}) })
      this.host.emit({
        type: "subagent.started",
        id,
        ...(parentId ? { parentId } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        ...(title ? { title } : {}),
        agent,
      })
    }

    if (event.type === "update" && event.update) {
      this.updateSubagent(child, { sessionId: id, update: event.update })
      return
    }

    if (event.type === "status") {
      switch (event.status) {
        case "running":
          if (!child.running) {
            child.running = true
            this.host.emit({ type: "subagent.updated", id, status: "running", ...(title ? { title } : {}) })
          }
          return
        case "completed":
        case "idle":
          this.finishSubagent(child, {
            outcome: "succeeded",
            ...(child.lastText ? { summary: child.lastText } : {}),
          })
          return
        case "failed":
        case "error":
          this.finishSubagent(child, {
            outcome: "failed",
            ...(typeof event.error === "string" && event.error ? { error: event.error } : {}),
          })
          return
        case "cancelled":
        case "interrupted":
          this.finishSubagent(child, { outcome: "interrupted" })
          return
      }
    }
  }
}

interface OpenCodeChildUpdate {
  readonly rootSessionId?: string
  readonly childSessionId?: string
  readonly parentSessionId?: string
  readonly title?: string
  readonly type?: "status" | "update"
  readonly status?: string
  readonly error?: string
  readonly update?: SessionNotification["update"]
}

const EDIT_KEYS = ["filePath", "file_path", "path", "target_file"]

/** OpenCode ACP tool calls as Mi's canonical tools, using OpenCode's native `name` when ACP `kind` is broader. */
export function openCodeTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
  const fields = record(state.rawInput)
  const rawName = state.name?.trim()
  const name = rawName?.toLowerCase()
  const location = state.locations?.[0]?.path

  if (name === "subagent" || name === "task" || (typeof fields.agent === "string" && typeof fields.prompt === "string")) {
    return taskTool(state.toolCallId, {
      description: pick(fields, ["description"]) ?? (state.title && state.title !== rawName ? state.title : undefined),
      subagent_type: pick(fields, ["agent", "subagent_type"]),
      prompt: pick(fields, ["prompt"]),
      model: pick(fields, ["model"]),
    })
  }
  if (name === "glob") {
    return toolCall(state.toolCallId, "glob", {
      pattern: pick(fields, ["pattern", "query"]) ?? state.title ?? "",
      path: location ?? pick(fields, ["path", "directory"]),
    })
  }
  if (name === "grep") {
    return toolCall(state.toolCallId, "grep", {
      pattern: pick(fields, ["pattern", "query"]) ?? state.title ?? "",
      path: location ?? pick(fields, ["path", "directory"]),
    })
  }
  if (name === "write") {
    const paths = collectPaths(state, EDIT_KEYS)
    const filePath = paths[0] ?? ""
    return toolCall(
      state.toolCallId,
      "write",
      { path: filePath, ...(typeof fields.content === "string" ? { content: fields.content } : {}) },
      { name: "edit", input: { path: filePath, ...(paths.length > 1 ? { paths: paths.slice(1) } : {}) } },
    )
  }
  if (name === "skill") {
    return toolCall(state.toolCallId, "skill", { name: pick(fields, ["name", "skill"]) ?? state.title ?? "" })
  }
  if (name === "webfetch") {
    return toolCall(state.toolCallId, "webfetch", { url: pick(fields, ["url", "URL"]) ?? state.title ?? "" })
  }
  if (name === "websearch") {
    return toolCall(state.toolCallId, "websearch", { query: pick(fields, ["query", "pattern"]) ?? state.title ?? "" })
  }
  if (name === "shell" || name === "bash") {
    return toolCall(state.toolCallId, "bash", { command: pick(fields, ["command", "cmd"]) ?? "" })
  }

  return kindTool(state) ?? namedTool(state, rawName || state.title || "tool", mcpServers)
}
