// GitHub Copilot CLI through `copilot --acp`, its Agent Client Protocol server: one unmodified copilot process per Mi
// session, with the user's own `copilot login`. Copilot keeps its own instructions, custom agents, skills and MCP
// servers; Mi adds its MCP servers and nothing to the prompt. Its default (`agent`) mode asks before commands and
// edits, so those reach Mi's rules; Mi never picks its `autopilot` mode or an "always allow" option.
//
// Copilot specifics (1.0.1xx, as T3 Code found them): mode IDs are URLs ending in `#agent`, `#plan`, `#autopilot`;
// `session/new` reports a default model it may not run, so Mi always sets the model; sessions reopen with
// `session/load`, which replays history; running turns steer via `_session/steering` when advertised; ACP
// `session/new` accepts HTTP MCP servers while local stdio servers are injected via `--additional-mcp-config`;
// `--sandbox` enables Copilot's MXC OS sandbox when Mi's sandbox is active; and a client that lists events under
// `_meta["github.com/copilot"]` gets them as `github.com/copilot/sessionEvent` notifications. Those tell which
// subagent (task) a streamed chunk or tool call belongs to, which tool an MCP call is, when a background task ends,
// and when a compaction finished or the agent went idle.
import type { ClientApp, SessionNotification } from "@agentclientprotocol/sdk"
import type { DriverHost, DriverSession, StartInput, ToolCall } from "../driver"
import type { McpServer } from "../mcp"
import { detectBlockedMcpMessage } from "../mcp-client"
import type { ResolvedSandbox } from "../permissions"
import { acpMcp, AcpDriver, AcpSession, type AcpRuntime, type ArgsInput, type ElicitationRequest, type ToolUpdate } from "./acp"
import { acpToolResult, kindTool, namedTool, pick, record, taskTool, toolCall, type AcpToolState } from "./acp-tools"

const SIGN_IN = "GitHub Copilot is not signed in. Run `copilot login`, then try again."
const NOT_ENABLED = "GitHub Copilot CLI isn't enabled for this account (a plan or organization policy). See https://github.com/settings/copilot."
const META = "github.com/copilot"
const ASK_USER_IMAGES_META = "github.com/copilot/ask-user-images"
const ASK_USER_TITLE = /^ask(?:ing)?[_ ](?:user|you a question)$/i
const RECOMMENDED_RE = /\(recommended\)/i
const EVENTS = [
  "subagent.started",
  "subagent.completed",
  "subagent.failed",
  "assistant.message_delta",
  "assistant.reasoning_delta",
  "session.compaction_complete",
  "session.warning",
  "assistant.turn_start",
  "assistant.idle",
  "tool.execution_start",
  "elicitation.requested",
]
/** Copilot fails every later prompt with these until its process is replaced. */
const LOST_SESSION = ["session event delivery failed: session not found: ", "session lock unavailable during is_session_generation_current"]
const SEARCH_TOOLS = new Set(["glob", "grep", "rg"])

const RUNTIME: AcpRuntime = { executable: () => Bun.which("copilot") ?? undefined }

/** What Copilot's `tool.execution_start` says about a call that ACP flattens (MCP tools, searches). */
export interface CopilotToolIdentity {
  readonly toolName?: string
  readonly server?: string
  readonly tool?: string
}

/** Formats Mi's local stdio MCP servers for Copilot CLI's `--additional-mcp-config` flag. */
export function copilotLocalMcpConfig(servers?: ReadonlyArray<McpServer>): string | undefined {
  const local = (servers ?? []).filter((server): server is Extract<McpServer, { type: "local" }> => server.type === "local")
  if (local.length === 0) return undefined
  const mcpServers: Record<string, unknown> = {}
  for (const server of local) {
    mcpServers[server.name] = {
      type: "local",
      command: server.command,
      args: server.args,
      ...(Object.keys(server.env).length ? { env: server.env } : {}),
      tools: ["*"],
    }
  }
  return JSON.stringify({ mcpServers })
}

export class CopilotDriver extends AcpDriver {
  readonly id = "copilot"
  readonly name = "Copilot"
  readonly binary = "copilot"
  readonly signIn = SIGN_IN
  protected override readonly projectSkillDirs = [".agents/skills", ".github/skills", ".claude/skills"]
  protected override readonly homeSkillDirs = [".copilot/skills", ".claude/skills"]

  constructor(runtime: AcpRuntime = RUNTIME) {
    super(runtime)
  }

  args(input?: ArgsInput) {
    const out = ["--acp", "--no-auto-update", "--disable-client-telemetry"]
    if (input?.sandbox && input.sandbox.mode !== "off") {
      out.push("--sandbox")
      for (const dir of input.sandbox.writable) out.push("--add-dir", dir)
    }
    const localMcp = copilotLocalMcpConfig(input?.mcpServers)
    if (localMcp) out.push("--additional-mcp-config", localMcp)
    return out
  }

  mapTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
    return copilotTool(state, mcpServers)
  }

  override isSignInError(error: unknown) {
    const value = error as { code?: number; message?: string }
    if (isNotEnabled(error)) return false
    return value?.code === -32000 || /not (?:logged|signed) in|copilot login|authenticat/i.test(value?.message ?? "")
  }

  override problemOf(error: unknown) {
    return isNotEnabled(error) ? NOT_ENABLED : super.problemOf(error)
  }

  override clientCapabilities(input: { session: boolean }) {
    return input.session
      ? { elicitation: { form: {} }, _meta: { [META]: { interactive: true, events: EVENTS } } }
      : { _meta: { [META]: { interactive: true } } }
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new CopilotSession(input, host, this)
  }
}

class CopilotSession extends AcpSession<CopilotDriver> {
  protected override readonly reopen = "load"
  protected override readonly buildMode = "agent"
  protected override readonly alwaysSetModel = true
  /** The last streamed delta event, matched to the ACP chunk that follows it. */
  private delta: { kind: "agent_message_chunk" | "agent_thought_chunk"; text: string; task?: string } | undefined
  /** Copilot's subagent IDs → the task tool call that started them (Mi's subagent ID). */
  private readonly taskByAgent = new Map<string, string>()
  private readonly identities = new Map<string, CopilotToolIdentity>()
  /** Recent `elicitation.requested` session events, used to separate Copilot `ask_user` from external MCP servers. */
  private readonly pendingElicitations: Array<PendingCopilotElicitation> = []
  /** Tracks whether this session already emitted `mcp.blocked`, plus a small prefix buffer for chunked warnings. */
  private warnedBlockedMcp = false
  private warningPrefix = ""

  /** Remote HTTP MCP servers go through ACP; local stdio servers are injected via `--additional-mcp-config`. */
  protected override sessionMcp() {
    return acpMcp((this.input.mcpServers ?? []).filter((server) => server.type === "remote"))
  }

  protected override sandboxChanged(prev: ResolvedSandbox | undefined, next: ResolvedSandbox | undefined): boolean {
    const prevActive = Boolean(prev && prev.mode !== "off")
    const nextActive = Boolean(next && next.mode !== "off")
    if (prevActive !== nextActive) return true
    if (!nextActive) return false
    const a = prev?.writable ?? []
    const b = next?.writable ?? []
    return a.length !== b.length || a.some((value, index) => value !== b[index])
  }

  protected override mapTool(state: AcpToolState) {
    return copilotTool(state, this.mcpServerNames, this.identities.get(state.toolCallId))
  }

  protected override settlesQuietly(state: AcpToolState) {
    return isAskUserCall(state, this.identities.get(state.toolCallId))
  }

  protected override async specialElicitation(request: ElicitationRequest, signal: AbortSignal) {
    if (request.mode === "url") return undefined
    const matched = this.takePendingElicitation(request)
    const toolCallId = request.toolCallId ?? matched?.toolCallId ?? this.openAskUserToolId()
    if (!this.isAskUserElicitation(request, matched, toolCallId)) return undefined
    return this.askUser(toolCallId, request.message, request.requestedSchema, signal)
  }

  protected override extend(app: ClientApp, current: () => boolean) {
    return app.onNotification("*", ({ method, params }) => {
      if (current() && method.replace(/^_/, "") === `${META}/sessionEvent`) this.event(params as CopilotEvent)
    })
  }

  protected override normalize(notification: SessionNotification): SessionNotification {
    if (notification.sessionId !== this.nativeId) return notification
    const update = notification.update
    let task: string | undefined
    if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        this.inspectBlockedMcpText(update.content.text)
      }
      const delta = this.delta
      this.delta = undefined
      if (delta?.kind === update.sessionUpdate && update.content.type === "text" && update.content.text === delta.text) task = delta.task
    } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const agentId = record(record(update._meta)[META]).agentId
      task = typeof agentId === "string" ? this.taskByAgent.get(agentId) : undefined
    }
    return task && this.subagents.has(task) ? { ...notification, sessionId: task } : notification
  }

  /** Copilot's intent line is its status text, not a tool. */
  protected override routeTool(update: ToolUpdate) {
    const intent = this.identities.get(update.toolCallId)?.toolName === "report_intent" || /^report[_ ]intent$/i.test(update.title ?? "")
    if (intent && (update.status === "completed" || update.status === "failed")) this.identities.delete(update.toolCallId)
    return intent
  }

  protected override toolChanged(state: AcpToolState, mapped: ToolCall, finished: boolean) {
    if (finished) this.identities.delete(state.toolCallId)
    if (mapped.name !== "task") return
    const input = record(state.rawInput)
    const background = input.mode === "background"
    let child = this.subagents.get(state.toolCallId)
    if (!child) {
      const prompt = pick(input, ["prompt"])
      child = this.addSubagent({ id: state.toolCallId, acp: false, canCancel: false, running: true, ...(prompt ? { prompt } : {}) })
      const title = pick(input, ["description"])
      const model = pick(input, ["model"])
      this.host.emit({
        type: "subagent.started",
        id: child.id,
        toolCallId: state.toolCallId,
        agent: pick(input, ["agent_type"]) ?? "Copilot",
        ...(title ? { title } : {}),
        ...(prompt ? { prompt } : {}),
        ...(model ? { model } : {}),
      })
    }
    // A background task's call settles when it launches; it ends with `subagent.completed`.
    if (!finished || (background && state.status !== "failed")) return
    const result = acpToolResult(state)
    this.finishSubagent(child, { outcome: result.error ? "failed" : "succeeded", ...(result.output ? { summary: result.output } : {}), ...(result.error ? { error: result.error } : {}) })
  }

  /** Cancelling a Copilot prompt also stops the background tasks it started. */
  override async interrupt() {
    if (this.running) for (const child of this.subagents.values()) if (!child.acp && child.running) this.finishSubagent(child, { outcome: "interrupted" })
    await super.interrupt()
  }

  protected override promptFailed(error: unknown) {
    const text = [(error as { message?: unknown })?.message, record((error as { data?: unknown })?.data).details].filter((value): value is string => typeof value === "string")
    // After the turn ends, a fresh copilot; the next prompt loads the session again.
    if (text.some((value) => LOST_SESSION.some((marker) => value.includes(marker)))) this.restartAfterError = true
    return super.promptFailed(error)
  }

  protected override reset() {
    this.delta = undefined
    this.taskByAgent.clear()
    this.identities.clear()
    this.pendingElicitations.length = 0
    this.warnedBlockedMcp = false
    this.warningPrefix = ""
  }

  private inspectBlockedMcpText(chunk: string) {
    if (this.warnedBlockedMcp || !chunk) return
    if (this.warningPrefix.length < 512) {
      this.warningPrefix = `${this.warningPrefix}${chunk}`.slice(0, 512)
    }
    const detected = detectBlockedMcpMessage(this.warningPrefix) ?? detectBlockedMcpMessage(chunk)
    if (!detected) return
    this.warnedBlockedMcp = true
    this.host.emit({ type: "mcp.blocked", servers: detected.servers, reason: detected.reason })
  }

  private takePendingElicitation(request: ElicitationRequest): PendingCopilotElicitation | undefined {
    const byId = request.toolCallId ? this.pendingElicitations.findIndex((item) => item.toolCallId === request.toolCallId) : -1
    if (byId !== -1) return this.pendingElicitations.splice(byId, 1)[0]
    const byMessage = this.pendingElicitations.findIndex((item) => item.message === request.message)
    if (byMessage !== -1) return this.pendingElicitations.splice(byMessage, 1)[0]
    return undefined
  }

  private openAskUserToolId(): string | undefined {
    for (const [id, state] of this.tools) {
      if (isAskUserCall(state, this.identities.get(id))) return id
    }
    return undefined
  }

  private isAskUserElicitation(
    request: ElicitationRequest,
    matched: PendingCopilotElicitation | undefined,
    toolCallId: string | undefined,
  ): boolean {
    if (matched?.source && matched.source.toLowerCase() !== "copilot") return false
    if (request.toolCallId) {
      const identity = this.identities.get(request.toolCallId)
      if (identity?.server) return false
      if (identity?.toolName) return identity.toolName === "ask_user"
      const tool = this.tools.get(request.toolCallId)
      if (tool && isAskUserCall(tool, identity)) return true
    }
    if (matched) return true
    if (ASK_USER_IMAGES_META in record(request._meta)) return true
    if (toolCallId) return true
    for (const id of this.tools.keys()) {
      if (this.identities.get(id)?.server) return false
    }
    return true
  }

  /**
   * Copilot's structured `ask_user` elicitation: allows freeform answers on choice/boolean/numeric fields and
   * surfaces `default` recommendations as the first "(Recommended)" option, matching Mi's other harnesses.
   */
  private async askUser(toolCallId: string | undefined, message: string, schema: unknown, signal: AbortSignal) {
    const items = askUserFields(message, schema)
    if (items.length === 0) return { action: "decline" } as never
    const answers = await this.host.question({ title: `${this.name} asks`, fields: items.map((item) => item.field) as never }, signal)
    if (!answers) return { action: "decline" } as never
    const content: Record<string, string | number | boolean | string[]> = {}
    const display: string[][] = []
    for (const item of items) {
      const raw = answers[item.key]
      if (item.kind === "multiselect") {
        const selected = [raw].flat().filter((value): value is string => typeof value === "string" && value !== "")
        if (selected.length) content[item.key] = selected
        display.push(selected.map((value) => item.labelByValue?.get(value) ?? value))
      } else if (item.kind === "boolean") {
        const value = typeof raw === "string" ? raw : typeof raw === "boolean" ? String(raw) : ""
        if (value === "true") {
          content[item.key] = true
          display.push(["Yes"])
        } else if (value === "false") {
          content[item.key] = false
          display.push(["No"])
        } else if (value) {
          content[item.key] = value
          display.push([value])
        } else {
          display.push([])
        }
      } else if (item.kind === "number" || item.kind === "integer") {
        const value = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : ""
        if (value) {
          const parsed = Number(value)
          content[item.key] = Number.isFinite(parsed) ? (item.kind === "integer" && Number.isInteger(parsed) ? parsed : item.kind === "number" ? parsed : value) : value
          display.push([value])
        } else {
          display.push([])
        }
      } else {
        const value = typeof raw === "string" ? raw : ""
        if (value) content[item.key] = value
        display.push(value ? [item.labelByValue?.get(value) ?? value] : [])
      }
    }
    if (toolCallId) this.answers.set(toolCallId, display)
    return { action: "accept", content } as never
  }

  private event(event: CopilotEvent) {
    if (event.sessionId !== this.nativeId) return
    const data = record(event.data)
    switch (event.type) {
      case "assistant.message_delta":
      case "assistant.reasoning_delta": {
        if (typeof data.deltaContent !== "string") return
        // Copilot 1.0.114+ names a subagent's deltas by agentId only.
        const task = typeof data.parentToolCallId === "string" ? data.parentToolCallId : event.agentId ? this.taskByAgent.get(event.agentId) : undefined
        this.delta = { kind: event.type === "assistant.message_delta" ? "agent_message_chunk" : "agent_thought_chunk", text: data.deltaContent, ...(task ? { task } : {}) }
        return
      }
      case "subagent.started":
        if (event.agentId && typeof data.toolCallId === "string") this.taskByAgent.set(event.agentId, data.toolCallId)
        return
      case "subagent.completed":
      case "subagent.failed": {
        if (event.agentId) this.taskByAgent.delete(event.agentId)
        const child = typeof data.toolCallId === "string" ? this.subagents.get(data.toolCallId) : undefined
        if (!child) return
        const error = typeof data.error === "string" ? data.error : undefined
        this.finishSubagent(child, {
          outcome: event.type === "subagent.failed" ? "failed" : "succeeded",
          ...(child.lastText ? { summary: child.lastText } : {}),
          ...(error ? { error } : {}),
        })
        return
      }
      case "tool.execution_start": {
        if (typeof data.toolCallId !== "string") return
        const server = typeof data.mcpServerName === "string" ? data.mcpServerName.trim() : ""
        const tool = typeof data.mcpToolName === "string" ? data.mcpToolName.trim() : ""
        const toolName = typeof data.toolName === "string" ? data.toolName : undefined
        this.identities.set(data.toolCallId, { ...(toolName ? { toolName } : {}), ...(server && tool ? { server, tool } : {}) })
        return
      }
      case "elicitation.requested": {
        const source = typeof data.elicitationSource === "string" && data.elicitationSource.trim() ? data.elicitationSource.trim() : undefined
        const toolCallId = typeof data.toolCallId === "string" && data.toolCallId ? data.toolCallId : undefined
        const message = typeof data.message === "string" ? data.message : undefined
        const askUserMeta = ASK_USER_IMAGES_META in record(data._meta)
        this.pendingElicitations.push({ ...(toolCallId ? { toolCallId } : {}), ...(source ? { source } : {}), ...(message ? { message } : {}), askUserMeta })
        if (this.pendingElicitations.length > 32) this.pendingElicitations.shift()
        return
      }
      case "session.warning": {
        const message =
          typeof data.message === "string"
            ? data.message
            : typeof data.warning === "string"
              ? data.warning
              : typeof data.text === "string"
                ? data.text
                : ""
        if (message) this.inspectBlockedMcpText(message)
        return
      }
      case "session.compaction_complete": {
        // A subagent's own compaction carries its agentId; older builds omit `outcome` on success.
        if (event.agentId || data.success !== true || (data.outcome !== undefined && data.outcome !== "applied")) return
        this.host.emit({ type: "compaction", status: "started", auto: true })
        this.host.emit({ type: "compaction", status: "completed" })
        return
      }
      case "assistant.idle":
        // A finished background task can wake the agent with no prompt open; that turn ends when it goes idle.
        if (!event.agentId && data.aborted !== true && this.running && this.open === 0) this.finishTurn("end_turn")
        return
    }
  }
}

interface PendingCopilotElicitation {
  readonly toolCallId?: string
  readonly source?: string
  readonly message?: string
  readonly askUserMeta: boolean
}

interface CopilotEvent {
  readonly sessionId: string
  readonly type: string
  readonly agentId?: string
  readonly data?: Record<string, unknown>
}

interface CopilotQuestionField {
  readonly key: string
  readonly kind: "single" | "multiselect" | "boolean" | "number" | "integer" | "text"
  readonly labelByValue?: ReadonlyMap<string, string>
  readonly field: Record<string, unknown>
}

function isNotEnabled(error: unknown) {
  const data = record((error as { data?: unknown })?.data)
  return data.category === "permission_denied" || data.status === 403 || /not authorized to use this Copilot feature/i.test((error as { message?: string })?.message ?? "")
}

function isAskUserCall(state: AcpToolState, identity?: CopilotToolIdentity): boolean {
  if (identity?.server) return false
  if (identity?.toolName) return identity.toolName === "ask_user"
  if (ASK_USER_TITLE.test(state.title?.trim() ?? "")) return true
  const input = record(state.rawInput)
  return typeof input.message === "string" && isRecord(input.requestedSchema)
}

function askUserFields(message: string, schema: unknown): CopilotQuestionField[] {
  const schemaObj = isRecord(schema) ? schema : {}
  const required = new Set(Array.isArray(schemaObj.required) ? schemaObj.required.filter((item): item is string => typeof item === "string") : [])
  const properties = isRecord(schemaObj.properties) ? schemaObj.properties : {}
  const items: CopilotQuestionField[] = []
  for (const [key, rawProperty] of Object.entries(properties)) {
    if (!isRecord(rawProperty)) continue
    const title = typeof rawProperty.title === "string" && rawProperty.title.trim() ? rawProperty.title.trim() : key
    const description = typeof rawProperty.description === "string" && rawProperty.description.trim() ? rawProperty.description.trim() : undefined
    const base = { key, title, ...(description ? { description } : {}), required: required.has(key) }
    const rawOptions = questionChoices(rawProperty)
    const type = typeof rawProperty.type === "string" ? rawProperty.type : rawOptions ? "string" : undefined
    if (type === "string") {
      if (rawOptions) {
        const defaultValue = typeof rawProperty.default === "string" ? rawProperty.default : undefined
        const { options, matchedDefault } = applyRecommended(rawOptions, defaultValue !== undefined ? [defaultValue] : [], true)
        items.push({
          key,
          kind: "single",
          labelByValue: new Map(rawOptions.map((option) => [option.value, option.label])),
          field: {
            ...base,
            type: "string",
            options,
            custom: true,
            ...(!matchedDefault && defaultValue !== undefined ? { default: defaultValue } : {}),
          },
        })
      } else {
        items.push({
          key,
          kind: "text",
          field: {
            ...base,
            type: "string",
            ...(typeof rawProperty.default === "string" ? { default: rawProperty.default } : {}),
          },
        })
      }
    } else if (type === "boolean") {
      const defaultValue = typeof rawProperty.default === "boolean" ? rawProperty.default : undefined
      const rawBooleanOptions = [
        { value: "true", label: "Yes" },
        { value: "false", label: "No" },
      ]
      const { options } = applyRecommended(rawBooleanOptions, defaultValue === undefined ? [] : [String(defaultValue)], true)
      items.push({
        key,
        kind: "boolean",
        labelByValue: new Map([
          ["true", "Yes"],
          ["false", "No"],
        ]),
        field: {
          ...base,
          type: "string",
          options,
          custom: true,
        },
      })
    } else if (type === "array") {
      const arrayOptions = isRecord(rawProperty.items) ? questionChoices(rawProperty.items) : undefined
      if (!arrayOptions) continue
      const defaults = Array.isArray(rawProperty.default) ? rawProperty.default.filter((item): item is string => typeof item === "string") : undefined
      const { options } = applyRecommended(arrayOptions, defaults ?? [], true)
      items.push({
        key,
        kind: "multiselect",
        labelByValue: new Map(arrayOptions.map((option) => [option.value, option.label])),
        field: {
          ...base,
          type: "multiselect",
          options,
          custom: true,
          ...(typeof rawProperty.minItems === "number" ? { minItems: rawProperty.minItems } : {}),
          ...(typeof rawProperty.maxItems === "number" ? { maxItems: rawProperty.maxItems } : {}),
          ...(defaults?.length ? { default: defaults } : {}),
        },
      })
    } else if (type === "number" || type === "integer") {
      items.push({
        key,
        kind: type,
        field: {
          ...base,
          type: "string",
          ...(typeof rawProperty.default === "number" ? { default: String(rawProperty.default) } : {}),
        },
      })
    }
  }
  const trimmedMessage = message.trim()
  if (items[0] && trimmedMessage) {
    const existing = typeof items[0].field.description === "string" ? items[0].field.description : undefined
    const combined = !existing ? trimmedMessage : existing === trimmedMessage ? existing : `${trimmedMessage}\n\n${existing}`
    items[0] = { ...items[0], field: { ...items[0].field, description: combined } }
  }
  return items
}

function applyRecommended(
  rawOptions: ReadonlyArray<{ value: string; label: string }>,
  defaults: ReadonlyArray<string>,
  moveFirst: boolean,
): { options: Array<{ value: string; label: string }>; matchedDefault: boolean } {
  if (defaults.length === 0) return { options: [...rawOptions], matchedDefault: false }
  const defaultSet = new Set(defaults)
  const hasRecommended = rawOptions.some((option) => RECOMMENDED_RE.test(option.label))
  let matchedDefault = false
  const annotated = rawOptions.map((option) => {
    if (!defaultSet.has(option.value)) return option
    matchedDefault = true
    return hasRecommended ? option : { ...option, label: `${option.label} (Recommended)` }
  })
  if (!moveFirst || !matchedDefault) return { options: annotated, matchedDefault }
  return {
    options: [...annotated.filter((option) => defaultSet.has(option.value)), ...annotated.filter((option) => !defaultSet.has(option.value))],
    matchedDefault,
  }
}

function questionChoices(property: Record<string, unknown>): Array<{ value: string; label: string }> | undefined {
  if (Array.isArray(property.enum)) {
    if (property.enum.length === 0) return undefined
    const names = Array.isArray(property.enumNames) ? property.enumNames : undefined
    return property.enum.map((value, index) => ({
      value: String(value),
      label: typeof names?.[index] === "string" ? names[index]! : String(value),
    }))
  }
  const list = Array.isArray(property.oneOf) ? property.oneOf : Array.isArray(property.anyOf) ? property.anyOf : undefined
  if (list && list.length > 0 && list.every((item) => isRecord(item) && "const" in item)) {
    return list.map((item) => {
      const entry = item as { const: unknown; title?: unknown }
      return { value: String(entry.const), label: typeof entry.title === "string" ? entry.title : String(entry.const) }
    })
  }
  return undefined
}

function copilotQuestions(fields: Record<string, unknown>): Array<{ question: string }> {
  const message = typeof fields.message === "string" && fields.message.trim() ? fields.message.trim() : undefined
  const properties = isRecord(fields.requestedSchema) && isRecord(fields.requestedSchema.properties) ? fields.requestedSchema.properties : undefined
  if (properties) {
    const entries = Object.entries(properties).filter(([, prop]) => isRecord(prop)) as Array<[string, Record<string, unknown>]>
    if (entries.length > 0) {
      return entries.map(([key, prop]) => {
        const text =
          (typeof prop.description === "string" && prop.description.trim()) ||
          (typeof prop.title === "string" && prop.title.trim()) ||
          key
        return { question: entries.length === 1 && message ? message : text }
      })
    }
  }
  if (typeof fields.question === "string" && fields.question.trim()) return [{ question: fields.question.trim() }]
  return message ? [{ question: message }] : []
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** Copilot's tool calls as Mi's: its task tool as a subagent, MCP calls by server and tool, the rest by ACP kind. */
export function copilotTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>, identity?: CopilotToolIdentity): ToolCall {
  const fields = record(state.rawInput)
  if (identity?.server && identity.tool) {
    return toolCall(state.toolCallId, `${identity.server}_${identity.tool}`, fields, { name: `mcp__${identity.server}__${identity.tool}`, input: fields })
  }
  if (isAskUserCall(state, identity)) {
    return toolCall(state.toolCallId, "question", { questions: copilotQuestions(fields) }, { name: "ask_user", input: fields })
  }
  if (typeof fields.agent_type === "string" && typeof fields.prompt === "string") {
    return taskTool(state.toolCallId, {
      description: pick(fields, ["description"]),
      subagent_type: fields.agent_type,
      prompt: fields.prompt,
      model: pick(fields, ["model"]),
    })
  }
  // Copilot reports glob and grep as kind "read".
  if (identity?.toolName && SEARCH_TOOLS.has(identity.toolName)) {
    return toolCall(state.toolCallId, identity.toolName === "glob" ? "glob" : "grep", { pattern: pick(fields, ["pattern", "query"]) ?? state.title ?? "", path: pick(fields, ["path"]) })
  }
  return kindTool(state) ?? namedTool(state, identity?.toolName ?? state.title ?? "tool", mcpServers)
}
