// Antigravity through `agy acp`, its Agent Client Protocol server: one unmodified agy process per Mi session, signed
// in with the user's own agy login (Mi never handles the credentials). Antigravity's terms (December 2026) allow
// third-party ACP UIs and calling the unmodified harness as a subagent, so it is also a target of Mi's delegation
// tools; Mi never uses it as a raw model backend. agy asks before acting in its default mode, so each action reaches
// Mi's rules.
//
// agy specifics (1.5.x): a prompt sent while a turn runs steers it; sessions reopen with `session/resume`, which
// doesn't replay history; each model reply ends with `usage_update`; a finished background command can wake the
// agent with no prompt open; a command that exits non-zero is still reported as completed; its checklist arrives as
// `update_steps` tool calls; `ask_question` arrives via `elicitation/create` when elicitation is advertised, and
// other interaction prompts arrive as permission requests whose call ID starts with `interaction_`. Its native
// subagents run in the background: their tool calls come on the parent stream with prefixed IDs, and their replies
// and results only in agy's brain transcripts, which Mi tails.
import os from "node:os"
import type { RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from "@agentclientprotocol/sdk"
import type { DriverEvent, DriverHost, DriverSession, StartInput, ToolCall } from "../driver"
import { AcpDriver, AcpSession, PROBE_TIMEOUT_MS, withTimeout, type AcpRuntime, type AcpSubagent, type AgentConnection, type ElicitationRequest, type ToolUpdate } from "./acp"
import {
  defaultBrainDir,
  isSubagentsRestartNotice,
  JsonlTail,
  parseCreatedSubagent,
  parseSubagentError,
  parseSystemMessage,
  promptsMatch,
  readInitialPrompt,
  transcriptPath,
} from "./antigravity-brain"
import {
  agyTool,
  isManageSubagentsCall,
  isQuestionCall,
  isSendMessageCall,
  isStepsCall,
  isSubagentCall,
  parseSubagentToolId,
  stepsOf,
  type AcpToolState,
} from "./antigravity-tools"

const BRAIN_POLL_MS = 400
const SIGN_IN = "Antigravity is not signed in. Run `agy` and sign in with Google, then try again."

/** How Mi starts agy; tests connect a scripted agent instead. */
export interface AntigravityRuntime extends AcpRuntime {
  /** Where agy writes session transcripts; defaults to `~/.gemini/antigravity-cli/brain` when using real `agy`. */
  readonly brainDir?: () => string | undefined
  /** How often to poll brain transcripts while subagents run. */
  readonly brainPollMs?: number
}

const RUNTIME: AntigravityRuntime = { executable: () => Bun.which("agy") ?? undefined }

export class AntigravityDriver extends AcpDriver<AntigravityRuntime> {
  readonly id = "antigravity"
  readonly name = "Antigravity"
  readonly binary = "agy"
  readonly signIn = SIGN_IN
  protected override readonly listsWithoutCapability = true
  protected override readonly projectSkillDirs = [".agents/skills", ".agent/skills", ".gemini/skills"]
  protected override readonly homeSkillDirs = [
    ".gemini/config/skills",
    ".gemini/skills",
    ".gemini/antigravity/skills",
    ".gemini/antigravity-cli/skills",
    ".gemini/antigravity-cli/builtin/skills",
  ]
  /** Set once agy proved it has a sign-in, so sessions skip the check. */
  private signedIn = false

  constructor(runtime: AntigravityRuntime = RUNTIME) {
    super(runtime)
  }

  args() {
    return ["acp", "--disable-telemetry"]
  }

  protected override env() {
    return { AGY_CLI_DISABLE_AUTO_UPDATE: "true" }
  }

  mapTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
    return agyTool(state, mcpServers)
  }

  override isChecklist(state: AcpToolState) {
    return isStepsCall(state)
  }

  override async authenticate(agent: AgentConnection) {
    await agent.request("authenticate", { methodId: "oauth-personal" })
  }

  /** agy's answer to a call that needs a sign-in it doesn't have. */
  override isSignInError(error: unknown) {
    const value = error as { code?: number; message?: string }
    return value?.code === -32000 || /authenticat|sign.?in|no browser is available/i.test(value?.message ?? "")
  }

  protected override signedInNow() {
    this.signedIn = true
  }

  protected override signedOut() {
    this.signedIn = false
  }

  override clientCapabilities(input: { session: boolean }) {
    return { subagents: {}, ...(input.session ? { elicitation: { form: {}, url: {} } } : {}) }
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new AntigravitySession(input, host, this)
  }

  async fork(input: { directory: string; id: string }) {
    await this.ensureReady()
    return this.withAgent(input.directory, true, async (agent) => {
      await withTimeout(this.authenticate(agent), PROBE_TIMEOUT_MS, "agy authenticate timed out")
      const forked = await withTimeout(
        agent.request<{ sessionId: string }>("session/fork", { sessionId: input.id, cwd: input.directory, mcpServers: [] }),
        PROBE_TIMEOUT_MS,
        "agy session/fork timed out",
      )
      return forked.sessionId
    })
  }

  protected override async canList() {
    if (this.signedIn) return true
    return (await this.checkSignIn().catch(() => ({ signedIn: false }))).signedIn
  }

  /** Fails with how to sign in when agy has no sign-in; checks only until one is found. */
  override async ensureReady() {
    if (this.signedIn) return
    if (!(await this.checkSignIn()).signedIn) throw new Error(SIGN_IN)
  }

  /**
   * Asks agy to authenticate without a display, so it can't open a browser: with a stored sign-in it succeeds,
   * without one it says no browser is available.
   */
  private async checkSignIn(): Promise<{ signedIn: boolean; version?: string }> {
    return this.withAgent(os.homedir(), false, async (agent, init) => {
      const version = init.agentInfo?.version
      try {
        await withTimeout(this.authenticate(agent), 15_000, "agy did not answer the sign-in check")
        this.signedIn = true
        return { signedIn: true, ...(version ? { version } : {}) }
      } catch (error) {
        if (!this.isSignInError(error)) throw error
        this.signedIn = false
        return { signedIn: false, ...(version ? { version } : {}) }
      }
    })
  }

}

// ── Session ──────────────────────────────────────────────────────────────────────────────────

class AntigravitySession extends AcpSession<AntigravityDriver> {
  protected override readonly reopen = "resume"
  protected override readonly steers = true
  protected override readonly restartAfterInterrupt = true
  protected override readonly repliesEndWithUsage = true
  /** Non-ACP subagents indexed by their agy conversation ID (lowercased UUID). */
  private readonly byConvId = new Map<string, AcpSubagent>()
  /** Subagents seen in parent's brain transcript before their `invoke_subagent` call arrived over ACP. */
  private readonly pendingCreated = new Map<string, string | undefined>()
  /** Incremental reader for the parent session's brain transcript (`transcript.jsonl`). */
  private parentTail: JsonlTail | undefined
  /** Polls brain transcripts while any non-ACP subagent is running. */
  private brainTimer: ReturnType<typeof setInterval> | undefined

  protected override checklistOf(state: AcpToolState) {
    return stepsOf(state)
  }

  protected override settlesQuietly(state: AcpToolState) {
    return isQuestionCall(state)
  }

  protected override routeTool(update: ToolUpdate) {
    const prefixed = parseSubagentToolId(update.toolCallId)
    if (!prefixed) return false
    this.routePrefixedTool(prefixed.convId, prefixed.callId, update)
    return true
  }

  protected override toolChanged(state: AcpToolState, mapped: ToolCall, finished: boolean) {
    if (!this.acpSubagents && isSubagentCall(state)) this.syncFallbackSubagent(state, mapped, finished)
  }

  protected override toolFinished(state: AcpToolState) {
    if (this.acpSubagents) return
    if (isSendMessageCall(state)) this.handleSendMessage(state)
    else if (isManageSubagentsCall(state)) this.handleManageSubagents(state)
  }

  protected override knownTool(params: RequestPermissionRequest) {
    const prefixed = parseSubagentToolId(params.toolCall.toolCallId)
    return prefixed ? this.byConvId.get(prefixed.convId)?.tools.get(prefixed.callId) : super.knownTool(params)
  }

  /** agy asks its questions through the permission method; the choices are answers, not approvals. */
  protected override async specialPermission(params: RequestPermissionRequest, signal: AbortSignal) {
    return params.toolCall.toolCallId.startsWith("interaction_") ? this.question(params, signal) : undefined
  }

  protected override async specialElicitation(request: ElicitationRequest, signal: AbortSignal) {
    const tool = request.toolCallId ? this.tools.get(request.toolCallId) : undefined
    return request.mode !== "url" && tool && isQuestionCall(tool) ? this.askQuestion(request.toolCallId!, request.requestedSchema, signal) : undefined
  }

  protected override opened(resumed: boolean) {
    this.initParentTail(resumed)
  }

  protected override reset() {
    this.parentTail = undefined
    this.stopBrainPolling()
    this.byConvId.clear()
    this.pendingCreated.clear()
  }

  protected override subagentRunning(child: AcpSubagent) {
    if (!child.acp) this.ensureBrainPolling()
  }

  protected override subagentFinished() {
    this.updateBrainPolling()
  }

  protected override acpSubagentsSeen() {
    this.stopBrainPolling()
  }

  private syncFallbackSubagent(state: AcpToolState, mapped: ToolCall, finished: boolean) {
    const id = state.toolCallId
    let child = this.subagents.get(id)
    const description = typeof mapped.input.description === "string" ? mapped.input.description : undefined
    const agent = typeof mapped.input.subagent_type === "string" ? mapped.input.subagent_type : "Antigravity"
    const prompt = typeof mapped.input.prompt === "string" ? mapped.input.prompt : undefined
    const model = typeof mapped.input.model === "string" ? mapped.input.model : undefined
    if (!child) {
      child = this.addSubagent({ id, acp: false, canCancel: false, running: true, ...(prompt ? { prompt } : {}) })
      this.host.emit({
        type: "subagent.started",
        id,
        toolCallId: id,
        ...(description ? { title: description } : {}),
        agent,
        ...(prompt ? { prompt } : {}),
        ...(model ? { model } : {}),
      })
      this.ensureBrainPolling()
    } else {
      if (prompt && !child.prompt) child.prompt = prompt
      if (!finished && description) this.host.emit({ type: "subagent.updated", id, title: description, agent })
    }
    if (finished) {
      const result = this.toolResult(state)
      // `invoke_subagent` returns immediately while the subagent runs in the background; only finish here if spawning failed.
      if (result.error) {
        this.finishSubagent(child, {
          outcome: "failed",
          ...(result.output ? { summary: result.output } : {}),
          error: result.error,
        })
        return
      }
      const created = parseCreatedSubagent(result.output)
      if (created) this.linkConvId(created.convId, created.logPath, child)
      this.matchPendingCreated(child)
      this.syncBrain()
      this.ensureBrainPolling()
    }
  }

  private brainDir(): string | undefined {
    if (this.driver.runtime.brainDir) return this.driver.runtime.brainDir()
    return this.driver.runtime.connect ? undefined : defaultBrainDir()
  }

  private initParentTail(resumed: boolean) {
    const dir = this.brainDir()
    if (!dir || !this.nativeId) {
      this.parentTail = undefined
      return
    }
    const file = transcriptPath(dir, this.nativeId)
    this.parentTail = new JsonlTail(file, resumed ? JsonlTail.sizeOf(file) : 0)
  }

  /** Routes a `<subagentConvId>:<toolCallId>` update from the parent ACP stream to its child session. */
  private routePrefixedTool(
    convId: string,
    callId: string,
    update: Extract<SessionNotification["update"], { sessionUpdate: "tool_call" | "tool_call_update" }>,
  ) {
    let child = this.byConvId.get(convId)
    if (!child) {
      this.syncBrain()
      child = this.byConvId.get(convId)
    }
    if (!child) child = this.linkConvId(convId)
    if (!child) {
      const logPath = this.pendingCreated.get(convId)
      this.pendingCreated.delete(convId)
      child = this.adoptSubagent(convId, logPath)
    }
    this.updateSubagent(child, { sessionId: child.id, update: { ...update, toolCallId: callId } })
  }

  /** Links a fallback child to a `convId` that appeared in the parent brain transcript before ACP delivered `invoke_subagent`. */
  private matchPendingCreated(child: AcpSubagent) {
    if (child.convId || this.pendingCreated.size === 0) return
    const dir = this.brainDir()
    let matched: [string, string | undefined] | undefined
    if (this.pendingCreated.size === 1) {
      matched = this.pendingCreated.entries().next().value
    } else {
      for (const entry of this.pendingCreated.entries()) {
        const file = entry[1] ?? (dir ? transcriptPath(dir, entry[0]) : undefined)
        const initial = file ? readInitialPrompt(file) : undefined
        if (initial?.prompt && promptsMatch(child.prompt, initial.prompt)) {
          matched = entry
          break
        }
      }
      matched ??= this.pendingCreated.entries().next().value
    }
    if (!matched) return
    this.pendingCreated.delete(matched[0])
    this.linkConvId(matched[0], matched[1], child)
  }

  /** Associates a brain conversation ID with an unlinked fallback subagent and attaches its transcript tail. */
  private linkConvId(convId: string, logPath?: string, preferred?: AcpSubagent): AcpSubagent | undefined {
    const key = convId.toLowerCase()
    const existing = this.byConvId.get(key)
    if (existing) {
      if (logPath && !existing.logPath) this.attachTail(existing, logPath)
      return existing
    }
    const dir = this.brainDir()
    const file = logPath ?? (dir ? transcriptPath(dir, key) : undefined)
    let target = preferred && !preferred.convId ? preferred : undefined
    if (!target) {
      const unlinked = [...this.subagents.values()].filter((child) => !child.acp && !child.convId)
      if (unlinked.length === 1) {
        target = unlinked[0]
      } else if (unlinked.length > 1) {
        const initial = file ? readInitialPrompt(file) : undefined
        if (initial?.prompt) target = unlinked.find((child) => promptsMatch(child.prompt, initial.prompt))
        target ??= unlinked[0]
      }
    }
    if (!target) return undefined
    target.convId = key
    this.byConvId.set(key, target)
    if (file) this.attachTail(target, file)
    return target
  }

  /** Creates a child session for a subagent discovered via a prefixed tool call or parent transcript without a matching invoke_subagent. */
  private adoptSubagent(convId: string, logPath?: string): AcpSubagent {
    const key = convId.toLowerCase()
    const existing = this.byConvId.get(key)
    if (existing) return existing
    const dir = this.brainDir()
    const file = logPath ?? (dir ? transcriptPath(dir, key) : undefined)
    const initial = file ? readInitialPrompt(file) : undefined
    const parent = initial?.sender ? this.byConvId.get(initial.sender) : undefined
    const child = this.addSubagent({
      id: key,
      convId: key,
      ...(parent ? { parentId: parent.id } : {}),
      acp: false,
      canCancel: false,
      running: true,
      ...(initial?.prompt ? { prompt: initial.prompt } : {}),
    })
    this.byConvId.set(key, child)
    if (file) this.attachTail(child, file)
    this.host.emit({
      type: "subagent.started",
      id: key,
      ...(parent ? { parentId: parent.id } : {}),
      agent: "Antigravity",
      ...(initial?.prompt ? { prompt: initial.prompt } : {}),
    })
    this.ensureBrainPolling()
    return child
  }

  private attachTail(child: AcpSubagent, filePath: string) {
    child.logPath = filePath
    child.tail ??= new JsonlTail(filePath, 0)
  }

  private handleSendMessage(state: AcpToolState) {
    const fields = state.rawInput && typeof state.rawInput === "object" ? (state.rawInput as Record<string, unknown>) : {}
    const rawRecipient = typeof fields.Recipient === "string" ? fields.Recipient : typeof fields.recipient === "string" ? fields.recipient : undefined
    if (!rawRecipient) return
    // Drain any prior reply from this subagent before marking it running for the follow-up.
    this.syncBrain()
    const target = this.byConvId.get(rawRecipient.trim().toLowerCase())
    if (!target || target.acp) return
    if (!target.running) {
      target.running = true
      this.host.emit({ type: "subagent.updated", id: target.id, status: "running" })
      this.ensureBrainPolling()
    }
  }

  private handleManageSubagents(state: AcpToolState) {
    const fields = state.rawInput && typeof state.rawInput === "object" ? (state.rawInput as Record<string, unknown>) : {}
    const action = typeof fields.Action === "string" ? fields.Action : typeof fields.action === "string" ? fields.action : undefined
    if (action === "kill_all") {
      for (const child of this.subagents.values()) {
        if (!child.acp && child.running) this.finishSubagent(child, { outcome: "interrupted" })
      }
      return
    }
    if (action === "kill") {
      const ids = Array.isArray(fields.ConversationIds) ? fields.ConversationIds : Array.isArray(fields.conversationIds) ? fields.conversationIds : []
      for (const raw of ids) {
        if (typeof raw !== "string") continue
        const target = this.byConvId.get(raw.trim().toLowerCase())
        if (target && !target.acp && target.running) this.finishSubagent(target, { outcome: "interrupted" })
      }
    }
  }

  private syncBrain() {
    if (this.closed || this.acpSubagents) return
    const parentSteps = this.parentTail?.read() ?? []
    const finishedNow: Array<{ child: AcpSubagent; outcome: "succeeded" | "failed" | "interrupted"; summary?: string; error?: string }> = []
    for (const step of parentSteps) {
      if (step.type === "GENERIC" && typeof step.content === "string") {
        const created = parseCreatedSubagent(step.content)
        if (created && !this.linkConvId(created.convId, created.logPath)) {
          this.pendingCreated.set(created.convId, created.logPath)
        }
      } else if (step.type === "SYSTEM_MESSAGE" && typeof step.content === "string") {
        const msg = parseSystemMessage(step.content)
        if (!msg) continue
        const sender = msg.sender.toLowerCase()
        if (sender === "system") {
          if (isSubagentsRestartNotice(msg.content)) {
            for (const child of this.subagents.values()) {
              if (!child.acp && child.running) finishedNow.push({ child, outcome: "interrupted", error: "Subagent stopped due to server restart" })
            }
            continue
          }
          const err = parseSubagentError(msg.content)
          if (err) {
            const child = this.byConvId.get(err.convId)
            if (child && !child.acp && child.running) finishedNow.push({ child, outcome: "failed", error: err.error })
          }
          continue
        }
        const child = this.byConvId.get(sender)
        if (child && !child.acp && child.running) {
          finishedNow.push({ child, outcome: "succeeded", ...(msg.content ? { summary: msg.content } : {}) })
        }
      }
    }

    const finishedSet = new Set(finishedNow.map((item) => item.child))
    for (const child of this.subagents.values()) {
      if (child.acp || !child.tail) continue
      if (child.running || finishedSet.has(child)) {
        const nestedFinished = this.pollChildTranscript(child)
        for (const item of nestedFinished) {
          if (!finishedSet.has(item.child)) {
            finishedSet.add(item.child)
            finishedNow.push(item)
            if (item.child.tail) this.pollChildTranscript(item.child)
          }
        }
      }
    }

    for (const item of finishedNow) {
      if (!item.child.running) continue
      if (item.outcome === "succeeded" && item.summary?.trim() && item.child.lastText?.trim() !== item.summary.trim()) {
        const id = `${item.child.id}:reply:${++item.child.parts.count}`
        const text = item.summary.trim()
        this.host.emit({ type: "subagent.event", id: item.child.id, event: { type: "text.delta", id, delta: text } })
        this.host.emit({ type: "subagent.event", id: item.child.id, event: { type: "text.done", id, text } })
        item.child.lastText = text
      }
      this.finishSubagent(item.child, {
        outcome: item.outcome,
        ...(item.summary ? { summary: item.summary } : {}),
        ...(item.error ? { error: item.error } : {}),
      })
    }

    this.updateBrainPolling()
  }

  private pollChildTranscript(
    child: AcpSubagent,
  ): Array<{ child: AcpSubagent; outcome: "succeeded" | "failed" | "interrupted"; summary?: string; error?: string }> {
    const steps = (child.tail as JsonlTail | undefined)?.read() ?? []
    if (steps.length === 0) return []
    const emit = (event: DriverEvent) => this.host.emit({ type: "subagent.event", id: child.id, event })
    const nestedDone: Array<{ child: AcpSubagent; outcome: "succeeded" | "failed" | "interrupted"; summary?: string; error?: string }> = []
    for (const step of steps) {
      if (step.type === "SYSTEM_MESSAGE" && typeof step.content === "string") {
        const msg = parseSystemMessage(step.content)
        if (!msg) continue
        const sender = msg.sender.toLowerCase()
        if (sender === "system") {
          const err = parseSubagentError(msg.content)
          const nested = err ? this.byConvId.get(err.convId) : undefined
          if (nested && nested.parentId === child.id && !nested.acp && nested.running) nestedDone.push({ child: nested, outcome: "failed", error: err!.error })
        } else {
          const nested = this.byConvId.get(sender)
          if (nested && nested.parentId === child.id && !nested.acp && nested.running) {
            nestedDone.push({ child: nested, outcome: "succeeded", ...(msg.content ? { summary: msg.content } : {}) })
          }
        }
        continue
      }
      if (step.type !== "PLANNER_RESPONSE") continue
      if (typeof step.thinking === "string" && step.thinking.trim()) {
        const text = step.thinking.trim()
        const id = `${child.id}:t:${step.step_index ?? ++child.parts.count}`
        emit({ type: "reasoning.delta", id, delta: text })
        emit({ type: "reasoning.done", id, text })
      }
      if (typeof step.content === "string" && step.content.trim()) {
        const text = step.content.trim()
        const id = `${child.id}:m:${step.step_index ?? ++child.parts.count}`
        emit({ type: "text.delta", id, delta: text })
        emit({ type: "text.done", id, text })
        child.lastText = text
      }
      if (typeof step.input_tokens === "number" || typeof step.output_tokens === "number") {
        emit({
          type: "usage",
          context: {
            input: step.input_tokens ?? 0,
            output: step.output_tokens ?? 0,
            reasoning: 0,
            cache: { read: step.cache_read_tokens ?? 0, write: 0 },
          },
        })
      }
    }
    return nestedDone
  }

  private hasRunningBrainSubagent() {
    for (const child of this.subagents.values()) {
      if (!child.acp && child.running) return true
    }
    return false
  }

  private ensureBrainPolling() {
    if (this.closed || this.acpSubagents || !this.brainDir() || this.brainTimer || !this.hasRunningBrainSubagent()) return
    this.brainTimer = setInterval(() => this.syncBrain(), this.driver.runtime.brainPollMs ?? BRAIN_POLL_MS)
    this.brainTimer.unref?.()
  }

  private stopBrainPolling() {
    if (!this.brainTimer) return
    clearInterval(this.brainTimer)
    this.brainTimer = undefined
  }

  private updateBrainPolling() {
    if (this.hasRunningBrainSubagent()) this.ensureBrainPolling()
    else this.stopBrainPolling()
  }

  /** agy's `ask_question` elicitation: pairs each `qN` with its `qN_other` so Mi shows one field with custom input. */
  private async askQuestion(toolCallId: string, schema: unknown, signal: AbortSignal) {
    const items = askQuestionFields(schema)
    if (items.length === 0) return { action: "decline" } as never
    const answers = await this.host.question({ title: "Antigravity asks", fields: items.map((item) => item.field) as never }, signal)
    if (!answers) return { action: "decline" } as never
    const content: Record<string, string | string[]> = {}
    const display: string[][] = []
    for (const item of items) {
      const known = new Set(item.options?.map((option) => option.value) ?? [])
      const labels = new Map(item.options?.map((option) => [option.value, option.label]) ?? [])
      if (item.multiple) {
        const selected = [answers[item.key]].flat().filter((value): value is string => typeof value === "string" && value !== "")
        const picked = selected.filter((value) => known.has(value))
        const custom = selected.filter((value) => !known.has(value))
        if (picked.length) content[item.key] = picked
        if (custom.length && item.otherKey) content[item.otherKey] = custom.join(", ")
        display.push(selected.map((value) => labels.get(value) ?? value))
      } else {
        const raw = answers[item.key]
        const value = typeof raw === "string" ? raw : ""
        if (value) {
          if (item.options && !known.has(value) && item.otherKey) content[item.otherKey] = value
          else content[item.key] = value
        }
        display.push(value ? [labels.get(value) ?? value] : [])
      }
    }
    this.answers.set(toolCallId, display)
    return { action: "accept", content } as never
  }

  private async question(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const field = {
      type: "string",
      key: "choice",
      title: "Question",
      description: params.toolCall.title ?? "Choose an option.",
      options: params.options.map((option) => ({ value: option.optionId, label: option.name || option.optionId })),
      custom: false,
      required: true,
    }
    const answers = await this.host.question({ title: "Antigravity asks", fields: [field] as never }, signal)
    const choice = answers?.choice
    const option = params.options.find((item) => item.optionId === choice || item.name === choice)
    return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } }
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────

interface QuestionField {
  readonly key: string
  readonly otherKey?: string
  readonly multiple: boolean
  readonly options?: Array<{ value: string; label: string }>
  readonly field: Record<string, unknown>
}

function askQuestionFields(schema: unknown): QuestionField[] {
  const properties = (schema as { properties?: Record<string, Record<string, unknown>> } | undefined)?.properties ?? {}
  const otherKeys = new Set(
    Object.keys(properties).filter((key) => key.endsWith("_other") && properties[key]?.type === "string" && key.slice(0, -6) in properties),
  )
  const entries = Object.entries(properties).filter(([key]) => !otherKeys.has(key))
  const total = entries.length
  return entries.flatMap(([key, property], index) => {
    const otherKey = otherKeys.has(`${key}_other`) ? `${key}_other` : undefined
    const multiple = property.type === "array"
    const options = questionChoices(multiple ? (property.items as Record<string, unknown> | undefined) : property)
    if (multiple && !options) return []
    if (!multiple && property.type !== "string") return []
    const description =
      typeof property.title === "string" ? property.title : typeof property.description === "string" ? property.description : key
    return [
      {
        key,
        ...(otherKey ? { otherKey } : {}),
        multiple,
        ...(options ? { options } : {}),
        field: {
          type: multiple ? "multiselect" : "string",
          key,
          title: total === 1 ? "Question" : `Question ${index + 1}`,
          description,
          ...(options ? { options, custom: Boolean(otherKey) } : {}),
          required: true,
        },
      },
    ]
  })
}

function questionChoices(property: Record<string, unknown> | undefined) {
  if (!property) return undefined
  if (Array.isArray(property.enum)) {
    const names = Array.isArray(property.enumNames) ? property.enumNames : undefined
    return property.enum.map((value, index) => ({
      value: String(value),
      label: typeof names?.[index] === "string" ? names[index] : String(value),
    }))
  }
  const list = Array.isArray(property.oneOf) ? property.oneOf : Array.isArray(property.anyOf) ? property.anyOf : undefined
  if (list && list.every((item) => item && typeof item === "object" && "const" in item))
    return list.map((item) => {
      const entry = item as { const: unknown; title?: unknown }
      return { value: String(entry.const), label: typeof entry.title === "string" ? entry.title : String(entry.const) }
    })
  return undefined
}

