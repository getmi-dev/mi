// Kiro CLI through `kiro-cli acp --agent-engine=v3 --auth-method=cli`: one unmodified kiro-cli process per Mi
// session, using the user's own `kiro-cli login` (or `KIRO_API_KEY`). Kiro keeps its own instructions, agents, hooks
// and MCP servers; Mi adds its MCP servers and nothing to the prompt. Mi never passes `--trust-all-tools` / `-a`,
// keeps Kiro's `autopilot` config option `"off"`, and only ever picks single-use permission options (`allow_once` /
// `reject_once`) so every action passes through Mi's rules.
//
// Kiro V3 specifics (from Kiro 2.27–3.13 & T3 Code): `--agent` is v2-only so custom agents are skipped with a notice;
// status checks `kiro-cli whoami --format json` first so signed-out probes never launch a browser login; `model` may
// arrive late via `config_option_update` and `effortLevel` appears only while a model with effort runs; steering uses
// `_session/steer` (text-only) with `steering_injected` info updates and strips Kiro's `[STEERING steer-…]` suffix;
// compaction uses `_kiro/session/compact` when advertised in `agentCapabilities._meta.kiro.extensionMethods`; internal
// `fetch_cloud_config` calls are hidden; subagents arrive as `invoke_sub_agent` (`_meta.kiro.agentSubtaskId`); and
// legacy/custom `_kiro.dev/*` notifications (metadata, compaction status, commands) are translated into Mi events.
import type {
  ClientApp,
  PromptResponse,
  RequestPermissionRequest,
  SessionConfigOption,
  SessionNotification,
} from "@agentclientprotocol/sdk"
import type { CommandInfo, DriverEvent, DriverHost, DriverSession, HarnessStatus, ModelInfo, Prompt, StartInput, ToolCall } from "../driver"
import {
  AcpDriver,
  AcpSession,
  PROBE_TIMEOUT_MS,
  flatOptions,
  isEffortOption,
  message,
  withTimeout,
  type AcpRuntime,
  type ToolUpdate,
} from "./acp"
import { acpToolResult, kindTool, namedTool, pick, record, taskTool, toolCall, type AcpToolState } from "./acp-tools"
import { isRecord, runCommand, type CommandOutput } from "./driver-base"

const SIGN_IN = "Kiro is not signed in. Run `kiro-cli login` (or set KIRO_API_KEY), then try again."
const KIRO_ACP_ARGS = ["acp", "--agent-engine=v3", "--auth-method=cli"] as const
const KIRO_AUTOPILOT_CONFIG_ID = "autopilot"
const KIRO_MODEL_CONFIG_ID = "model"
const KIRO_COMPACT_METHOD = "_kiro/session/compact"
const KIRO_STEER_METHOD = "_session/steer"
const KIRO_CLOUD_CONFIG_TOOL_ID = "fetch_cloud_config"
const KIRO_STEERING_NOTE = "[STEERING steer-"
const DEFAULT_CONTEXT_WINDOW = 200_000
const CLI_PROBE_TIMEOUT_MS = 10_000

const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const
const CLAUDE_4_6_EFFORT_LEVELS = ["low", "medium", "high", "max"] as const

/** Known reasoning effort levels per Kiro model ID (`chat --list-models` omits effort levels). */
const KIRO_MODEL_EFFORT: Readonly<Record<string, { readonly levels: ReadonlyArray<string>; readonly defaultLevel: string }>> = {
  "claude-opus-4.7": { levels: CLAUDE_EFFORT_LEVELS, defaultLevel: "xhigh" },
  "claude-opus-4.6": { levels: CLAUDE_4_6_EFFORT_LEVELS, defaultLevel: "high" },
  "claude-sonnet-4.6": { levels: CLAUDE_4_6_EFFORT_LEVELS, defaultLevel: "high" },
}

const BASH_TOOLS = new Set(["execute_bash", "shell", "bash"])
const READ_TOOLS = new Set(["fs_read", "read_file", "read"])
const WRITE_TOOLS = new Set(["fs_write", "write_file", "str_replace", "file_edit", "edit"])
const GREP_TOOLS = new Set(["grep", "grep_search", "rg"])
const GLOB_TOOLS = new Set(["glob", "find_files"])
const FETCH_TOOLS = new Set(["web_fetch", "webfetch"])
const SEARCH_TOOLS = new Set(["web_search", "websearch"])
const COMMAND_KEYS = ["command", "CommandLine", "command_line", "commandLine", "cmd"]
const PATH_KEYS = ["path", "file_path", "target_file", "TargetFile", "AbsolutePath", "absolute_path", "Path", "File"]

/** How Mi runs and probes Kiro; tests can supply a scripted ACP agent and/or fake CLI runner. */
export interface KiroRuntime extends AcpRuntime {
  readonly run?: (args: ReadonlyArray<string>, options?: { readonly env?: Record<string, string>; readonly timeoutMs?: number }) => Promise<CommandOutput>
  readonly env?: () => Record<string, string | undefined>
}

const RUNTIME: KiroRuntime = { executable: () => Bun.which("kiro-cli") ?? undefined }

export class KiroDriver extends AcpDriver<KiroRuntime> {
  readonly id = "kiro"
  readonly name = "Kiro"
  readonly binary = "kiro-cli"
  readonly signIn = SIGN_IN
  protected override readonly projectSkillDirs = [".agents/skills", ".kiro/skills"]
  protected override readonly homeSkillDirs = [".kiro/skills"]
  private signedIn = false

  constructor(runtime: KiroRuntime = RUNTIME) {
    super(runtime)
  }

  args() {
    return [...KIRO_ACP_ARGS]
  }

  mapTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
    return kiroTool(state, mcpServers)
  }

  /** Kiro uses `-32000` for model unavailability as well as auth; only treat real sign-in failures as signed-out. */
  override isSignInError(error: unknown) {
    const value = error as { code?: number; message?: string }
    const text = value?.message ?? ""
    if (/model.*not available|select a different model/i.test(text)) return false
    if (value?.code === -32000) return !text.trim() || /auth|sign.?in|log.?in|credential|token|unauthori|unauthenticat/i.test(text)
    return /not (?:logged|signed) in|kiro-cli login|authentication required|unauthenticated/i.test(text)
  }

  override clientCapabilities(input: { session: boolean }) {
    return input.session
      ? { elicitation: { form: {} }, _meta: { kiro: { hooks: { enabled: true, v2: true } } } }
      : {}
  }

  protected override signedInNow() {
    this.signedIn = true
  }

  protected override signedOut() {
    this.signedIn = false
  }

  private async checkCliAuth(): Promise<boolean> {
    if (this.signedIn || !this.usesCliProbe()) return true
    const whoami = await this.execCli(["whoami", "--format", "json"]).catch(() => undefined)
    const auth = parseKiroWhoami(whoami, this.probeEnv())
    if (auth.status === "unauthenticated") {
      this.signedIn = false
      return false
    }
    if (auth.status === "authenticated") this.signedIn = true
    return true
  }

  override async ensureReady() {
    if (!(await this.checkCliAuth())) throw new Error(SIGN_IN)
  }

  protected override canList(): Promise<boolean> {
    return this.checkCliAuth()
  }

  protected override async probe(executable?: string): Promise<HarnessStatus> {
    if (!this.usesCliProbe()) return this.probeAcp()
    const [versionOut, whoamiOut] = await Promise.all([
      this.execCli(["--version"], executable).catch(() => undefined),
      this.execCli(["whoami", "--format", "json"], executable).catch(() => undefined),
    ])
    const version = versionOut?.code === 0 ? parseKiroVersion(versionOut.stdout) : undefined
    const auth = parseKiroWhoami(whoamiOut, this.probeEnv())
    if (auth.status === "unauthenticated") {
      this.signedOut()
      return {
        installed: true,
        signedIn: false,
        ...(version ? { version } : {}),
        models: [],
        problem: this.signIn,
        checkedAt: Date.now(),
      }
    }
    if (auth.status === "authenticated") {
      this.signedInNow()
      const listedOut = await this.execCli(["chat", "--list-models", "--format", "json"], executable).catch(() => undefined)
      const listed = parseKiroModels(listedOut)
      if (listed) {
        return {
          installed: true,
          signedIn: true,
          ...(version ? { version } : {}),
          ...(auth.account ? { account: auth.account } : {}),
          models: listed.models,
          ...(listed.defaultModel ? { defaultModel: listed.defaultModel } : {}),
          checkedAt: Date.now(),
        }
      }
      if (this.runtime.connect) return this.probeAcp(version, auth.account)
      return {
        installed: true,
        signedIn: true,
        ...(version ? { version } : {}),
        ...(auth.account ? { account: auth.account } : {}),
        models: [],
        checkedAt: Date.now(),
      }
    }
    if (this.runtime.connect) return this.probeAcp(version)
    return {
      installed: true,
      ...(version ? { version } : {}),
      models: [],
      problem: "Could not confirm Kiro sign-in. Run `kiro-cli whoami` to check.",
      checkedAt: Date.now(),
    }
  }

  async fork(input: { directory: string; id: string }) {
    await this.ensureReady()
    return this.withAgent(input.directory, true, async (agent, init) => {
      await withTimeout(this.authenticate(agent, init), PROBE_TIMEOUT_MS, "Kiro authenticate timed out")
      const forked = await withTimeout(
        (agent.request as (method: string, params: unknown) => Promise<{ sessionId: string }>)("session/fork", {
          sessionId: input.id,
          cwd: input.directory,
          mcpServers: [],
        }),
        PROBE_TIMEOUT_MS,
        "Kiro session/fork timed out",
      )
      return forked.sessionId
    })
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new KiroSession(input, host, this)
  }

  private usesCliProbe() {
    return Boolean(this.runtime.run) || !this.runtime.connect
  }

  private probeEnv(): Record<string, string> {
    const raw = this.runtime.env ? this.runtime.env() : process.env
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(raw)) {
      if (value !== undefined && key !== "DISPLAY" && key !== "WAYLAND_DISPLAY" && key !== "BROWSER") env[key] = value
    }
    env.DO_NOT_TRACK = "1"
    return env
  }

  private execCli(args: ReadonlyArray<string>, executable?: string): Promise<CommandOutput> {
    const env = this.probeEnv()
    if (this.runtime.run) return this.runtime.run(args, { env, timeoutMs: CLI_PROBE_TIMEOUT_MS })
    const bin = executable ?? this.runtime.executable() ?? this.binary
    return runCommand([bin, ...args], { env, timeoutMs: CLI_PROBE_TIMEOUT_MS })
  }

  /** ACP probe fallback (used by scripted ACP runtimes or when `--list-models` is unavailable). */
  private async probeAcp(fallbackVersion?: string, account?: string): Promise<HarnessStatus> {
    const status = await super.probe()
    return {
      ...status,
      ...(!status.version && fallbackVersion ? { version: fallbackVersion } : {}),
      ...(status.signedIn && account ? { account } : {}),
    }
  }
}

// ── Session ──────────────────────────────────────────────────────────────────────────────────

interface TextPartTracker {
  active?: string
  flushed?: { id: string; tail: string }
  heldCount: number
}

function trackTextHost(host: DriverHost, tracker: TextPartTracker): DriverHost {
  return {
    ...host,
    emit(event: DriverEvent) {
      if (event.type === "text.delta") {
        tracker.active = event.id
      } else if (event.type === "text.done") {
        if (tracker.active === event.id) tracker.active = undefined
        if (tracker.flushed?.id === event.id) {
          const tail = tracker.flushed.tail
          tracker.flushed = undefined
          host.emit({ ...event, text: event.text + tail })
          return
        }
      }
      host.emit(event)
    },
  }
}

class KiroSession extends AcpSession<KiroDriver> {
  protected override readonly reopen = "load"
  protected override readonly steers = false
  protected override readonly buildMode = "default"
  private readonly cloudConfigTools = new Set<string>()
  /** Pending `_session/steer` message IDs -> Mi prompt IDs awaiting `steering_injected`. */
  private readonly kiroSteers = new Map<string, string>()
  /** Active `[STEERING steer-…]` suffix stripper state after a steer is injected. */
  private steeringNote: { held: string; inNote: boolean } | undefined
  /** Tracks the active text part so held steering-prefix bytes flush before closing it. */
  private readonly textTracker: TextPartTracker
  /** Incremented whenever `config_option_update` arrives so stale `set_config_option` responses don't clobber it. */
  private configVersion = 0
  private lastContextWindow: number | undefined

  constructor(input: StartInput, host: DriverHost, driver: KiroDriver) {
    const tracker: TextPartTracker = { heldCount: 0 }
    super(input, trackTextHost(host, tracker), driver)
    this.textTracker = tracker
  }

  /** Steers a running turn via `_session/steer` for text-only prompts; falls back to Mi's queue otherwise. */
  override async prompt(prompt: Prompt) {
    if (this.closed) throw new Error("Session is closed")
    if (this.running) {
      if (prompt.files.length === 0 && prompt.text.trim() && this.link && this.nativeId) {
        const steered = await this.steerTurn(prompt)
        if (steered) return
      }
      this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
      return
    }
    await super.prompt(prompt)
  }

  /** Uses Kiro's `_kiro/session/compact` extension when advertised; otherwise falls back to slash command compaction. */
  override async compact(id: string) {
    if (this.closed) throw new Error("Session is closed")
    if (this.running) throw new Error(`${this.name} is busy`)
    await this.ensure()
    if (this.closed) throw new Error("Session is closed")
    if (this.running) throw new Error(`${this.name} is busy`)
    if (!this.link || !this.nativeId || !this.hasExtension(KIRO_COMPACT_METHOD)) {
      await super.compact(id)
      return
    }
    await this.flushSettings()
    if (this.closed) throw new Error("Session is closed")
    if (this.running) throw new Error(`${this.name} is busy`)
    const link = this.link
    const sessionId = this.nativeId
    if (!link || !sessionId) throw new Error(`${this.name} is not connected`)
    this.beginTurn(id)
    this.host.emit({ type: "compaction", status: "started" })
    this.open++
    let stopReason: PromptResponse["stopReason"] | undefined
    try {
      const result = await (link.connection.agent.request as (method: string, params: unknown) => Promise<unknown>)(
        KIRO_COMPACT_METHOD,
        { sessionId },
      )
      if (this.link !== link) return
      if (record(result).success === true) {
        this.host.emit({ type: "compaction", status: "completed" })
        stopReason = "end_turn"
      } else {
        this.host.emit({ type: "compaction", status: "failed" })
        this.failure = "Kiro could not compact the conversation"
      }
    } catch (error) {
      if (this.link !== link) return
      this.host.emit({ type: "compaction", status: "failed" })
      this.failure = this.driver.problemOf(error)
    } finally {
      if (this.link === link) {
        this.open = Math.max(0, this.open - 1)
        if (this.open === 0 && this.running && !this.interrupting) this.finishTurn(stopReason)
      }
    }
  }

  override async interrupt() {
    if (this.running) {
      for (const child of this.subagents.values()) {
        if (!child.acp && child.running) this.finishSubagent(child, { outcome: "interrupted" })
      }
    }
    await super.interrupt()
  }

  protected override closeParts() {
    this.flushSteeringHeld(true)
    super.closeParts()
  }

  protected override finishTurn(stopReason: PromptResponse["stopReason"] | undefined) {
    for (const promptId of this.kiroSteers.values()) this.host.emit({ type: "prompt.dropped", promptId })
    this.kiroSteers.clear()
    if (!this.running) this.steeringNote = undefined
    super.finishTurn(stopReason)
    this.steeringNote = undefined
  }

  protected override reset() {
    this.cloudConfigTools.clear()
    this.kiroSteers.clear()
    this.steeringNote = undefined
    this.textTracker.active = undefined
    this.textTracker.flushed = undefined
    this.configVersion = 0
    this.lastContextWindow = undefined
  }

  /** Flushes any buffered partial `[STEERING steer-` prefix back into the active text part before clearing state. */
  private flushSteeringHeld(closingPart: boolean) {
    const held = this.steeringNote?.held
    this.steeringNote = undefined
    if (!held) return
    const activeId = this.textTracker.active
    if (activeId) {
      this.host.emit({ type: "text.delta", id: activeId, delta: held })
      this.textTracker.flushed = { id: activeId, tail: (this.textTracker.flushed?.id === activeId ? this.textTracker.flushed.tail : "") + held }
    } else if (closingPart) {
      const id = `${this.nativeId ?? "kiro"}:steering-${++this.textTracker.heldCount}`
      this.host.emit({ type: "text.delta", id, delta: held })
      this.host.emit({ type: "text.done", id, text: held })
    }
  }

  protected override async applySettings() {
    const agent = this.link!.connection.agent
    const sessionId = this.nativeId!
    const setOption = async (configId: string, value: string) => {
      const before = this.configVersion
      const response = await agent.request("session/set_config_option", { sessionId, configId, value })
      if (this.configVersion === before && response.configOptions.length > 0) this.config = response.configOptions
    }

    // Never leave Kiro's autopilot on: every tool call must ask permission through Mi's rules.
    const autopilot = this.config.find((option) => option.id === KIRO_AUTOPILOT_CONFIG_ID)
    if (autopilot?.type === "select" && autopilot.currentValue !== "off" && flatOptions(autopilot.options).some((option) => option.value === "off")) {
      await setOption(autopilot.id, "off")
    }

    // Model: Kiro V3 may advertise `model` after `session/new`, so write `model` even before it appears.
    if (this.model !== "default") {
      const modelOpt = this.config.find((option) => option.id === KIRO_MODEL_CONFIG_ID || option.category === "model")
      if (modelOpt?.type === "select") {
        if (modelOpt.currentValue !== this.model) await setOption(modelOpt.id, this.model)
      } else if (this.modelState) {
        if (this.modelState.availableModels.some((item) => item.modelId === this.model) && this.modelState.currentModelId !== this.model) {
          await (agent.request as (method: string, params: unknown) => Promise<unknown>)("session/set_model", { sessionId, modelId: this.model })
          this.modelState = { ...this.modelState, currentModelId: this.model }
        }
      } else {
        await setOption(KIRO_MODEL_CONFIG_ID, this.model).catch((error) => {
          this.host.log("Kiro model setting deferred", { model: this.model, error: message(error) })
        })
      }
    }

    // Effort: Kiro names its reasoning effort config option `effortLevel`.
    const effort = this.config.find(isEffortOption)
    if (effort?.type === "select" && this.variant && effort.currentValue !== this.variant && flatOptions(effort.options).some((option) => option.value === this.variant)) {
      await setOption(effort.id, this.variant)
    }

    // Mode: build maps to `default` / `kiro_default`; plan maps to `plan`.
    const modeTargets = this.agent === "plan" ? ["plan"] : [this.buildMode, "kiro_default"]
    if (this.modes) {
      const target = this.modes.availableModes.find((item) => modeTargets.includes(item.id) || modeTargets.includes(item.id.slice(item.id.lastIndexOf("#") + 1)))?.id
      if (target && this.modes.currentModeId !== target) {
        await agent.request("session/set_mode", { sessionId, modeId: target })
        this.modes = { ...this.modes, currentModeId: target }
      }
    } else {
      const modeOpt = this.config.find((option) => option.id === "mode" || option.category === "mode")
      if (modeOpt?.type === "select") {
        const target = flatOptions(modeOpt.options).find((option) => modeTargets.includes(option.value))?.value
        if (target && modeOpt.currentValue !== target) await setOption(modeOpt.id, target)
      }
    }
  }

  protected override extend(app: ClientApp, current: () => boolean) {
    return app.onNotification("*", ({ method, params }) => {
      if (current()) this.handleKiroNotification(method, params)
    })
  }

  protected override normalize(notification: SessionNotification): SessionNotification {
    if (notification.sessionId !== this.nativeId) return notification
    const update = notification.update
    const kiro = record(record((update as { _meta?: unknown })._meta).kiro)

    if (update.sessionUpdate === "usage_update" && typeof update.size === "number" && update.size > 0) {
      this.lastContextWindow = update.size
    } else if (update.sessionUpdate === "config_option_update") {
      this.configVersion++
      this.syncLateConfig(update.configOptions)
    } else if (update.sessionUpdate === "session_info_update") {
      const kind = typeof kiro.kind === "string" ? kiro.kind : undefined
      if (kind === "steering_injected") {
        const messageId = typeof kiro.messageId === "string" ? kiro.messageId : undefined
        if (messageId) {
          const promptId = this.kiroSteers.get(messageId)
          if (promptId) {
            this.kiroSteers.delete(messageId)
            this.host.emit({ type: "prompt.delivered", promptId })
          }
        }
        this.steeringNote = { held: "", inNote: false }
      } else if (kind === "steering_cleared") {
        const held = this.steeringNote?.held
        this.steeringNote = undefined
        if (held) {
          if (update.title) this.host.emit({ type: "title", title: update.title })
          return { ...notification, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: held } } }
        }
      }
    }

    // Route child frames from `invoke_sub_agent` to their subagent session.
    const subtaskId = typeof kiro.agentSubtaskId === "string" ? kiro.agentSubtaskId : undefined
    if (subtaskId && kiro.kind !== "agent-subtask" && this.subagents.has(subtaskId)) {
      return { ...notification, sessionId: subtaskId }
    }

    // Strip Kiro's trailing `[STEERING steer-…: …]` note from streamed text after an injected steer.
    if (this.steeringNote && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      const visible = stripSteeringNoteChunk(this.steeringNote, update.content.text)
      return { ...notification, update: { ...update, content: { ...update.content, text: visible } } }
    }
    return notification
  }

  /** Hides Kiro's internal Identity Center `fetch_cloud_config` calls from the transcript. */
  protected override routeTool(update: ToolUpdate) {
    const kiro = record(record((update as { _meta?: unknown })._meta).kiro)
    if (kiro.toolId === KIRO_CLOUD_CONFIG_TOOL_ID) this.cloudConfigTools.add(update.toolCallId)
    else if (!this.cloudConfigTools.has(update.toolCallId)) return false
    if (update.status === "completed" || update.status === "failed") this.cloudConfigTools.delete(update.toolCallId)
    return true
  }

  /** Projects Kiro's `invoke_sub_agent` tool calls as Mi subagents. */
  protected override toolChanged(state: AcpToolState, _mapped: ToolCall, finished: boolean) {
    const kiro = record(record(state._meta).kiro)
    if (kiro.kind !== "agent-subtask" || typeof kiro.agentSubtaskId !== "string" || !kiro.agentSubtaskId) return
    const id = kiro.agentSubtaskId
    const input = record(state.rawInput)
    let child = this.subagents.get(id)
    if (!child) {
      const prompt = pick(input, ["prompt"])
      const agentName = pick(input, ["name", "agent"]) ?? "Kiro"
      const title = pick(input, ["description", "name"]) ?? state.title
      child = this.addSubagent({ id, acp: false, canCancel: false, running: true, ...(prompt ? { prompt } : {}) })
      this.host.emit({
        type: "subagent.started",
        id,
        toolCallId: state.toolCallId,
        agent: agentName,
        ...(title ? { title } : {}),
        ...(prompt ? { prompt } : {}),
      })
    }
    if (!finished) return
    const result = acpToolResult(state)
    this.finishSubagent(child, {
      outcome: result.error ? "failed" : "succeeded",
      ...(result.output ? { summary: result.output } : {}),
      ...(result.error ? { error: result.error } : {}),
    })
  }

  /** Merges Kiro's request-level `_meta` (`turn_approval`, `consent`, `toolId`) and `subject.command` for permission rules. */
  protected override knownTool(params: RequestPermissionRequest): AcpToolState | undefined {
    const base = super.knownTool(params)
    const baseMeta = record(base?._meta)
    const reqMeta = record((params as { _meta?: unknown })._meta)
    const subject = record((params as { subject?: unknown }).subject)
    const hasMeta = Object.keys(reqMeta).length > 0
    const baseKiro = record(baseMeta.kiro)
    const reqKiro = record(reqMeta.kiro)
    const hasKiro = Object.keys(baseKiro).length > 0 || Object.keys(reqKiro).length > 0
    const mergedMeta = hasMeta
      ? { ...baseMeta, ...reqMeta, ...(hasKiro ? { kiro: { ...baseKiro, ...reqKiro } } : {}) }
      : base?._meta
    const subjectCommand = subject.type === "command" && typeof subject.command === "string" && subject.command.trim() ? subject.command : undefined
    const mergedInput = subjectCommand ? { ...record(base?.rawInput), command: subjectCommand } : base?.rawInput
    if (!base && !hasMeta && !subjectCommand) return undefined
    return {
      ...base,
      toolCallId: params.toolCall.toolCallId,
      ...(mergedMeta ? { _meta: mergedMeta } : {}),
      ...(mergedInput !== undefined ? { rawInput: mergedInput } : {}),
    }
  }

  private hasExtension(method: string) {
    const methods = record(record(this.init?.agentCapabilities?._meta).kiro).extensionMethods
    return Array.isArray(methods) && methods.includes(method)
  }

  private async steerTurn(prompt: Prompt): Promise<boolean> {
    const link = this.link
    const sessionId = this.nativeId
    if (!link || !sessionId) return false
    try {
      const result = await (link.connection.agent.request as (method: string, params: unknown) => Promise<unknown>)(
        KIRO_STEER_METHOD,
        { sessionId, message: prompt.text },
      )
      const data = record(result)
      if (data.queued === true && typeof data.messageId === "string" && data.messageId) {
        this.kiroSteers.set(data.messageId, prompt.id)
        return true
      }
      return false
    } catch {
      return false
    }
  }

  private syncLateConfig(options: ReadonlyArray<SessionConfigOption>) {
    if (!this.link || !this.nativeId) return
    const updates: Array<{ configId: string; value: string }> = []
    const autopilot = options.find((option) => option.id === KIRO_AUTOPILOT_CONFIG_ID)
    if (autopilot?.type === "select" && autopilot.currentValue !== "off" && flatOptions(autopilot.options).some((option) => option.value === "off")) {
      updates.push({ configId: autopilot.id, value: "off" })
    }
    if (this.model !== "default") {
      const modelOpt = options.find((option) => option.id === KIRO_MODEL_CONFIG_ID || option.category === "model")
      if (
        modelOpt?.type === "select" &&
        modelOpt.currentValue !== this.model &&
        flatOptions(modelOpt.options).some((option) => option.value === this.model)
      ) {
        updates.push({ configId: modelOpt.id, value: this.model })
      }
    }
    const effort = options.find(isEffortOption)
    if (
      effort?.type === "select" &&
      this.variant &&
      effort.currentValue !== this.variant &&
      flatOptions(effort.options).some((option) => option.value === this.variant)
    ) {
      updates.push({ configId: effort.id, value: this.variant })
    }
    if (updates.length === 0) return
    const link = this.link
    const sessionId = this.nativeId
    const version = this.configVersion
    void (async () => {
      for (const { configId, value } of updates) {
        if (this.link !== link || this.configVersion !== version) return
        try {
          const response = await link.connection.agent.request("session/set_config_option", { sessionId, configId, value })
          if (this.link === link && this.configVersion === version && response.configOptions.length > 0) {
            this.config = response.configOptions
          }
        } catch (error) {
          this.host.log("Kiro config update failed", { configId, value, error: message(error) })
        }
      }
    })()
  }

  private handleKiroNotification(method: string, params: unknown) {
    const normalized = method.replace(/^_/, "")
    const data = record(params)
    if (typeof data.sessionId === "string" && this.nativeId && data.sessionId !== this.nativeId) return

    switch (normalized) {
      case "kiro.dev/metadata": {
        const windowSize = finitePositive(data.contextWindow) ?? finitePositive(data.maxTokens) ?? this.lastContextWindow
        const usedTokens = finiteNonNegative(data.usedTokens) ?? finiteNonNegative(data.inputTokens)
        const outputTokens = finiteNonNegative(data.outputTokens) ?? 0
        const cost = finitePositive(data.cost)
        if (usedTokens !== undefined) {
          if (windowSize) this.lastContextWindow = windowSize
          this.host.emit({
            type: "usage",
            context: { input: usedTokens, output: outputTokens, reasoning: 0, cache: { read: 0, write: 0 } },
            ...(windowSize ? { contextWindow: windowSize } : {}),
            ...(cost !== undefined ? { cost } : {}),
          })
          return
        }
        const pct = finiteNonNegative(data.contextUsagePercentage)
        if (pct !== undefined) {
          const contextWindow = windowSize ?? DEFAULT_CONTEXT_WINDOW
          this.host.emit({
            type: "usage",
            context: { input: Math.round((Math.min(100, pct) / 100) * contextWindow), output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            contextWindow,
            ...(cost !== undefined ? { cost } : {}),
          })
        }
        return
      }
      case "kiro.dev/compaction/status": {
        const raw = typeof data.status === "string" ? data.status.toLowerCase() : ""
        const summary = pick(data, ["summary", "message", "error"])
        const auto = typeof data.auto === "boolean" ? data.auto : true
        if (raw === "started" || raw === "in_progress" || raw === "running") {
          this.host.emit({ type: "compaction", status: "started", auto })
        } else if (raw === "completed" || raw === "complete" || raw === "succeeded" || raw === "done") {
          this.host.emit({ type: "compaction", status: "completed", auto, ...(summary ? { summary } : {}) })
        } else if (raw === "failed" || raw === "error") {
          this.host.emit({ type: "compaction", status: "failed", auto, ...(summary ? { summary } : {}) })
        }
        return
      }
      case "kiro.dev/commands/options": {
        const rawList = Array.isArray(data.commands) ? data.commands : Array.isArray(data.options) ? data.options : []
        const commands: CommandInfo[] = rawList.flatMap((entry) => {
          const item = record(entry)
          const name = pick(item, ["name", "command", "id"])?.replace(/^\//, "")
          if (!name) return []
          const description = pick(item, ["description", "label"])
          const hint = pick(item, ["hint", "usage"])
          return [{ name, ...(description ? { description } : {}), ...(hint ? { hint } : {}) }]
        })
        if (commands.length > 0) this.setCommands(commands)
        return
      }
      case "kiro.dev/clear/status": {
        const text = pick(data, ["message"])
        if (text) this.host.emit({ type: "notice", level: "info", text })
        return
      }
    }
  }
}

// ── Helpers & Parsers ────────────────────────────────────────────────────────────────────────

const finitePositive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined

const finiteNonNegative = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined

/** Extracts the version number from `kiro-cli --version` (e.g. `kiro-cli 3.13.0`). */
export function parseKiroVersion(output: string): string | undefined {
  const match = /\b(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\b/.exec(output)
  return match?.[1]
}

/**
 * Reads `kiro-cli whoami --format json`: `{"account":null}` with exit 1 means signed out. Only the first line is
 * parsed because an Identity Center login follows it with a plain-text `Profile:` block.
 */
export function parseKiroWhoami(
  output: CommandOutput | undefined,
  env: Record<string, string | undefined> = process.env,
): { readonly status: "authenticated" | "unauthenticated" | "unknown"; readonly account?: string } {
  if (!output) return { status: "unknown" }
  if (output.code !== 0) {
    return output.stdout.includes('"account":null') ? { status: "unauthenticated" } : { status: "unknown" }
  }
  const firstLine = output.stdout.trimStart().split("\n", 1)[0]?.trim() ?? ""
  let parsed: Record<string, unknown> = {}
  try {
    parsed = record(JSON.parse(firstLine))
  } catch {}
  const accountType = typeof parsed.accountType === "string" ? parsed.accountType : undefined
  const email = typeof parsed.email === "string" && parsed.email.trim() ? parsed.email.trim() : undefined
  if (accountType === "ApiKey" || env.KIRO_API_KEY?.trim()) {
    return { status: "authenticated", account: email ?? "Kiro API key" }
  }
  return { status: "authenticated", account: email ?? "Kiro account" }
}

/** Reads `kiro-cli chat --list-models --format json` and attaches Kiro's known effort variants. */
export function parseKiroModels(
  output: CommandOutput | undefined,
): { readonly models: ModelInfo[]; readonly defaultModel?: string } | undefined {
  if (!output || output.code !== 0) return undefined
  let parsed: Record<string, unknown>
  try {
    parsed = record(JSON.parse(output.stdout.trim()))
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed.models) || parsed.models.length === 0) return undefined
  const models: ModelInfo[] = parsed.models.flatMap((entry) => {
    const item = record(entry)
    const id = typeof item.model_id === "string" ? item.model_id.trim() : ""
    if (!id) return []
    const name = typeof item.model_name === "string" && item.model_name.trim() ? item.model_name.trim() : id
    const effort = KIRO_MODEL_EFFORT[id]
    return [
      {
        id,
        name,
        ...(effort ? { variants: [...effort.levels], defaultVariant: effort.defaultLevel } : {}),
      },
    ]
  })
  if (models.length === 0) return undefined
  const rawDefault = typeof parsed.default_model === "string" && parsed.default_model.trim() ? parsed.default_model.trim() : undefined
  const defaultModel = rawDefault && models.some((model) => model.id === rawDefault) ? rawDefault : models[0]!.id
  return { models, defaultModel }
}

function steeringNotePrefixLength(text: string): number {
  for (let len = Math.min(text.length, KIRO_STEERING_NOTE.length - 1); len > 0; len--) {
    if (KIRO_STEERING_NOTE.startsWith(text.slice(-len))) return len
  }
  return 0
}

function stripSteeringNoteChunk(state: { held: string; inNote: boolean }, chunk: string): string {
  let pending = state.held + chunk
  let visible = ""
  state.held = ""
  while (pending.length > 0) {
    if (state.inNote) {
      const end = pending.indexOf("]")
      if (end < 0) break
      pending = pending.slice(end + 1)
      state.inNote = false
      continue
    }
    const start = pending.indexOf(KIRO_STEERING_NOTE)
    if (start >= 0) {
      visible += pending.slice(0, start).trimEnd()
      pending = pending.slice(start + KIRO_STEERING_NOTE.length)
      state.inNote = true
      continue
    }
    const held = steeringNotePrefixLength(pending)
    visible += pending.slice(0, pending.length - held)
    state.held = pending.slice(pending.length - held)
    break
  }
  return visible
}

function extractKiroMcp(state: AcpToolState): { server: string; tool: string; input: Record<string, unknown> } | undefined {
  const fields = record(state.rawInput)
  const kiro = record(record(state._meta).kiro)
  const rawToolId = typeof fields.tool_id === "string" ? fields.tool_id.trim() : ""
  const serverName = typeof kiro.serverName === "string" ? kiro.serverName.trim() : ""
  const args = isRecord(fields.arguments) ? fields.arguments : fields

  if (serverName && rawToolId.startsWith(`${serverName}::`) && rawToolId.length > serverName.length + 2) {
    return { server: serverName, tool: rawToolId.slice(serverName.length + 2), input: args }
  }
  const colonIdx = rawToolId.indexOf("::")
  if (colonIdx > 0 && colonIdx + 2 < rawToolId.length) {
    return { server: rawToolId.slice(0, colonIdx), tool: rawToolId.slice(colonIdx + 2), input: args }
  }
  const titleMatch = /^@([^/\s]+)\/([^\s]+)$/.exec(state.title?.trim() ?? "")
  if (titleMatch?.[1] && titleMatch[2]) {
    return { server: titleMatch[1], tool: titleMatch[2], input: args }
  }
  return undefined
}

function kiroPaths(state: AcpToolState, fields: Record<string, unknown>, consentResource?: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (value: unknown) => {
    if (typeof value !== "string") return
    const trimmed = value.trim()
    if (!trimmed) return
    const normalized = trimmed.startsWith("file://") ? trimmed.slice("file://".length) : trimmed
    if (seen.has(normalized)) return
    seen.add(normalized)
    out.push(normalized)
  }
  for (const loc of state.locations ?? []) add(loc.path)
  for (const key of PATH_KEYS) add(fields[key])
  if (Array.isArray(fields.paths)) for (const entry of fields.paths) add(entry)
  if (Array.isArray(fields.operations)) {
    for (const op of fields.operations) add(record(op).path)
  }
  add(consentResource)
  return out
}

/** Maps Kiro's ACP tool calls (and Kiro metadata/consent/turn-approval payloads) to OpenCode's tool names. */
export function kiroTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
  const id = state.toolCallId
  const fields = record(state.rawInput)
  const kiro = record(record(state._meta).kiro)
  const consent = record(kiro.consent)
  const consentResource = typeof consent.resource === "string" ? consent.resource : undefined

  // End-of-turn file review approval card (`_meta.kiro.type === "turn_approval"`).
  if (kiro.type === "turn_approval") {
    const files: string[] = []
    const seen = new Set<string>()
    if (Array.isArray(kiro.files)) {
      for (const entry of kiro.files) {
        const raw = typeof entry === "string" ? entry : record(entry).path
        if (typeof raw !== "string" || !raw.trim()) continue
        const normalized = raw.startsWith("file://") ? raw.slice("file://".length) : raw
        if (seen.has(normalized)) continue
        seen.add(normalized)
        files.push(normalized)
      }
    }
    return toolCall(id, "edit", { path: files[0] ?? "" }, { name: "edit", input: { path: files[0] ?? "", paths: files.slice(1) } })
  }

  // Kiro MCP tool calls (`_meta.kiro.serverName`, `rawInput.tool_id: "server::tool"`, or `@server/tool` titles).
  const mcp = extractKiroMcp(state)
  if (mcp) {
    return toolCall(id, `${mcp.server}_${mcp.tool}`, mcp.input, { name: `mcp__${mcp.server}__${mcp.tool}`, input: mcp.input })
  }

  // Kiro native tool ID from `_meta.kiro.toolId`, `consent.capability`, `rawInput.tool_id`, or identifier title.
  const titleId = state.title && /^[A-Za-z0-9_.-]+$/.test(state.title.trim()) ? state.title.trim() : undefined
  const toolId =
    pick(kiro, ["toolId"]) ??
    pick(consent, ["capability"]) ??
    pick(fields, ["tool_id"]) ??
    titleId
  const normalizedId = toolId?.toLowerCase()

  // Kiro sub-agent invocation (`invoke_sub_agent` / `_meta.kiro.kind === "agent-subtask"`).
  if (kiro.kind === "agent-subtask" || normalizedId === "invoke_sub_agent" || state.title === "invoke_sub_agent") {
    const prompt = pick(fields, ["prompt"])
    return taskTool(id, {
      description: pick(fields, ["description", "name"]) ?? (prompt ? undefined : state.title || "Subagent"),
      subagent_type: pick(fields, ["name", "agent"]) ?? "Kiro",
      prompt,
      model: pick(fields, ["model"]),
    })
  }

  if (normalizedId && BASH_TOOLS.has(normalizedId)) {
    return toolCall(id, "bash", { command: pick(fields, COMMAND_KEYS) ?? consentResource ?? "" })
  }
  if (normalizedId && READ_TOOLS.has(normalizedId)) {
    const paths = kiroPaths(state, fields, consentResource)
    return toolCall(
      id,
      "read",
      { path: paths[0] ?? "" },
      { name: "read", input: { path: paths[0] ?? "", ...(paths.length > 1 ? { paths: paths.slice(1) } : {}) } },
    )
  }
  if (normalizedId && WRITE_TOOLS.has(normalizedId)) {
    const paths = kiroPaths(state, fields, consentResource)
    const op = fields.command === "create" || normalizedId === "write_file" ? "write" : "edit"
    return toolCall(
      id,
      op,
      { path: paths[0] ?? "" },
      { name: op, input: { path: paths[0] ?? "", ...(paths.length > 1 ? { paths: paths.slice(1) } : {}) } },
    )
  }
  if (normalizedId && GREP_TOOLS.has(normalizedId)) {
    const location = state.locations?.[0]?.path ?? pick(fields, ["path", "directory"])
    return toolCall(id, "grep", { pattern: pick(fields, ["pattern", "query", "regex"]) ?? state.title ?? "", path: location })
  }
  if (normalizedId && GLOB_TOOLS.has(normalizedId)) {
    const location = state.locations?.[0]?.path ?? pick(fields, ["path", "directory"])
    return toolCall(id, "glob", { pattern: pick(fields, ["pattern", "glob"]) ?? state.title ?? "", path: location })
  }
  if (normalizedId && FETCH_TOOLS.has(normalizedId)) {
    return toolCall(id, "webfetch", { url: pick(fields, ["url", "URL"]) ?? "" })
  }
  if (normalizedId && SEARCH_TOOLS.has(normalizedId)) {
    return toolCall(id, "websearch", { query: pick(fields, ["query", "pattern"]) ?? state.title ?? "" })
  }

  return kindTool(state) ?? namedTool(state, toolId ?? state.title ?? "tool", mcpServers)
}
