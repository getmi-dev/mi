// Claude Code through the Claude Agent SDK. One long-lived `query()` per Mi session, fed prompts through streaming
// input, so steering and harness-started turns (a background task finishing) work as in the `claude` CLI. Claude
// runs with its own system prompt, settings, CLAUDE.md, skills and MCP servers; Mi adds nothing. Its only addition
// is a flag-settings ask rule for the tools Claude would otherwise run unasked, so every call reaches Mi's rules.
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type {
  getSessionInfo,
  getSessionMessages,
  query,
  Options,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage,
  SlashCommand,
} from "@anthropic-ai/claude-agent-sdk"

let claudeSdk: Promise<typeof import("@anthropic-ai/claude-agent-sdk")> | undefined
const loadClaudeSdk = () => (claudeSdk ??= import("@anthropic-ai/claude-agent-sdk"))
import type { TokenUsageInfo } from "../types"
import type {
  Agent,
  CommandInfo,
  DriverEvent,
  DriverHost,
  DriverSession,
  HarnessStatus,
  ModelInfo,
  NativeMessage,
  NativeSession,
  Prompt,
  StartInput,
  ToolCall,
  UsageWindow,
} from "../driver"
import { elicitationForm, elicitationResult } from "../elicitation"
import type { McpServer } from "../mcp"
import { claudeTool, claudeToolResult, type ToolResult } from "./claude-tools"
import { BaseDriver, buildProcessEnv, errorMessage as message, runCommand, withTimeout } from "./driver-base"
import { discoverSkillOrigins, standardSkillSources } from "./skill-origin"
import { clampPercent, finiteNumber, hashIdentity, LimitsCache, parseResetAt } from "./usage-limits"

/** Tools Claude runs without asking in its default mode; an ask rule sends them through `canUseTool` too. */
export const CLAUDE_ASK_TOOLS = [
  "Bash",
  "Read",
  "LS",
  "Glob",
  "Grep",
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookRead",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "Skill",
]

/**
 * Claude Code's own opt-outs: no telemetry, error reports or self-update. Not CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:
 * it also stops Claude naming sessions.
 */
const PRIVACY_ENV: Record<string, string> = {
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_AUTOUPDATER: "1",
  DO_NOT_TRACK: "1",
}

const INTERRUPT_TIMEOUT_MS = 10_000
const INTERRUPT_SETTLE_MS = 5_000
const CLAUDE_USAGE_ENDPOINT = "https://api.anthropic.com/api/oauth/usage"
const CLAUDE_USAGE_TIMEOUT_MS = 10_000

/** Claude's bundled models, shown before it was ever checked. */
const FALLBACK_MODELS: ModelInfo[] = [
  { id: "default", name: "Default (recommended)", variants: ["low", "medium", "high", "xhigh", "max"] },
  { id: "opus", name: "Opus", variants: ["low", "medium", "high", "xhigh", "max"] },
  { id: "sonnet", name: "Sonnet", variants: ["low", "medium", "high", "xhigh", "max"] },
  { id: "haiku", name: "Haiku" },
]

/** How the driver starts Claude Code: the SDK's `query` and the `claude` on PATH, unless a test says otherwise. */
export interface ClaudeRuntime {
  readonly query?: typeof query
  readonly executable: () => string | undefined
  readonly info?: typeof getSessionInfo
  /** Override for post-interrupt turn completion wait; tests use a short value. */
  readonly interruptSettleMs?: number
  /** Override Claude config directory (~/.claude by default) for OAuth usage reading (tests). */
  readonly configDir?: () => string
  /** Override fetch for the Anthropic OAuth usage endpoint (tests). */
  readonly fetch?: typeof fetch
  /** Override clock for cache TTL / token expiry checks (tests). */
  readonly now?: () => number
}

const RUNTIME: ClaudeRuntime = { executable: () => Bun.which("claude") ?? undefined }

export class ClaudeDriver extends BaseDriver<ClaudeRuntime> {
  readonly id = "claude"
  readonly name = "Claude Code"
  readonly binary = "claude"
  private readonly limitsCache = new LimitsCache()

  constructor(runtime: ClaudeRuntime = RUNTIME) {
    super(runtime)
  }

  protected override fallbackModels() {
    return FALLBACK_MODELS
  }

  protected override fallbackDefaultModel() {
    return "default"
  }

  protected override async probe(executable: string): Promise<HarnessStatus> {
    // Initializing a query reads the account, models and commands without sending a prompt.
    const inbox = new Inbox()
    const runQuery = this.runtime.query ?? (await loadClaudeSdk()).query
    const probe = runQuery({ prompt: inbox, options: baseOptions({ directory: os.homedir(), executable }) })
    // Skip live OAuth reads during isolated SDK tests that only script `query`.
    const skipOAuth = Boolean(this.runtime.query && !this.runtime.fetch && !this.runtime.configDir)
    try {
      const [init, limits, meta] = await Promise.all([
        withTimeout(probe.initializationResult(), 30_000, "Claude Code did not start"),
        skipOAuth ? Promise.resolve(undefined) : this.limits({ force: true }).catch(() => undefined),
        skipOAuth ? Promise.resolve(undefined) : readClaudePlanMeta(this.runtime).catch(() => undefined),
      ])
      const plan = skipOAuth
        ? init.account.subscriptionType
        : claudePlanLabel(meta?.tier, init.account.subscriptionType ?? meta?.subscriptionType)
      const hasAuthSource = (value: string | undefined) => Boolean(value && value !== "none")
      const signedIn = Boolean(
        init.account.email || hasAuthSource(init.account.apiKeySource) || hasAuthSource(init.account.tokenSource),
      )
      return {
        installed: true,
        signedIn,
        ...(!signedIn ? { problem: assistantError("authentication_failed") } : {}),
        ...(init.account.email ? { account: init.account.email } : {}),
        ...(plan ? { plan } : {}),
        models: init.models.map((model) => ({
          id: model.value,
          name: model.displayName,
          ...(model.supportedEffortLevels?.length ? { variants: [...model.supportedEffortLevels] } : {}),
        })),
        defaultModel: init.models[0]?.value,
        commands: commandsOf(init.commands),
        ...(limits ? { limits } : {}),
        checkedAt: Date.now(),
      }
    } finally {
      inbox.close()
      probe.close()
    }
  }

  async limits(options?: { readonly force?: boolean }): Promise<ReadonlyArray<UsageWindow> | undefined> {
    if (!this.runtime.executable()) return undefined
    const clock = this.runtime.now ?? Date.now
    const configDir = claudeConfigDir(this.runtime)
    const [oauth, profile] = await Promise.all([readClaudeOAuth(this.runtime, configDir), readClaudeProfile(configDir)])
    if (!oauth) return undefined

    const identity = profile.accountUuid ?? hashIdentity(oauth.refreshToken ?? oauth.accessToken)
    const now = clock()
    // Only the Claude CLI refreshes lapsed access tokens; skip the guaranteed 401 and keep last known limits.
    if (oauth.expiresAt > 0 && oauth.expiresAt <= now) {
      return this.limitsCache.fallback(identity, now)
    }

    return this.limitsCache.run(identity, { force: options?.force, now: clock }, async () => {
      const fetchFn = this.runtime.fetch ?? fetch
      const response = await fetchFn(CLAUDE_USAGE_ENDPOINT, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${oauth.accessToken}`,
          "anthropic-beta": "oauth-2025-04-20",
          Accept: "application/json",
        },
        // Never follow redirects carrying a Bearer token.
        redirect: "manual",
        signal: AbortSignal.timeout(CLAUDE_USAGE_TIMEOUT_MS),
      })
      if (!response.ok) return { ok: false }
      const windows = parseClaudeUsageLimits(await response.json())
      return windows.length > 0 ? { ok: true, windows } : { ok: false }
    })
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new ClaudeSession(input, host, this.runtime)
  }

  async fork(input: { directory: string; id: string; upTo?: string }) {
    await useConfigDir()
    const sdk = await loadClaudeSdk()
    const { sessionId } = await sdk.forkSession(input.id, { dir: input.directory, ...(input.upTo ? { upToMessageId: input.upTo } : {}) })
    return sessionId
  }

  async listNative(input: { directory?: string; limit: number }): Promise<NativeSession[]> {
    await useConfigDir()
    const sdk = await loadClaudeSdk()
    const sessions = await sdk.listSessions({ ...(input.directory ? { dir: input.directory } : {}), limit: input.limit })
    return sessions.flatMap((session) => {
      const directory = session.cwd ?? input.directory
      if (!directory) return []
      return [{
        id: session.sessionId,
        title: session.customTitle ?? session.summary ?? session.firstPrompt ?? "Claude Code session",
        directory,
        updated: session.lastModified,
      }]
    })
  }

  async readNative(input: { directory: string; id: string }): Promise<NativeMessage[]> {
    await useConfigDir()
    const sdk = await loadClaudeSdk()
    const messages = await sdk.getSessionMessages(input.id, { dir: input.directory })
    return nativeMessages(messages)
  }
}

// ── Session ──────────────────────────────────────────────────────────────────────────────────

class ClaudeSession implements DriverSession {
  nativeId: string | undefined
  private query: Query | undefined
  private inbox: Inbox | undefined
  private running = false
  private interrupting = false
  /** Claude's message UUID of each prompt Mi steered in that Claude hasn't started yet → Mi's ID. */
  private readonly pending = new Map<string, string>()
  private model: string
  private variant: string | undefined
  private agent: Agent
  /** Applies once, to the first query: a rewind resumes the conversation as it was then. */
  private resumeAt: string | undefined
  private warnedBlockedMcp = false
  /** Streamed blocks of the current model message, by index, until the complete message arrives. */
  private blocks = new Map<number, StreamBlock>()
  private messageId = ""
  private lastAssistant: string | undefined
  /** Tool calls not finished yet, for their results. */
  private readonly tools = new Map<string, ToolCall>()
  /** Harness-native subagents by tool_use_id (or task_id when no tool_use_id arrived). */
  private readonly subagents = new Map<string, ClaudeSubagent>()
  /** Secondary index by Claude's task_id for task_* system frames and stopTask. */
  private readonly subagentsByTask = new Map<string, ClaudeSubagent>()
  /** The user's answers to AskUserQuestion calls, shown with their result. */
  private readonly answers = new Map<string, string[][]>()
  private closed = false
  /** What this process's turns cost so far, as Claude reports it. */
  private costSoFar = 0
  /** Token counts from the latest `message_start`, preserved across partial `message_delta` usage frames. */
  private lastTokens: TokenUsageInfo | undefined
  private lastAssistantError: string | undefined
  private interruptTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly input: StartInput,
    private readonly host: DriverHost,
    private readonly runtime: ClaudeRuntime,
  ) {
    this.nativeId = input.resume
    this.costSoFar = input.resumeCost ?? 0
    this.model = input.model
    this.variant = input.variant
    this.agent = input.agent
    this.resumeAt = input.resumeAt
  }

  async prompt(prompt: Prompt) {
    if (this.closed) throw new Error("Session is closed")
    const base = await userMessage(prompt)
    if (this.closed) throw new Error("Session is closed")
    const steering = this.running
    let inbox: Inbox
    try {
      inbox = await this.ensureQuery()
    } catch (error) {
      if (steering) this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
      throw error
    }
    if (this.closed) throw new Error("Session is closed")
    if (this.running) {
      const msg = { ...base, priority: "next" } as SDKUserMessage
      this.pending.set(msg.uuid!, prompt.id)
      try {
        inbox.push(msg)
      } catch (error) {
        this.pending.delete(msg.uuid!)
        this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
        throw error
      }
      return
    }
    this.running = true
    this.host.emit({ type: "turn.started", promptId: prompt.id })
    inbox.push(base)
  }

  async compact(id: string) {
    await this.prompt({ id, text: "/compact", files: [] })
  }

  async interrupt() {
    if (!this.running || !this.query) return
    this.interrupting = true
    const query = this.query
    try {
      await withTimeout(query.interrupt(), INTERRUPT_TIMEOUT_MS, "Claude Code did not stop")
      if (this.query !== query || !this.running) return
      // Claude keeps steered prompts through an interrupt and would run them next; stopping means stopping, so they
      // go back to Mi's queue. The next prompt resumes the conversation in a new process.
      if (this.pending.size) {
        this.stopQuery()
        this.finishTurn({ outcome: "interrupted" })
        return
      }
      clearTimeout(this.interruptTimer)
      this.interruptTimer = setTimeout(() => {
        if (this.query !== query || !this.running) return
        this.host.log("claude did not finish turn after interrupt, closing the session process")
        this.stopQuery()
        this.finishTurn({ outcome: "interrupted" })
      }, this.runtime.interruptSettleMs ?? INTERRUPT_SETTLE_MS)
    } catch (error) {
      if (this.query !== query) return
      // Stuck: end the process; the next prompt resumes the conversation in a new one.
      this.host.log("claude interrupt failed, closing the session process", { error: message(error) })
      this.stopQuery()
      this.finishTurn({ outcome: "interrupted" })
    }
  }

  async stopSubagent(id: string) {
    const child = this.subagents.get(id)
    if (!child?.taskId || !this.query) return
    await this.query.stopTask(child.taskId)
  }

  async configure(input: { model?: string; variant?: string; agent?: Agent }) {
    // Claude Code has no sandbox of its own here; Mi's rules are the fence.
    const query = this.query
    if (input.model !== undefined && input.model !== this.model) {
      this.model = input.model
      await query?.setModel(apiModel(input.model)).catch((error) => this.host.log("claude setModel failed", { error: message(error) }))
    }
    if (input.variant !== undefined && input.variant !== this.variant) {
      this.variant = input.variant
      await query?.applyFlagSettings({ effortLevel: (input.variant || null) as never }).catch((error) => this.host.log("claude effortLevel failed", { error: message(error) }))
    }
    if (input.agent !== undefined && input.agent !== this.agent) {
      this.agent = input.agent
      await query?.setPermissionMode(input.agent === "plan" ? "plan" : "default").catch((error) => this.host.log("claude setPermissionMode failed", { error: message(error) }))
    }
  }

  async close() {
    this.closed = true
    this.stopQuery()
  }

  private stopQuery() {
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    const query = this.query
    this.query = undefined
    this.inbox?.close()
    this.inbox = undefined
    try {
      query?.close()
    } catch {}
    this.dropPending()
    this.finishAllSubagents()
  }

  /** Steered prompts the stopped process never started go back to Mi. */
  private dropPending() {
    for (const id of this.pending.values()) this.host.emit({ type: "prompt.dropped", promptId: id })
    this.pending.clear()
  }

  private async ensureQuery(): Promise<Inbox> {
    if (this.closed) throw new Error("Session is closed")
    if (this.query && this.inbox) return this.inbox
    const executable = this.runtime.executable()
    if (!executable) throw new Error("Claude Code is not installed: `claude` was not found on PATH")
    const runQuery = this.runtime.query ?? (await loadClaudeSdk()).query
    if (this.closed) throw new Error("Session is closed")
    if (this.query && this.inbox) return this.inbox
    const inbox = new Inbox()
    const claudeSandbox =
      this.input.sandbox && this.input.sandbox.mode !== "off"
        ? {
            enabled: true,
            allowUnsandboxedCommands: false,
            ...(this.input.sandbox.network === false ? { network: { allowedDomains: [] as string[] } } : {}),
            ...(this.input.sandbox.mode === "read-only"
              ? { filesystem: { denyWrite: [this.input.directory] } }
              : this.input.sandbox.writable.length
                ? { filesystem: { allowWrite: [...this.input.sandbox.writable] } }
                : {}),
          }
        : undefined
    const options: Options = {
      ...baseOptions({ directory: this.input.directory, executable, baseEnv: this.input.baseEnv, env: this.input.env }),
      model: apiModel(this.model),
      ...(this.variant ? { effort: this.variant as Options["effort"] } : {}),
      permissionMode: this.agent === "plan" ? "plan" : "default",
      includePartialMessages: true,
      canUseTool: (toolName, input, options) => this.canUseTool(toolName, input, options),
      onElicitation: (request, options) => this.elicit(request, options.signal),
      ...(claudeSandbox ? { sandbox: claudeSandbox } : {}),
      ...(this.input.mcpServers?.length ? { mcpServers: claudeMcp(this.input.mcpServers) } : {}),
      ...claudeAgent(this.input.customAgent),
      ...(this.nativeId ? { resume: this.nativeId } : {}),
      ...(this.nativeId && this.resumeAt ? { resumeSessionAt: this.resumeAt } : {}),
      stderr: (data) => this.host.log("claude stderr", { data: data.slice(0, 2000) }),
    }
    this.resumeAt = undefined
    if (!this.nativeId) this.costSoFar = 0
    const current = runQuery({ prompt: inbox, options })
    this.query = current
    this.inbox = inbox
    void current
      .initializationResult()
      .then((init) => {
        if (!this.closed && this.query === current) this.host.emit({ type: "commands", commands: commandsOf(init.commands, this.input.directory) })
      })
      .catch(() => {})
    void this.consume(current)
    return inbox
  }

  private async consume(current: Query) {
    try {
      // Iterating the Query itself: its generator's return() would deadlock an interrupt.
      for await (const message of current) {
        // A process Mi stopped may still deliver what it had buffered.
        if (this.query !== current) break
        this.handle(message)
      }
    } catch (error) {
      if (this.query === current && !this.closed) this.host.emit({ type: "notice", level: "error", text: `Claude Code stopped: ${message(error)}` })
    } finally {
      try {
        current.close()
      } catch {}
      if (this.query === current) {
        clearTimeout(this.interruptTimer)
        this.interruptTimer = undefined
        this.query = undefined
        this.inbox?.close()
        this.inbox = undefined
        this.dropPending()
        this.finishAllSubagents()
        if (this.running) {
          const outcome = this.interrupting ? "interrupted" : "failed"
          this.finishTurn(outcome === "interrupted" ? { outcome } : { outcome, error: { type: "harness", message: "Claude Code exited" } })
        }
      }
    }
  }

  // ── Messages ───────────────────────────────────────────────────────────────────────────

  private handle(message: SDKMessage) {
    if ("parent_tool_use_id" in message && message.parent_tool_use_id) {
      this.handleSubagentFrame(message.parent_tool_use_id, message)
      return
    }
    if ("session_id" in message && message.session_id && message.session_id !== this.nativeId) {
      this.nativeId = message.session_id
      this.host.emit({ type: "native", id: message.session_id })
    }
    if ((message.type as string) === "command_lifecycle") return this.lifecycle(message as unknown as Lifecycle)
    switch (message.type) {
      case "stream_event":
        return this.streamEvent(message.event)
      case "assistant":
        return this.assistant(message)
      case "user":
        return this.toolResults(message)
      case "result":
        return this.result(message)
      case "rate_limit_event": {
        const windows = limitWindows(message.rate_limit_info)
        return windows.length ? this.host.emit({ type: "limits", windows }) : undefined
      }
      case "system":
        return this.system(message)
    }
  }

  private handleSubagentFrame(parentToolUseId: string, message: SDKMessage) {
    const child = this.subagents.get(parentToolUseId) ?? this.startSubagent({ key: parentToolUseId, toolUseId: parentToolUseId })
    switch (message.type) {
      case "stream_event":
        return this.streamEvent(message.event, child)
      case "assistant":
        return this.assistant(message, child)
      case "user":
        return this.toolResults(message, child)
    }
  }

  private emitEvent(event: DriverEvent, subagent?: ClaudeSubagent) {
    if (subagent) this.host.emit({ type: "subagent.event", id: subagent.key, event })
    else this.host.emit(event)
  }

  /** Output arriving with no turn running is a turn Claude started itself. */
  private activity() {
    if (this.running) return
    this.running = true
    this.host.emit({ type: "turn.started" })
  }

  /**
   * Where a steered prompt stands: `started` when Claude folded it into the running turn, or began a turn with it
   * because the last one had ended; `cancelled` (and the like) when it was dropped.
   */
  private lifecycle(event: Lifecycle) {
    const id = this.pending.get(event.command_uuid)
    if (!id) return
    if (event.state === "queued") return
    this.pending.delete(event.command_uuid)
    if (event.state !== "started" && event.state !== "completed") return this.host.emit({ type: "prompt.dropped", promptId: id })
    if (this.running) return this.host.emit({ type: "prompt.delivered", promptId: id })
    this.running = true
    this.host.emit({ type: "turn.started", promptId: id })
  }

  private streamEvent(event: Extract<SDKMessage, { type: "stream_event" }>["event"], subagent?: ClaudeSubagent) {
    if (!subagent) this.activity()
    const blocks = subagent ? subagent.blocks : this.blocks
    switch (event.type) {
      case "message_start": {
        const context = tokens(event.message.usage)
        if (subagent) {
          subagent.messageId = event.message.id
          subagent.blocks = new Map()
          subagent.lastTokens = context
        } else {
          this.messageId = event.message.id
          this.blocks = new Map()
          this.lastTokens = context
        }
        this.emitEvent({ type: "usage", context }, subagent)
        return
      }
      case "content_block_start": {
        const type = event.content_block.type
        const messageId = subagent ? subagent.messageId : this.messageId
        if (type === "text" || type === "thinking")
          blocks.set(event.index, { id: `${messageId}:${event.index}`, type, text: "" })
        return
      }
      case "content_block_delta": {
        const block = blocks.get(event.index)
        if (!block) return
        const delta = event.delta
        const text = delta.type === "text_delta" ? delta.text : delta.type === "thinking_delta" ? delta.thinking : undefined
        if (!text) return
        block.text += text
        this.emitEvent({ type: block.type === "text" ? "text.delta" : "reasoning.delta", id: block.id, delta: text }, subagent)
        return
      }
      case "message_delta":
        if (event.usage) {
          const base = subagent ? subagent.lastTokens : this.lastTokens
          const context = mergeTokens(base, event.usage)
          if (subagent) subagent.lastTokens = context
          else this.lastTokens = context
          this.emitEvent({ type: "usage", context }, subagent)
        }
        return
    }
  }

  private assistant(message: Extract<SDKMessage, { type: "assistant" }>, subagent?: ClaudeSubagent) {
    if (!subagent) {
      this.activity()
      this.lastAssistant = message.uuid
      if (message.message.id !== this.messageId) {
        this.messageId = message.message.id
        this.blocks = new Map()
      }
    } else if (message.message.id !== subagent.messageId) {
      subagent.messageId = message.message.id
      subagent.blocks = new Map()
    }
    const blocks = subagent ? subagent.blocks : this.blocks
    const tools = subagent ? subagent.tools : this.tools
    const errorReason = message.error ? assistantError(message.error) : undefined
    if (errorReason && !subagent) this.lastAssistantError = errorReason
    const hasTools = message.message.content.some(
      (block) =>
        block &&
        typeof block === "object" &&
        (block.type === "tool_use" ||
          block.type === "server_tool_use" ||
          block.type === "mcp_tool_use" ||
          (typeof block.type === "string" && block.type.endsWith("_tool_result"))),
    )
    const hasStreamed = [...blocks.values()].some((item) => Boolean(item.text))
    // When Claude emits a synthetic error-only assistant frame (e.g. "Not logged in · Please run /login"),
    // skip the duplicate prose and notice so the failing turn result reports the error once.
    const skipSyntheticErrorText = Boolean(errorReason && !subagent && !hasTools && !hasStreamed)
    if (!skipSyntheticErrorText) {
      for (const [index, block] of message.message.content.entries()) {
        if (!block || typeof block !== "object") continue
        if (block.type === "text" || block.type === "thinking") {
          const text = block.type === "text" ? block.text : block.thinking
          const streamed = [...blocks.values()].find((item) => item.type === block.type && !item.done)
          // Thinking Claude keeps to itself arrives empty.
          if (!text && !streamed?.text) {
            if (streamed) streamed.done = true
            continue
          }
          const id = streamed?.id ?? `${message.uuid}:${index}`
          if (!streamed && text) this.emitEvent({ type: block.type === "text" ? "text.delta" : "reasoning.delta", id, delta: text }, subagent)
          if (streamed) streamed.done = true
          this.emitEvent({ type: block.type === "text" ? "text.done" : "reasoning.done", id, text }, subagent)
        } else if (block.type === "tool_use" || block.type === "server_tool_use" || block.type === "mcp_tool_use") {
          if (tools.has(block.id)) continue
          const input = (block.input ?? {}) as Record<string, unknown>
          const call = claudeTool(block.id, block.name, input)
          tools.set(block.id, call)
          this.emitEvent({ type: "tool.started", call }, subagent)
          if (block.name === "Task" || block.name === "Agent") {
            this.startSubagent({
              key: block.id,
              toolUseId: block.id,
              ...(subagent ? { parentKey: subagent.key } : {}),
              ...(textField(input.description) ? { title: textField(input.description)! } : {}),
              ...(textField(input.subagent_type) ? { agent: textField(input.subagent_type)! } : {}),
              ...(textField(input.prompt) ? { prompt: textField(input.prompt)! } : {}),
              ...(textField(input.model) ? { model: textField(input.model)! } : {}),
              backgrounded: input.run_in_background === true,
            })
          }
        } else if (typeof block.type === "string" && block.type.endsWith("_tool_result") && "tool_use_id" in block && typeof block.tool_use_id === "string") {
          const call = tools.get(block.tool_use_id)
          if (!call) continue
          tools.delete(block.tool_use_id)
          const resultBlock = block as { content?: unknown; is_error?: boolean }
          const result = claudeToolResult(call, serverToolResultBlock(resultBlock), undefined)
          this.emitEvent({ type: "tool.done", id: call.id, ...result }, subagent)
        }
      }
      if (errorReason && subagent) this.emitEvent({ type: "notice", level: "error", text: errorReason }, subagent)
    }
  }

  private toolResults(message: Extract<SDKMessage, { type: "user" }>, subagent?: ClaudeSubagent) {
    const content = message.message.content
    if (!Array.isArray(content)) return
    const tools = subagent ? subagent.tools : this.tools
    for (const block of content) {
      if (!block || typeof block !== "object" || block.type !== "tool_result") continue
      const call = tools.get(block.tool_use_id)
      if (!call) continue
      tools.delete(block.tool_use_id)
      const result: ToolResult = claudeToolResult(call, block, message.tool_use_result)
      const answers = this.answers.get(call.id)
      this.answers.delete(call.id)
      this.emitEvent({ type: "tool.done", id: call.id, ...result, ...(answers ? { metadata: { ...result.metadata, answers } } : {}) }, subagent)
      if (call.native.name === "Task" || call.native.name === "Agent") {
        const child = this.subagents.get(call.id)
        if (child && !child.done) {
          if (isAsyncAgentResult(message.tool_use_result)) child.backgrounded = true
          if (!child.backgrounded) {
            this.finishSubagent(child, {
              outcome: result.error ? "failed" : "succeeded",
              summary: result.output,
              ...(result.error ? { error: result.error } : {}),
            })
          }
        }
      }
    }
  }

  private result(message: Extract<SDKMessage, { type: "result" }>) {
    // Claude's `total_cost_usd` is cumulative across turns and continues from the transcript's saved total on resume.
    // Never let a zeroed error result lower `costSoFar`, and never bill a zero-turn result carrying only prior spend.
    const total = typeof message.total_cost_usd === "number" && Number.isFinite(message.total_cost_usd) ? message.total_cost_usd : 0
    const prevCost = this.costSoFar
    const ranModel = message.num_turns !== 0
    const cost = ranModel && total > prevCost ? total - prevCost : 0
    if (total > prevCost) this.costSoFar = total
    const nativeCost = this.costSoFar > prevCost ? this.costSoFar : undefined
    const contextWindow = Object.values(message.modelUsage ?? {})[0]?.contextWindow
    if (cost || nativeCost !== undefined || contextWindow) {
      this.host.emit({
        type: "usage",
        ...(cost ? { cost } : {}),
        ...(nativeCost !== undefined ? { nativeCost } : {}),
        ...(contextWindow ? { contextWindow } : {}),
      })
    }
    const interrupted = this.interrupting || message.terminal_reason === "aborted_streaming" || message.terminal_reason === "aborted_tools"
    if (interrupted) return this.finishTurn({ outcome: "interrupted" })
    if (message.subtype === "success" && !message.is_error) return this.finishTurn({ outcome: "succeeded" })
    const text =
      this.lastAssistantError ??
      (message.subtype === "success"
        ? message.result
        : message.errors.join("\n") || message.subtype.replaceAll("_", " "))
    this.finishTurn({ outcome: "failed", error: { type: message.terminal_reason ?? "harness", message: text || "Claude Code failed" } })
  }

  private finishTurn(input: { outcome: "succeeded" | "failed" | "interrupted"; error?: { type: string; message: string } }) {
    if (!this.running) return
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    // Tools the turn left without a result never get one.
    for (const call of this.tools.values()) {
      this.host.emit({ type: "tool.done", id: call.id, output: "", error: "Interrupted" })
      const child = this.subagents.get(call.id)
      if (child && !child.done && !child.backgrounded) this.finishSubagent(child, { outcome: "interrupted" })
    }
    this.tools.clear()
    this.answers.clear()
    this.lastTokens = undefined
    this.lastAssistantError = undefined
    this.running = false
    this.interrupting = false
    this.host.emit({ type: "turn.completed", ...input, ...(this.lastAssistant ? { checkpoint: this.lastAssistant } : {}) })
    void this.title()
  }

  /** Claude Code names a session itself (or by /rename) in its transcript; the SDK reports either as its custom title. */
  // Its own name is written while the first turn runs, usually before that turn ends; a later turn picks up a late one.
  private async title() {
    const current = this.query
    if (!this.nativeId || this.closed) return
    await useConfigDir()
    if (this.closed || this.query !== current) return
    const infoFn = this.runtime.info ?? (await loadClaudeSdk()).getSessionInfo
    if (this.closed || this.query !== current) return
    const info = await infoFn(this.nativeId, { dir: this.input.directory }).catch(() => undefined)
    const title = info?.customTitle?.trim() || info?.summary?.trim()
    if (!this.closed && this.query === current && title) this.host.emit({ type: "title", title })
  }

  private system(message: Extract<SDKMessage, { type: "system" }>) {
    switch (message.subtype) {
      case "init": {
        if (this.warnedBlockedMcp || !this.input.mcpServers?.length || !Array.isArray(message.mcp_servers)) return
        const wanted = new Set(this.input.mcpServers.map((server) => server.name))
        const blocked = message.mcp_servers
          .filter((server) => wanted.has(server.name) && (server.status === "disabled" || server.status === "blocked"))
          .map((server) => server.name)
        if (blocked.length > 0) {
          this.warnedBlockedMcp = true
          this.host.emit({
            type: "mcp.blocked",
            servers: [...new Set(blocked)],
            reason: "MCP servers disabled or blocked in Claude Code",
          })
        }
        return
      }
      case "status":
        if (message.status === "compacting") return this.host.emit({ type: "compaction", status: "started" })
        if (message.compact_result === "failed")
          return this.host.emit({ type: "compaction", status: "failed", ...(message.compact_error ? { summary: message.compact_error } : {}) })
        return
      case "compact_boundary":
        return this.host.emit({ type: "compaction", status: "completed", auto: message.compact_metadata.trigger === "auto" })
      case "api_retry":
        return this.host.emit({
          type: "notice",
          level: "warning",
          text: `Retrying the request (${message.attempt}/${message.max_retries}): ${assistantError(message.error)}`,
        })
      case "commands_changed":
        return this.host.emit({ type: "commands", commands: commandsOf(message.commands, this.input.directory) })
      case "task_started":
        return this.taskStarted(message)
      case "task_progress":
        return this.taskProgress(message)
      case "task_updated":
        return this.taskUpdated(message)
      case "task_notification":
        return this.taskNotification(message)
    }
  }

  private startSubagent(input: {
    key: string
    taskId?: string
    toolUseId?: string
    parentKey?: string
    title?: string
    agent?: string
    prompt?: string
    model?: string
    backgrounded?: boolean
  }) {
    const existing = this.subagents.get(input.key)
    if (existing) {
      if (input.taskId) {
        existing.taskId = input.taskId
        this.subagentsByTask.set(input.taskId, existing)
      }
      if (input.backgrounded !== undefined) existing.backgrounded = input.backgrounded
      existing.done = false
      if (input.title || input.agent || input.model) {
        this.host.emit({
          type: "subagent.updated",
          id: existing.key,
          ...(input.title ? { title: input.title } : {}),
          ...(input.agent ? { agent: input.agent } : {}),
          ...(input.model ? { model: input.model } : {}),
          status: "running",
        })
      }
      return existing
    }
    const child: ClaudeSubagent = {
      key: input.key,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.toolUseId ? { toolUseId: input.toolUseId } : {}),
      ...(input.parentKey ? { parentKey: input.parentKey } : {}),
      backgrounded: Boolean(input.backgrounded),
      done: false,
      blocks: new Map(),
      tools: new Map(),
    }
    this.subagents.set(child.key, child)
    if (child.taskId) this.subagentsByTask.set(child.taskId, child)
    this.host.emit({
      type: "subagent.started",
      id: child.key,
      ...(child.parentKey ? { parentId: child.parentKey } : {}),
      ...(child.toolUseId ? { toolCallId: child.toolUseId } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.prompt ? { prompt: input.prompt } : {}),
      ...(input.model ? { model: input.model } : {}),
    })
    return child
  }

  private findSubagent(ids: { taskId?: string; toolUseId?: string }) {
    return (ids.toolUseId ? this.subagents.get(ids.toolUseId) : undefined) ?? (ids.taskId ? this.subagentsByTask.get(ids.taskId) ?? this.subagents.get(ids.taskId) : undefined)
  }

  private finishSubagent(child: ClaudeSubagent, input: { outcome: "succeeded" | "failed" | "interrupted"; summary?: string; error?: string }) {
    if (child.done) return
    child.done = true
    child.blocks.clear()
    child.tools.clear()
    this.host.emit({ type: "subagent.done", id: child.key, ...input })
  }

  private finishAllSubagents() {
    for (const child of this.subagents.values()) {
      if (!child.done) this.finishSubagent(child, { outcome: "interrupted" })
    }
    this.subagents.clear()
    this.subagentsByTask.clear()
  }

  private taskStarted(message: Extract<SDKMessage, { type: "system"; subtype: "task_started" }>) {
    if (message.ambient || message.skip_transcript) return
    const known = this.findSubagent({ taskId: message.task_id, toolUseId: message.tool_use_id })
    const isAgent =
      message.task_type === "local_agent" ||
      (!message.task_type && (Boolean(message.subagent_type) || Boolean(known)))
    if (!isAgent) return
    const parentKey = message.parent_task_id ? this.subagentsByTask.get(message.parent_task_id)?.key : undefined
    this.startSubagent({
      key: known?.key ?? message.tool_use_id ?? message.task_id,
      taskId: message.task_id,
      ...(message.tool_use_id ? { toolUseId: message.tool_use_id } : {}),
      ...(parentKey ? { parentKey } : {}),
      ...(message.description ? { title: message.description } : {}),
      ...(message.subagent_type ? { agent: message.subagent_type } : {}),
      ...(message.prompt ? { prompt: message.prompt } : {}),
      ...(message.is_backgrounded !== undefined ? { backgrounded: message.is_backgrounded } : {}),
    })
  }

  private taskProgress(message: Extract<SDKMessage, { type: "system"; subtype: "task_progress" }>) {
    const child = this.findSubagent({ taskId: message.task_id, toolUseId: message.tool_use_id })
    if (!child || child.done) return
    if (message.description || message.subagent_type) {
      this.host.emit({
        type: "subagent.updated",
        id: child.key,
        ...(message.description ? { title: message.description } : {}),
        ...(message.subagent_type ? { agent: message.subagent_type } : {}),
      })
    }
  }

  private taskUpdated(message: Extract<SDKMessage, { type: "system"; subtype: "task_updated" }>) {
    const child = this.findSubagent({ taskId: message.task_id })
    if (!child) return
    if (message.patch.is_backgrounded !== undefined) child.backgrounded = message.patch.is_backgrounded
    if (message.patch.description) this.host.emit({ type: "subagent.updated", id: child.key, title: message.patch.description })
    const status = message.patch.status
    if (status === "completed" || status === "failed" || status === "killed") {
      this.finishSubagent(child, {
        outcome: status === "completed" ? "succeeded" : status === "failed" ? "failed" : "interrupted",
        ...(message.patch.error ? { error: message.patch.error } : {}),
      })
    }
  }

  private taskNotification(message: Extract<SDKMessage, { type: "system"; subtype: "task_notification" }>) {
    const child = this.findSubagent({ taskId: message.task_id, toolUseId: message.tool_use_id })
    if (!child) return
    const outcome = message.status === "completed" ? "succeeded" : message.status === "failed" ? "failed" : "interrupted"
    this.finishSubagent(child, {
      outcome,
      ...(message.summary ? { summary: message.summary } : {}),
      ...(outcome === "failed" ? { error: message.summary || "Subagent failed" } : {}),
    })
  }

  // ── Permissions and questions ──────────────────────────────────────────────────────────

  private async canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    options: { signal: AbortSignal; toolUseID: string },
  ): Promise<PermissionResult> {
    if (toolName === "AskUserQuestion") return this.askUser(input, options)
    const call = this.tools.get(options.toolUseID) ?? claudeTool(options.toolUseID, toolName, input)
    const answer = await this.host.permission(call, options.signal)
    if (answer.allow) return { behavior: "allow", updatedInput: answer.input ?? input }
    return { behavior: "deny", message: answer.message, ...(answer.interrupt ? { interrupt: true } : {}) }
  }

  /** An MCP server's question, as a form; Claude needs an answer, never none. */
  private async elicit(request: { serverName: string; message: string; mode?: "form" | "url"; url?: string; requestedSchema?: Record<string, unknown> }, signal: AbortSignal) {
    const elicitation = {
      server: request.serverName,
      message: request.message,
      ...(request.mode === "url" ? { url: request.url ?? "" } : { schema: request.requestedSchema }),
    }
    const form = elicitationForm(elicitation)
    if (form.fields.length === 0) return { action: "decline" as const }
    return elicitationResult(elicitation, await this.host.question(form, signal))
  }

  private async askUser(input: Record<string, unknown>, options: { signal: AbortSignal; toolUseID: string }): Promise<PermissionResult> {
    const questions = (Array.isArray(input.questions) ? input.questions : []) as ClaudeQuestion[]
    const fields = questions.map((question, index) => ({
      type: question.multiSelect ? "multiselect" : "string",
      key: String(index),
      title: question.header ?? `Question ${index + 1}`,
      description: question.question,
      options: (question.options ?? []).map((option) => ({ value: option.label, label: option.label, description: option.description })),
      custom: true,
      required: true,
    }))
    if (fields.length === 0) return { behavior: "deny", message: "The question had no questions" }
    const answers = await this.host.question({ title: questions[0]?.header ?? "Question", fields: fields as never }, options.signal)
    if (!answers) return { behavior: "deny", message: "The user dismissed the questions" }
    const byQuestion = Object.fromEntries(
      questions.map((question, index) => {
        const value = answers[String(index)]
        return [question.question, Array.isArray(value) ? value.join(", ") : String(value ?? "")]
      }),
    )
    this.answers.set(
      options.toolUseID,
      questions.map((_, index) => [answers[String(index)]].flat().filter((value) => value !== undefined).map(String)),
    )
    return { behavior: "allow", updatedInput: { ...input, answers: byQuestion } }
  }
}

/** Claude's report on a prompt it was sent (not in the SDK's message types). */
interface Lifecycle {
  readonly type: "command_lifecycle"
  readonly command_uuid: string
  readonly state: "queued" | "started" | "completed" | "cancelled" | "discarded" | "refused" | string
}

interface ClaudeQuestion {
  question: string
  header?: string
  multiSelect?: boolean
  options?: Array<{ label: string; description?: string }>
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────

/** Prompts for a query, one at a time, until closed. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = []
  private waiting: ((result: IteratorResult<SDKUserMessage>) => void) | undefined
  private done = false

  push(message: SDKUserMessage) {
    if (this.done) return
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = undefined
      resolve({ value: message, done: false })
    } else this.queue.push(message)
  }

  close() {
    this.done = true
    this.waiting?.({ value: undefined, done: true })
    this.waiting = undefined
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const message = this.queue.shift()
        if (message) return Promise.resolve({ value: message, done: false })
        if (this.done) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => (this.waiting = resolve))
      },
      return: () => {
        this.close()
        return Promise.resolve({ value: undefined, done: true })
      },
    }
  }
}

/** Set when Mi itself populated `process.env.CLAUDE_CONFIG_DIR` for SDK in-process readers. */
let miConfigDir: string | undefined

/**
 * Where Claude keeps sessions, for the SDK's in-process readers (list, read, fork, title). The `claude` command may
 * choose the directory itself (Omarchy's agent accounts do), so ask the same chooser it uses.
 */
async function useConfigDir() {
  const chooser = Bun.which("omarchy-agent-account-home")
  if (!process.env.CLAUDE_CONFIG_DIR && chooser) {
    try {
      const result = await runCommand([chooser, "claude"], { timeoutMs: 5_000 })
      if (result.code === 0) {
        const dir = result.stdout.trim()
        if (dir && !process.env.CLAUDE_CONFIG_DIR) {
          process.env.CLAUDE_CONFIG_DIR = dir
          miConfigDir = dir
        }
      }
    } catch {}
  }
}

function baseOptions(input: {
  directory: string
  executable: string
  baseEnv?: Readonly<Record<string, string>>
  env?: Readonly<Record<string, string>>
}): Options {
  const env = { ...buildProcessEnv(input.directory, input.baseEnv), ...PRIVACY_ENV, ...(input.env ?? {}) }
  // The `claude` command picks its own config directory (account); Mi's guess for its readers must not override it,
  // while a user-provided CLAUDE_CONFIG_DIR is preserved.
  if (!input.baseEnv && miConfigDir !== undefined && env.CLAUDE_CONFIG_DIR === miConfigDir) delete env.CLAUDE_CONFIG_DIR
  return {
    cwd: input.directory,
    pathToClaudeCodeExecutable: input.executable,
    systemPrompt: { type: "preset", preset: "claude_code" },
    settingSources: ["user", "project", "local"],
    settings: { permissions: { ask: CLAUDE_ASK_TOOLS } },
    env,
  }
}

/**
 * Passes a Mi subagent preset inline (`Options.agents` + `Options.agent`), so built-in, user, and project presets all
 * work identically without writing or symlinking files into `~/.claude/agents`.
 */
export function claudeAgent(agent: StartInput["customAgent"]): Pick<Options, "agent" | "agents"> {
  if (!agent) return {}
  return { agent: agent.name, agents: { [agent.name]: { description: agent.description, prompt: agent.prompt } } }
}

/** Mi's MCP servers as the SDK's; Claude adds them to the servers in its own settings. */
const claudeMcp = (servers: ReadonlyArray<McpServer>): NonNullable<Options["mcpServers"]> =>
  Object.fromEntries(
    servers.map((server) => [
      server.name,
      server.type === "local"
        ? { type: "stdio" as const, command: server.command, args: server.args, env: server.env }
        : { type: "http" as const, url: server.url, headers: server.headers },
    ]),
  )

/** Mi's model ID for "Claude's default" is `default`; the SDK takes no model for it. */
const apiModel = (model: string) => (model === "default" ? undefined : model) as string

async function userMessage(prompt: Prompt): Promise<SDKUserMessage> {
  const images = await Promise.all(
    prompt.files
      .filter((file) => /^image\/(png|jpeg|gif|webp)$/.test(file.mime))
      .map(async (file) => ({
        type: "image" as const,
        source: { type: "base64" as const, media_type: file.mime as "image/png", data: (await readFile(file.path)).toString("base64") },
      })),
  )
  // Other files go by path: Claude reads them with its own tools.
  const others = prompt.files.filter((file) => !/^image\/(png|jpeg|gif|webp)$/.test(file.mime))
  const text = others.length ? `${prompt.text}\n\n${others.map((file) => `@${file.path}`).join("\n")}` : prompt.text
  return {
    type: "user",
    message: { role: "user", content: [...images, { type: "text", text }] },
    parent_tool_use_id: null,
    uuid: crypto.randomUUID(),
  } as SDKUserMessage
}

/** Commands Claude reports that only act on its own terminal UI or its internals: nothing to run through the SDK. */
const UI_ONLY_COMMANDS = new Set(["color", "focus", "heapdump", "__remote-workflow", "workflow-launch-exec", "design-consent", "design-revoke"])

function commandsOf(commands: ReadonlyArray<SlashCommand>, directory?: string): CommandInfo[] {
  const hasBuiltin = commands.some((command) => command.builtin === true)
  const origins = hasBuiltin
    ? discoverSkillOrigins(
        standardSkillSources({
          directory,
          projectDirs: [".agents/skills", ".agent/skills", ".claude/skills"],
          harnessDirs: [".claude/skills"],
        }),
      )
    : undefined
  return commands
    .filter((command) => !UI_ONLY_COMMANDS.has(command.name))
    .map((command) => {
      const mcp = /\(MCP\)$/.test(command.name) || command.name.startsWith("mcp__")
      const skill = !mcp && hasBuiltin && command.builtin !== true
      const skillOrigin = skill ? (origins?.get(command.name) ?? "harness") : undefined
      return {
        name: command.name,
        ...(command.description ? { description: command.description } : {}),
        ...(command.argumentHint ? { hint: command.argumentHint } : {}),
        ...(skill ? { skill: true } : {}),
        ...(skillOrigin ? { skillOrigin } : {}),
        ...(mcp ? { source: "mcp" as const } : {}),
      }
    })
}

function tokens(usage: unknown): TokenUsageInfo {
  return mergeTokens(undefined, usage)
}

function mergeTokens(base: TokenUsageInfo | undefined, usage: unknown): TokenUsageInfo {
  const value = (usage ?? {}) as {
    input_tokens?: number | null
    output_tokens?: number | null
    cache_read_input_tokens?: number | null
    cache_creation_input_tokens?: number | null
  }
  return {
    input: value.input_tokens ?? base?.input ?? 0,
    output: value.output_tokens ?? base?.output ?? 0,
    reasoning: base?.reasoning ?? 0,
    cache: {
      read: value.cache_read_input_tokens ?? base?.cache.read ?? 0,
      write: value.cache_creation_input_tokens ?? base?.cache.write ?? 0,
    },
  }
}

function serverToolResultBlock(block: { content?: unknown; is_error?: boolean }): { content?: unknown; is_error?: boolean } {
  const content = block.content
  const isError =
    Boolean(block.is_error) ||
    Boolean(
      content &&
        typeof content === "object" &&
        !Array.isArray(content) &&
        typeof (content as { type?: unknown }).type === "string" &&
        (content as { type: string }).type.endsWith("_error"),
    )
  if (typeof content === "string") return { content, is_error: isError }
  if (Array.isArray(content)) {
    const hasStandardBlocks = content.some((item) => item && typeof item === "object" && ((item as { type?: string }).type === "text" || (item as { type?: string }).type === "image"))
    if (hasStandardBlocks) return { content, is_error: isError }
    const formatted = content
      .map((item) => {
        if (!item || typeof item !== "object") return String(item ?? "")
        const record = item as { title?: unknown; url?: unknown; text?: unknown }
        if (typeof record.text === "string") return record.text
        if (typeof record.title === "string" && typeof record.url === "string") return `${record.title} (${record.url})`
        if (typeof record.url === "string") return record.url
        return JSON.stringify(item)
      })
      .filter(Boolean)
      .join("\n")
    return { content: formatted, is_error: isError }
  }
  if (content && typeof content === "object") {
    const record = content as { error_code?: unknown; text?: unknown; url?: unknown }
    if (typeof record.error_code === "string") return { content: record.error_code, is_error: isError }
    if (typeof record.text === "string") return { content: record.text, is_error: isError }
    if (typeof record.url === "string") return { content: record.url, is_error: isError }
    return { content: JSON.stringify(content), is_error: isError }
  }
  return { content: "", is_error: isError }
}

const LIMIT_LABELS: Record<string, string> = {
  five_hour: "5-hour limit",
  seven_day: "Weekly limit",
  seven_day_opus: "Weekly Opus limit",
  seven_day_sonnet: "Weekly Sonnet limit",
  overage: "Extra usage",
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir()
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(os.homedir(), value.slice(2))
  return value
}

function claudeConfigDir(runtime: ClaudeRuntime): string {
  if (runtime.configDir) return path.resolve(runtime.configDir())
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim()
  return configured ? path.resolve(expandHome(configured)) : path.join(os.homedir(), ".claude")
}

function claudeProfilePath(configDir: string): string {
  const legacy = path.join(configDir, ".config.json")
  if (existsSync(legacy)) return legacy
  const defaultDir = path.resolve(path.join(os.homedir(), ".claude"))
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim()
  const isExplicitDefault = configured ? path.resolve(expandHome(configured)) === configDir : false
  if (configDir === defaultDir && !isExplicitDefault) return path.join(os.homedir(), ".claude.json")
  return path.join(configDir, ".claude.json")
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function readDarwinKeychainCredentials(configDir: string): Promise<Record<string, unknown>> {
  if (process.platform !== "darwin") return {}
  const services: string[] = []
  if (process.env.CLAUDE_CONFIG_DIR?.trim()) {
    const suffix = createHash("sha256").update(configDir).digest("hex").slice(0, 8)
    services.push(`Claude Code-credentials-${suffix}`)
  }
  services.push("Claude Code-credentials")
  for (const service of services) {
    try {
      const result = await runCommand(["security", "find-generic-password", "-s", service, "-w"], { timeoutMs: 3_000 })
      if (result.code !== 0) continue
      const parsed = JSON.parse(result.stdout.trim())
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {}
  }
  return {}
}

interface ClaudeOAuthCredentials {
  readonly accessToken: string
  readonly refreshToken?: string
  readonly expiresAt: number
  readonly rateLimitTier?: string
  readonly subscriptionType?: string
}

async function readClaudeOAuth(runtime: ClaudeRuntime, configDir: string): Promise<ClaudeOAuthCredentials | undefined> {
  let raw = await readJsonFile(path.join(configDir, ".credentials.json"))
  if (!raw.claudeAiOauth && !runtime.configDir) {
    raw = await readDarwinKeychainCredentials(configDir)
  }
  const login = raw.claudeAiOauth
  if (!login || typeof login !== "object" || Array.isArray(login)) return undefined
  const record = login as Record<string, unknown>
  const accessToken = typeof record.accessToken === "string" ? record.accessToken.trim() : ""
  if (!accessToken) return undefined
  const refreshToken = typeof record.refreshToken === "string" && record.refreshToken.trim() ? record.refreshToken.trim() : undefined
  const expiresAt = finiteNumber(record.expiresAt) ?? 0
  const rateLimitTier = typeof record.rateLimitTier === "string" ? record.rateLimitTier : undefined
  const subscriptionType = typeof record.subscriptionType === "string" ? record.subscriptionType : undefined
  return { accessToken, refreshToken, expiresAt, rateLimitTier, subscriptionType }
}

async function readClaudeProfile(configDir: string): Promise<{ readonly accountUuid?: string; readonly tier?: string }> {
  const profile = await readJsonFile(claudeProfilePath(configDir))
  const account = profile.oauthAccount
  if (!account || typeof account !== "object" || Array.isArray(account)) return {}
  const record = account as Record<string, unknown>
  const accountUuid = typeof record.accountUuid === "string" && record.accountUuid.trim() ? record.accountUuid.trim() : undefined
  const tier =
    (typeof record.userRateLimitTier === "string" && record.userRateLimitTier.trim() ? record.userRateLimitTier.trim() : undefined) ??
    (typeof record.organizationRateLimitTier === "string" && record.organizationRateLimitTier.trim()
      ? record.organizationRateLimitTier.trim()
      : undefined)
  return { accountUuid, tier }
}

async function readClaudePlanMeta(runtime: ClaudeRuntime): Promise<{ readonly tier?: string; readonly subscriptionType?: string }> {
  const configDir = claudeConfigDir(runtime)
  const [oauth, profile] = await Promise.all([readClaudeOAuth(runtime, configDir), readClaudeProfile(configDir)])
  // Prefer the profile's multiplier tier (refreshed on account upgrade) over the token's minted tier.
  const tier = profile.tier && /max_\d+x/i.test(profile.tier) ? profile.tier : oauth?.rateLimitTier ?? profile.tier
  return { tier, subscriptionType: oauth?.subscriptionType }
}

function claudePlanLabel(tier: string | undefined, subscription: string | undefined): string | undefined {
  const base = subscription ? subscription[0]!.toUpperCase() + subscription.slice(1) : ""
  const match = tier?.match(/max_(\d+x)/i)
  if (!match) return base || undefined
  return `${base || "Max"} ${match[1]}`
}

function parsePercent(value: unknown): number | undefined {
  if (typeof value === "string") return finiteNumber(value.replace(/%$/, ""))
  return finiteNumber(value)
}

function scopedWindowTitle(kind: string): string {
  const text = kind.toLowerCase()
  if (text.includes("month")) return "Monthly"
  if (text.includes("week") || text.includes("day")) return "Weekly"
  if (text.includes("hour") || text.includes("session")) return "Session"
  return ""
}

/**
 * Parses Anthropic's `/api/oauth/usage` response into Mi `UsageWindow`s.
 * Utilization and percent values from this endpoint are already 0–100 percentages (e.g. `0.6` is 0.6%, not 60%).
 */
export function parseClaudeUsageLimits(payload: unknown): UsageWindow[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return []
  const body = payload as Record<string, unknown>
  const windows: UsageWindow[] = []

  const addBucket = (key: string, id: string, label: string) => {
    const bucket = body[key]
    if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return
    const record = bucket as Record<string, unknown>
    const pct = parsePercent(record.utilization)
    if (pct === undefined || pct < 0) return
    const resetsAt = parseResetAt(record.resets_at)
    windows.push({ id, label, usedPercent: clampPercent(pct), ...(resetsAt !== undefined ? { resetsAt } : {}) })
  }

  // `seven_day` is the account's weekly limit; `seven_day_oauth_apps` is a side bucket intentionally excluded.
  addBucket("five_hour", "five_hour", LIMIT_LABELS.five_hour!)
  addBucket("seven_day", "seven_day", LIMIT_LABELS.seven_day!)

  let scopedCount = 0
  if (Array.isArray(body.limits)) {
    const seen = new Set<string>()
    for (const entry of body.limits) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
      const record = entry as Record<string, unknown>
      const scope =
        record.scope && typeof record.scope === "object" && !Array.isArray(record.scope)
          ? (record.scope as Record<string, unknown>)
          : undefined
      const model =
        scope?.model && typeof scope.model === "object" && !Array.isArray(scope.model)
          ? (scope.model as Record<string, unknown>)
          : undefined
      if (!model) continue
      const name = String(model.display_name || model.id || "").trim()
      const kind = String(record.kind || "").trim()
      const dedupKey = `${name}\0${kind}`
      if (!name || seen.has(dedupKey)) continue
      const pct = parsePercent(record.percent)
      if (pct === undefined || pct < 0) continue
      seen.add(dedupKey)
      const span = scopedWindowTitle(kind)
      const label = span ? `${name} ${span}` : name
      const modelKey = String(model.id || name)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "_")
      const id = kind ? `scoped:${modelKey}:${kind}` : `scoped:${modelKey}`
      const resetsAt = parseResetAt(record.resets_at)
      windows.push({ id, label, usedPercent: clampPercent(pct), ...(resetsAt !== undefined ? { resetsAt } : {}) })
      scopedCount++
    }
  }

  // Fall back to legacy model-scoped buckets only when `limits` carries none.
  if (scopedCount === 0) {
    addBucket("seven_day_opus", "seven_day_opus", LIMIT_LABELS.seven_day_opus!)
    addBucket("seven_day_sonnet", "seven_day_sonnet", LIMIT_LABELS.seven_day_sonnet!)
  }

  return windows
}

function limitWindows(info: Extract<SDKMessage, { type: "rate_limit_event" }>["rate_limit_info"]): UsageWindow[] {
  if (!info.rateLimitType || info.utilization === undefined) return []
  return [
    {
      id: info.rateLimitType,
      label: LIMIT_LABELS[info.rateLimitType] ?? info.rateLimitType.replaceAll("_", " "),
      usedPercent: Math.round(info.utilization <= 1 ? info.utilization * 100 : info.utilization),
      ...(info.resetsAt ? { resetsAt: info.resetsAt * (info.resetsAt < 1e12 ? 1000 : 1) } : {}),
    },
  ]
}

function assistantError(error: string) {
  switch (error) {
    case "authentication_failed":
      return "Claude Code is not signed in. Run `claude` and sign in."
    case "rate_limit":
      return "Claude's usage limit is reached."
    case "overloaded":
      return "Claude is overloaded."
    case "billing_error":
      return "Claude reported a billing problem."
    default:
      return error.replaceAll("_", " ")
  }
}

/** Claude's stored transcript as Mi messages. */
function nativeMessages(messages: Awaited<ReturnType<typeof getSessionMessages>>): NativeMessage[] {
  const out: NativeMessage[] = []
  const calls = new Map<string, NativeMessage["tools"] extends ReadonlyArray<infer T> | undefined ? T : never>()
  for (const entry of messages) {
    if (entry.parent_tool_use_id) continue
    const message = entry.message as { role?: string; content?: unknown; model?: string }
    const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content : []
    if (entry.type === "user") {
      const results = content.filter((block: { type?: string }) => block && typeof block === "object" && block.type === "tool_result")
      for (const block of results as Array<{ tool_use_id: string; content: unknown; is_error?: boolean }>) {
        const call = calls.get(block.tool_use_id)
        if (!call) continue
        const result = claudeToolResult(call, block as never, undefined)
        Object.assign(call, { output: result.output, ...(result.error ? { error: result.error } : {}), ...(result.metadata ? { metadata: result.metadata } : {}) })
      }
      const text = content
        .filter((block: { type?: string }) => block && typeof block === "object" && block.type === "text")
        .map((block: { text?: string }) => block.text ?? "")
        .join("\n")
      if (text) out.push({ id: entry.uuid, role: "user", time: 0, text })
      continue
    }
    if (entry.type !== "assistant") continue
    const text = content.filter((block: { type?: string }) => block && typeof block === "object" && block.type === "text").map((block: { text?: string }) => block.text ?? "").join("")
    const reasoning = content
      .filter((block: { type?: string }) => block && typeof block === "object" && block.type === "thinking")
      .map((block: { thinking?: string }) => block.thinking ?? "")
      .join("")
    const tools = content
      .filter((block: { type?: string }) => block && typeof block === "object" && (block.type === "tool_use" || block.type === "server_tool_use" || block.type === "mcp_tool_use"))
      .map((block: { id: string; name: string; input?: Record<string, unknown> }) => {
        const call = { ...claudeTool(block.id, block.name, block.input ?? {}) }
        calls.set(block.id, call)
        return call
      })
    for (const block of content as Array<{ type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }>) {
      if (!block || typeof block !== "object" || typeof block.type !== "string" || !block.type.endsWith("_tool_result") || typeof block.tool_use_id !== "string") continue
      const call = calls.get(block.tool_use_id)
      if (!call) continue
      const result = claudeToolResult(call, serverToolResultBlock(block), undefined)
      Object.assign(call, { output: result.output, ...(result.error ? { error: result.error } : {}), ...(result.metadata ? { metadata: result.metadata } : {}) })
    }
    out.push({
      id: entry.uuid,
      role: "assistant",
      time: 0,
      ...(text ? { text } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(tools.length ? { tools } : {}),
      ...(message.model ? { model: message.model } : {}),
    })
  }
  return out
}

interface StreamBlock {
  readonly id: string
  readonly type: "text" | "thinking"
  text: string
  done?: boolean
}

interface ClaudeSubagent {
  readonly key: string
  taskId?: string
  toolUseId?: string
  parentKey?: string
  backgrounded: boolean
  done: boolean
  messageId?: string
  lastTokens?: TokenUsageInfo
  blocks: Map<number, StreamBlock>
  tools: Map<string, ToolCall>
}

const textField = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined)

/** Claude's Task/Agent tool_result when the subagent was launched in the background. */
function isAsyncAgentResult(structured: unknown): boolean {
  if (!structured || typeof structured !== "object" || Array.isArray(structured)) return false
  const record = structured as Record<string, unknown>
  return record.isAsync === true || record.status === "async_launched"
}

