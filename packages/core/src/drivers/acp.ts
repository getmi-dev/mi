// The shared Agent Client Protocol driver: one unmodified harness process per Mi session, speaking ACP over stdio
// (`@agentclientprotocol/sdk`). It covers what ACP itself defines: sessions (new, resumed or loaded), prompts and
// turns, tool calls and permission requests, elicitation, plans as the todo list, models, efforts and modes from the
// session's config options, usage, commands, titles and `subagent_update` child sessions. Each harness subclasses
// AcpDriver and AcpSession for its command line, sign-in, tool names and quirks (antigravity.ts, copilot.ts).
//
// Permissions: Mi only ever picks a single-use option (allow_once / reject_once), so a harness can't remember an
// approval past Mi's rules. ACP can't truncate a session or copy part of one, so undo and forks hand the transcript to
// a fresh session (`capabilities: { rewind: false, forkAt: false }`).
import os from "node:os"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import { readFile } from "node:fs/promises"
import type {
  ClientApp,
  ClientConnection,
  ContentBlock,
  InitializeResponse,
  ListSessionsResponse,
  McpServer as McpServerAcp,
  NewSessionResponse,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionModeState,
  SessionNotification,
} from "@agentclientprotocol/sdk"

let acpSdk: typeof import("@agentclientprotocol/sdk") | undefined
let acpSdkPromise: Promise<typeof import("@agentclientprotocol/sdk")> | undefined
async function loadAcpSdk() {
  if (acpSdk) return acpSdk
  acpSdkPromise ??= import("@agentclientprotocol/sdk").then((mod) => (acpSdk = mod))
  return acpSdkPromise
}
import type {
  Agent,
  CommandInfo,
  CommandSource,
  DriverEvent,
  DriverHost,
  DriverSession,
  HarnessStatus,
  ModelInfo,
  NativeMessage,
  NativeSession,
  Prompt,
  SkillOrigin,
  StartInput,
  ToolCall,
} from "../driver"
import { elicitationForm, elicitationResult } from "../elicitation"
import type { McpServer } from "../mcp"
import type { ResolvedSandbox } from "../permissions"
import { acpToolResult, mergeTool, record, sessionRefOf, type AcpToolResult, type AcpToolState } from "./acp-tools"
import { BaseDriver, buildProcessEnv, DEFAULT_PROBE_TIMEOUT_MS, errorMessage, withTimeout } from "./driver-base"
import { discoverSkillOrigins, standardSkillSources, type SkillDirSource } from "./skill-origin"

export { withTimeout }
export const message = errorMessage

const CLIENT_INFO = { name: "mi", title: "Mi", version: "0.2.3" }
const INTERRUPT_TIMEOUT_MS = 10_000
export const PROBE_TIMEOUT_MS = DEFAULT_PROBE_TIMEOUT_MS
const COMMANDS_WAIT_MS = 2_000
const MAX_LINE_BYTES = 16 * 1024 * 1024
/** A turn the agent started itself (a background command finished) ends this long after its last reply. */
const WAKE_SETTLE_MS = 3_000

/** A running harness and Mi's connection to it. */
export interface Link {
  readonly connection: Pick<ClientConnection, "agent">
  close(): Promise<void>
  readonly exited: Promise<void>
}

/** How Mi starts a harness; tests connect a scripted agent instead. */
export interface AcpRuntime {
  readonly executable: () => string | undefined
  /** Connects `app` to the harness for `directory`; `display: false` runs it without a way to open a browser. */
  readonly connect?: (app: ClientApp, input: ConnectInput) => Link
  /** Override how long an unsolicited turn stays open after its last update (tests). */
  readonly wakeSettleMs?: number
  /** Override grace period before SIGKILL when closing a spawned ACP process (tests). */
  readonly killTimeoutMs?: number
  /** Override directories scanned for `SKILL.md` skills when classifying ACP commands (tests). */
  readonly skillDirs?: (directory: string) => ReadonlyArray<string | SkillDirSource>
}

/** Options passed to `AcpDriver.args()` when launching a process. */
export interface ArgsInput {
  readonly agent?: string
  readonly mcpServers?: ReadonlyArray<McpServer>
  readonly sandbox?: ResolvedSandbox
  readonly directory?: string
  readonly baseEnv?: Readonly<Record<string, string>>
}

/** `agent`: the user's custom agent the process starts as (`--agent`). */
export interface ConnectInput extends ArgsInput {
  readonly directory: string
  readonly display: boolean
  readonly env?: Readonly<Record<string, string>>
}

export type AgentConnection = ClientConnection["agent"]
type Todo = { content: string; status: string }

// ── Driver ───────────────────────────────────────────────────────────────────────────────────

export abstract class AcpDriver<R extends AcpRuntime = AcpRuntime> extends BaseDriver<R> {
  override readonly capabilities = { rewind: false, forkAt: false }
  /** How to sign in, shown when the harness says it has no sign-in. */
  abstract readonly signIn: string
  /** Relative directories walked up from the project root for `SKILL.md` skills. */
  protected readonly projectSkillDirs: ReadonlyArray<string> = [".agents/skills", ".agent/skills"]
  /** Harness-specific directories relative to `$HOME` for global and built-in `SKILL.md` skills. */
  protected readonly homeSkillDirs: ReadonlyArray<string> = []
  /** Commands observed during status probes, used if a fresh session hasn't announced them yet. */
  knownCommands: string[] = []
  /** True once the agent has advertised `sessionCapabilities.fork` in `initialize`. */
  protected supportsFork = false

  /** Records that the connected ACP agent advertises `sessionCapabilities.fork`. */
  markForkSupported() {
    this.supportsFork = true
  }

  constructor(runtime: R) {
    super(runtime)
  }

  /** The harness's command line after its executable. */
  abstract args(input?: ArgsInput): string[]
  /** Environment overrides for the harness process. */
  protected env(_baseEnv?: Readonly<Record<string, string>>): Record<string, string> {
    return {}
  }
  /** Optional subscription plan/tier reported in `session/new`, surfaced in `/harnesses`. */
  protected sessionPlan(_session: NewSessionResponse): string | undefined {
    return undefined
  }
  /** The harness's tool calls as Mi's. */
  abstract mapTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall
  /** Calls the harness's tools make only for bookkeeping (a checklist), left out of transcripts. */
  isChecklist(_state: AcpToolState): boolean {
    return false
  }
  /** Signs the connection in, where the harness wants an `authenticate` call first. */
  async authenticate(_agent: AgentConnection, _init: InitializeResponse): Promise<void> {}
  /** Whether an error means the harness has no usable sign-in. */
  isSignInError(error: unknown): boolean {
    return (error as { code?: number })?.code === -32000
  }
  /** What to tell the user about an error from the harness. */
  override problemOf(error: unknown): string {
    return this.isSignInError(error) ? this.signIn : message(error)
  }
  /** Fails with how to sign in when the harness is known to have none. */
  async ensureReady(): Promise<void> {}
  /** Listing sessions may need a sign-in check first; false skips it. */
  protected async canList(): Promise<boolean> {
    return true
  }

  /** Signs in and opens a throwaway session in one display-less process, so it can't open a browser. */
  protected override async probe(_executable?: string): Promise<HarnessStatus> {
    const dir = mkdtempSync(path.join(os.tmpdir(), `mi-${this.id}-probe-`))
    try {
      chmodSync(dir, 0o700)
      return await this.withAgent<HarnessStatus>(
        dir,
        false,
        async (agent, init) => {
          const version = init.agentInfo?.version
          let session: NewSessionResponse
          try {
            await withTimeout(this.authenticate(agent, init), PROBE_TIMEOUT_MS, `${this.name} did not answer the sign-in check`)
            session = await withTimeout(agent.request("session/new", { cwd: dir, mcpServers: [] }), PROBE_TIMEOUT_MS, `${this.name} did not open a session`)
          } catch (error) {
            if (!this.isSignInError(error)) throw error
            this.signedOut()
            return { installed: true, signedIn: false, ...(version ? { version } : {}), models: [], problem: this.signIn, checkedAt: Date.now() } satisfies HarnessStatus
          }
          this.signedInNow()
          const sessionCaps = record(init.agentCapabilities?.sessionCapabilities)
          if (sessionCaps.fork !== undefined) this.supportsFork = true
          if (sessionCaps.delete !== undefined) {
            await withTimeout(
              (agent.request as (method: string, params: unknown) => Promise<unknown>)("session/delete", { sessionId: session.sessionId }),
              5_000,
              `${this.name} delete timed out`,
            ).catch(() => {})
          } else if (sessionCaps.close !== undefined) {
            await withTimeout(agent.request("session/close", { sessionId: session.sessionId }), 5_000, `${this.name} close timed out`).catch(() => {})
          }
          const { models, current } = modelsOf(session)
          const plan = this.sessionPlan(session)
          return {
            installed: true,
            signedIn: true,
            ...(version ? { version } : {}),
            ...(plan ? { plan } : {}),
            models,
            ...(current ? { defaultModel: current } : {}),
            checkedAt: Date.now(),
          } satisfies HarnessStatus
        },
        (notification) => {
          if (notification.update.sessionUpdate === "available_commands_update") {
            this.knownCommands = notification.update.availableCommands.map((command) => command.name)
          }
        },
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  /** Classifies flat ACP commands using on-disk `SKILL.md` discovery since ACP omits command kinds. */
  classifyCommands(
    directory: string,
    commands: ReadonlyArray<{
      readonly name: string
      readonly description?: string
      readonly hint?: string
      readonly skill?: boolean
      readonly source?: CommandSource
      readonly skillOrigin?: SkillOrigin
    }>,
  ): CommandInfo[] {
    const sources: SkillDirSource[] = this.runtime.skillDirs
      ? this.runtime
          .skillDirs(directory)
          .map((item) => (typeof item === "string" ? { dir: item, origin: "shared" as const } : item))
      : standardSkillSources({
          directory,
          projectDirs: this.projectSkillDirs,
          harnessDirs: this.homeSkillDirs,
        })
    const skills = discoverSkillOrigins(sources)
    return commands.map((command) => {
      const normalized = command.name.replace(/^\//, "")
      const detectedOrigin = skills.get(normalized)
      const skill = command.skill === true || detectedOrigin !== undefined
      const skillOrigin = command.skillOrigin ?? detectedOrigin
      return {
        name: command.name,
        ...(command.description ? { description: command.description } : {}),
        ...(command.hint ? { hint: command.hint } : {}),
        ...(skill ? { skill: true } : {}),
        ...(command.source ? { source: command.source } : {}),
        ...(skill && skillOrigin ? { skillOrigin } : {}),
      }
    })
  }

  /** Called when a probe found a sign-in, or found none. */
  protected signedInNow() {}
  protected signedOut() {}

  async listNative(input: { directory?: string; limit: number }): Promise<NativeSession[]> {
    if (!this.runtime.executable()) return []
    if (!(await this.canList())) return []
    try {
      return await this.withAgent(input.directory ?? os.homedir(), false, async (agent, init) => {
        if (init.agentCapabilities?.sessionCapabilities?.list === undefined && !this.listsWithoutCapability) return []
        await withTimeout(this.authenticate(agent, init), PROBE_TIMEOUT_MS, `${this.name} authenticate timed out`)
        const list: ListSessionsResponse = await withTimeout(
          agent.request("session/list", input.directory ? { cwd: input.directory } : {}),
          PROBE_TIMEOUT_MS,
          `${this.name} session/list timed out`,
        )
        return list.sessions.slice(0, input.limit).map((session) => ({
          id: session.sessionId,
          title: session.title ?? `${this.name} session`,
          directory: session.cwd,
          updated: session.updatedAt ? Date.parse(session.updatedAt) || 0 : 0,
        }))
      })
    } catch (error) {
      if (this.isSignInError(error)) {
        this.signedOut()
        return []
      }
      throw error
    }
  }

  /** agy lists sessions without advertising it. */
  protected readonly listsWithoutCapability: boolean = false

  async readNative(input: { directory: string; id: string }): Promise<NativeMessage[]> {
    await this.ensureReady()
    const transcript = new Transcript()
    await this.withAgent(
      input.directory,
      false,
      async (agent, init) => {
        await withTimeout(this.authenticate(agent, init), PROBE_TIMEOUT_MS, `${this.name} authenticate timed out`)
        // Loading a session replays its history as updates.
        await withTimeout(agent.request("session/load", { sessionId: input.id, cwd: input.directory, mcpServers: [] }), PROBE_TIMEOUT_MS, `${this.name} session/load timed out`)
      },
      (notification) => transcript.add(notification),
    )
    return transcript.messages(this)
  }

  /** Whole-session native fork via ACP `session/fork`, for drivers whose agent advertises `sessionCapabilities.fork`. */
  protected async forkSession(input: { directory: string; id: string }): Promise<string> {
    await this.ensureReady()
    return this.withAgent(input.directory, true, async (agent, init) => {
      await withTimeout(this.authenticate(agent, init), PROBE_TIMEOUT_MS, `${this.name} authenticate timed out`)
      const forked = await withTimeout(
        (agent.request as (method: string, params: unknown) => Promise<{ sessionId: string }>)("session/fork", {
          sessionId: input.id,
          cwd: input.directory,
          mcpServers: [],
        }),
        PROBE_TIMEOUT_MS,
        `${this.name} session/fork timed out`,
      )
      return forked.sessionId
    })
  }

  /** A short-lived harness for one exchange. */
  async withAgent<T>(
    directory: string,
    display: boolean,
    run: (agent: AgentConnection, init: InitializeResponse) => Promise<T>,
    onUpdate?: (notification: SessionNotification) => void,
  ): Promise<T> {
    const { client } = await loadAcpSdk()
    const app = client({ name: "mi" })
      .onNotification("session/update", ({ params }) => onUpdate?.(params))
      .onRequest("session/request_permission", async () => ({ outcome: { outcome: "cancelled" } }))
    const link = this.connect(app, { directory, display })
    try {
      const init = await withTimeout(initialize(link, this.clientCapabilities({ session: false })), PROBE_TIMEOUT_MS, `${this.name} initialize timed out`)
      return await run(link.connection.agent, init)
    } finally {
      await link.close()
    }
  }

  /** ACP client capabilities beyond the defaults; `session` is true for a session's own connection. */
  clientCapabilities(input: { session: boolean }): Record<string, unknown> {
    return input.session ? { elicitation: { form: {} } } : {}
  }

  connect(app: ClientApp, input: ConnectInput): Link {
    if (this.runtime.connect) return this.runtime.connect(app, input)
    const base = buildProcessEnv(input.directory, input.baseEnv)
    const env: Record<string, string> = { ...base, DO_NOT_TRACK: "1", ...this.env(base), ...(input.env ?? {}) }
    // Without a display a harness can't open a browser to sign in; it says so instead.
    if (!input.display) {
      for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "BROWSER"]) delete env[key]
      env.NO_OPEN_BROWSER = "1"
    }
    const argsInput: ArgsInput = {
      directory: input.directory,
      ...(input.baseEnv ? { baseEnv: input.baseEnv } : {}),
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.mcpServers?.length ? { mcpServers: input.mcpServers } : {}),
      ...(input.sandbox ? { sandbox: input.sandbox } : {}),
    }
    return spawnLink(app, [this.runtime.executable() ?? this.binary, ...this.args(argsInput)], {
      cwd: input.directory,
      env,
      ...(this.runtime.killTimeoutMs === undefined ? {} : { killTimeoutMs: this.runtime.killTimeoutMs }),
    })
  }
}

// ── Session ──────────────────────────────────────────────────────────────────────────────────

export interface AcpSubagent {
  readonly id: string
  /** Announced by ACP `subagent_update`, with its own session stream; else tracked from the harness's own signals. */
  readonly acp: boolean
  readonly parentId?: string
  canCancel: boolean
  running: boolean
  convId?: string
  prompt?: string
  logPath?: string
  /** The harness's own transcript reader, for subagents it reports outside ACP. */
  tail?: { read(): ReadonlyArray<unknown> }
  lastText?: string
  readonly tools: Map<string, AcpToolState>
  readonly finishedTools: Set<string>
  readonly parts: { text?: { id: string; text: string }; thought?: { id: string; text: string }; count: number }
  plan?: string
}

export interface ElicitationRequest {
  readonly toolCallId?: string
  readonly message: string
  readonly mode?: string
  readonly requestedSchema?: unknown
  readonly url?: string
  readonly _meta?: Record<string, unknown>
}

export abstract class AcpSession<D extends AcpDriver = AcpDriver> implements DriverSession {
  nativeId: string | undefined
  protected link: Link | undefined
  private ready: Promise<void> | undefined
  protected init: InitializeResponse | undefined
  protected running = false
  protected interrupting = false
  /** Prompt requests the harness hasn't answered; the turn ends when none is left. */
  protected open = 0
  private stopReason: PromptResponse["stopReason"] | undefined
  protected failure: string | undefined
  /** Steered prompts the harness hasn't reached yet (Mi's IDs), and whether a reply ended since they were sent. */
  private readonly steered = new Set<string>()
  private replyEnded = false
  protected readonly tools = new Map<string, AcpToolState>()
  protected readonly finishedTools = new Set<string>()
  /** Harness-native subagents: ACP `subagent_update` sessions, or ones the harness reports its own way. */
  protected readonly subagents = new Map<string, AcpSubagent>()
  /** True once the agent sent an ACP `subagent_update`. */
  protected acpSubagents = false
  protected readonly answers = new Map<string, string[][]>()
  private readonly approvals = new Set<AbortController>()
  private readonly approvalWaiters = new Set<() => void>()
  private readonly idleWaiters = new Set<() => void>()
  private readonly commandWaiters = new Set<() => void>()
  protected readonly mcpServerNames: ReadonlyArray<string> | undefined
  private parts = { text: undefined as { id: string; text: string } | undefined, thought: undefined as { id: string; text: string } | undefined, count: 0 }
  private plan: string | undefined
  private wakeTimer: ReturnType<typeof setTimeout> | undefined
  protected modes: SessionModeState | undefined
  protected config: ReadonlyArray<SessionConfigOption> = []
  /** ACP's model state, for agents that list models outside the config options. */
  protected modelState: { availableModels: Array<{ modelId: string }>; currentModelId: string } | undefined
  protected model: string
  protected variant: string | undefined
  protected agent: Agent
  protected sandbox: ResolvedSandbox | undefined
  private dirtySettings = false
  private restartAfterSandbox = false
  private settingsFlight: Promise<void> | undefined
  private costSoFar = 0
  protected closed = false
  private commands: string[] = []
  /** While `session/load` replays a session's history, its updates are the past, not this turn. */
  private replaying = false

  // ── What differs between harnesses ──
  /** How a stored session reopens: `session/resume` (no replay) or `session/load` (replays it, which Mi skips). */
  protected readonly reopen: "resume" | "load" = "load"
  /** Whether a prompt sent while a turn runs steers it. Without, Mi queues it for the next turn. */
  protected readonly steers: boolean = false
  /** A fresh process after an interrupt, for harnesses a cancelled prompt can leave wedged. */
  protected readonly restartAfterInterrupt: boolean = false
  /** Each model reply ends with `usage_update`; a turn the agent started itself ends shortly after one. */
  protected readonly repliesEndWithUsage: boolean = false
  /** The mode build maps to (plan maps to `plan`); a mode ID matches by itself or the part after `#`. */
  protected readonly buildMode: string = "default"
  /** Set the model even when the session says it's already the one (the agent may report a default it won't use). */
  protected readonly alwaysSetModel: boolean = false
  /** Only send remote HTTP MCP servers to the harness, warning once if local stdio servers are skipped. */
  protected readonly httpMcpOnly: boolean = false
  /** When true, `send()` stops the connection on the next turn failure before finishing the turn. */
  protected restartAfterError = false
  private warnedMcp = false

  private sentAgentInstructions: boolean

  constructor(
    protected readonly input: StartInput,
    protected readonly host: DriverHost,
    protected readonly driver: D,
  ) {
    this.nativeId = input.resume
    this.costSoFar = input.resumeCost ?? 0
    this.model = input.model
    this.variant = input.variant
    this.agent = input.agent
    this.sandbox = input.sandbox
    this.mcpServerNames = input.mcpServers?.map((server) => server.name)
    this.sentAgentInstructions = Boolean(input.resume)
  }

  protected get name() {
    return this.driver.name
  }

  /** True when in `plan` mode and the ACP agent does not advertise a native `plan` mode. */
  get planFallback(): boolean {
    return this.agent === "plan" && !this.hasNativePlanMode()
  }

  protected hasNativePlanMode(): boolean {
    const hasMode =
      this.modes?.availableModes.some((item) => item.id === "plan" || item.id.slice(item.id.lastIndexOf("#") + 1) === "plan") ?? false
    if (hasMode) return true
    const modeOpt = this.config.find((option) => option.id === "mode" || option.category === "mode")
    return modeOpt?.type === "select" ? flatOptions(modeOpt.options).some((option) => option.value === "plan") : false
  }

  /** Prepends agent preset instructions to the first prompt on ACP harnesses (no symlinks required). */
  private withAgentInstructions(blocks: ContentBlock[], steer?: string): ContentBlock[] {
    if (steer || this.sentAgentInstructions) return blocks
    const instructions = this.input.customAgent?.prompt.trim()
    if (!instructions) return blocks
    this.sentAgentInstructions = true
    return [{ type: "text", text: instructions }, ...blocks]
  }

  // ── Hooks ──
  protected mapTool(state: AcpToolState): ToolCall {
    return this.driver.mapTool(state, this.mcpServerNames)
  }
  protected toolResult(state: AcpToolState): AcpToolResult {
    return acpToolResult(state)
  }
  /** The todo list a checklist call (`driver.isChecklist`) carries; such calls never show as tools. */
  protected checklistOf(_state: AcpToolState): Todo[] | undefined {
    return undefined
  }
  /** Calls left open at the end of a turn that didn't fail (a question) and aren't shown as interrupted. */
  protected settlesQuietly(_state: AcpToolState): boolean {
    return false
  }
  /** Mi's MCP servers as the harness takes them. */
  protected sessionMcp(): McpServerAcp[] {
    if (!this.httpMcpOnly) return acpMcp(this.input.mcpServers)
    const servers = this.input.mcpServers ?? []
    const local = servers.filter((server) => server.type === "local").map((server) => server.name)
    if (local.length && !this.warnedMcp) {
      this.warnedMcp = true
      this.host.emit({ type: "notice", level: "warning", text: `${this.name} takes only HTTP MCP servers; not added: ${local.join(", ")}` })
    }
    return acpMcp(servers.filter((server) => server.type === "remote"))
  }
  /** Adds harness-specific handlers to the session's connection; `current` says whether its link is still live. */
  protected extend(app: ClientApp, _current: () => boolean): ClientApp {
    return app
  }
  /** Rewrites a notification before Mi reads it (routing a subagent's output to its child session). */
  protected normalize(notification: SessionNotification): SessionNotification {
    return notification
  }
  /** Handles a tool update the base shouldn't (agy's prefixed subagent calls); true when handled. */
  protected routeTool(_update: ToolUpdate): boolean {
    return false
  }
  /** A tool call changed; harnesses track their own subagents here. Not called when a SessionReference links one. */
  protected toolChanged(_state: AcpToolState, _mapped: ToolCall, _finished: boolean) {}
  /** A tool call finished without an error. */
  protected toolFinished(_state: AcpToolState) {}
  /** What Mi knows of the call a permission request is about. */
  protected knownTool(params: RequestPermissionRequest): AcpToolState | undefined {
    return this.subagents.get(params.sessionId)?.tools.get(params.toolCall.toolCallId) ?? this.tools.get(params.toolCall.toolCallId)
  }
  /** Answers a permission request that isn't one (a question); undefined for a real one. */
  protected async specialPermission(_params: RequestPermissionRequest, _signal: AbortSignal): Promise<RequestPermissionResponse | undefined> {
    return undefined
  }
  /** Answers an elicitation of the harness's own (agy's `ask_question`); undefined for a generic one. */
  protected async specialElicitation(_request: ElicitationRequest, _signal: AbortSignal): Promise<unknown> {
    return undefined
  }
  /** A prompt failed; returns what to tell the user. Harnesses that need a fresh process after some errors reset here. */
  protected promptFailed(error: unknown): string {
    return this.driver.problemOf(error)
  }
  /** The session opened (or reopened). */
  protected opened(_resumed: boolean) {}
  /** The connection went away (stopped, or the harness exited). */
  protected reset() {}
  /** A tracked subagent got output again, or one finished. */
  protected subagentRunning(_child: AcpSubagent) {}
  protected subagentFinished() {}
  /** The agent sent its first `subagent_update`. */
  protected acpSubagentsSeen() {}

  /** Whether the connected ACP agent advertises the `_session/steering` extension. */
  private hasMetaSteering(): boolean {
    return record(record(this.init?._meta).steering).supported === true
  }

  /** Whether a prompt sent while a turn runs can steer it (concurrent `session/prompt` or `_session/steering`). */
  protected canSteer(): boolean {
    return this.steers || this.hasMetaSteering()
  }

  // ── DriverSession ──

  async prompt(prompt: Prompt) {
    if (this.closed) throw new Error("Session is closed")
    if (this.running && !this.canSteer()) {
      // The harness can't take a prompt mid-turn; Mi queues it for the next one.
      this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
      return
    }
    await this.ensure()
    if (this.closed) throw new Error("Session is closed")
    const blocks = await this.blocks(prompt)
    if (this.closed) throw new Error("Session is closed")
    if (this.running) {
      if (!this.canSteer()) {
        this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
        return
      }
      if (!this.link || !this.nativeId) {
        this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
        throw new Error(`${this.name} is not connected`)
      }
      if (this.hasMetaSteering()) {
        void this.steerTurn(blocks, prompt.id)
        return
      }
      const hadSteered = this.steered.size > 0
      this.steered.add(prompt.id)
      if (!hadSteered) this.replyEnded = false
      void this.send(blocks, prompt.id)
      return
    }
    await this.flushSettings()
    if (this.closed) throw new Error("Session is closed")
    if (this.running) {
      this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
      return
    }
    this.beginTurn(prompt.id)
    void this.send(blocks)
  }

  async compact(id: string) {
    if (this.closed) throw new Error("Session is closed")
    if (this.running) throw new Error(`${this.name} is busy`)
    await this.ensure()
    if (this.closed) throw new Error("Session is closed")
    if (this.running) throw new Error(`${this.name} is busy`)
    if (this.commands.length === 0) await this.waitForCommands(COMMANDS_WAIT_MS)
    if (this.closed) throw new Error("Session is closed")
    if (this.running) throw new Error(`${this.name} is busy`)
    const available = this.commands.length ? this.commands : this.driver.knownCommands
    const command = available.find((name) => /compact/i.test(name))
    if (!command) throw new Error(`${this.name} offers no compaction command`)
    await this.flushSettings()
    if (this.closed) throw new Error("Session is closed")
    if (this.running) throw new Error(`${this.name} is busy`)
    this.beginTurn(id)
    this.host.emit({ type: "compaction", status: "started" })
    void this.send([{ type: "text", text: `/${command}` }])
  }

  async interrupt() {
    if (!this.running || !this.link || !this.nativeId) return
    this.interrupting = true
    const hadApprovals = this.approvals.size > 0
    this.abortApprovals()
    await this.link.connection.agent.notify("session/cancel", { sessionId: this.nativeId }).catch(() => {})
    const settled = await this.waitIdle(INTERRUPT_TIMEOUT_MS)
    if (!settled) this.host.log(`${this.name} did not stop its turn; restarting it`)
    // Let aborted approval/elicitation handlers flush their decline reply across the stream before closing the link.
    if (hadApprovals) {
      await this.waitApprovalsDrained(500)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    // A fresh process when a cancelled prompt can leave the harness wedged; the next prompt reopens the session.
    if (this.restartAfterInterrupt || !settled) await this.stop()
    this.finishTurn("cancelled")
  }

  async stopSubagent(id: string) {
    const child = this.subagents.get(id)
    if (!child?.acp || !child.canCancel || !this.link) return
    await this.link.connection.agent.notify("session/cancel", { sessionId: id })
  }

  /** Returns true when a sandbox change requires restarting the ACP subprocess (CLI flag change). */
  protected sandboxChanged(_prev: ResolvedSandbox | undefined, _next: ResolvedSandbox | undefined): boolean {
    return false
  }

  async configure(input: { model?: string; variant?: string; agent?: Agent; sandbox?: ResolvedSandbox }) {
    if (input.model !== undefined) this.model = input.model
    if (input.variant !== undefined) this.variant = input.variant || undefined
    if (input.agent !== undefined) this.agent = input.agent
    if (input.sandbox !== undefined) {
      const changed = this.sandboxChanged(this.sandbox, input.sandbox)
      this.sandbox = input.sandbox
      if (changed && this.link) {
        if (this.running) this.restartAfterSandbox = true
        else {
          await this.stop()
          return
        }
      }
    }
    this.dirtySettings = true
    if (this.link && this.nativeId && !this.running) await this.flushSettings()
  }

  async close() {
    this.closed = true
    await this.stop()
  }

  // ── Turn bookkeeping ──

  private abortApprovals() {
    for (const approval of this.approvals) approval.abort()
  }

  private removeApproval(controller: AbortController) {
    this.approvals.delete(controller)
    if (this.approvals.size === 0) {
      for (const resolve of this.approvalWaiters) resolve()
      this.approvalWaiters.clear()
    }
  }

  private waitApprovalsDrained(ms: number): Promise<void> {
    if (this.approvals.size === 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        this.approvalWaiters.delete(done)
        resolve()
      }, ms)
      this.approvalWaiters.add(done)
    })
  }

  private notifyIdle() {
    if (this.open !== 0) return
    for (const resolve of this.idleWaiters) resolve()
    this.idleWaiters.clear()
  }

  private waitIdle(ms: number): Promise<boolean> {
    if (this.open === 0) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const onIdle = () => {
        clearTimeout(timer)
        resolve(true)
      }
      const timer = setTimeout(() => {
        this.idleWaiters.delete(onIdle)
        resolve(false)
      }, ms)
      this.idleWaiters.add(onIdle)
    })
  }

  private waitForCommands(ms: number): Promise<void> {
    if (this.commands.length > 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const onCommands = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        this.commandWaiters.delete(onCommands)
        resolve()
      }, ms)
      this.commandWaiters.add(onCommands)
    })
  }

  private doFlushSettings(): Promise<void> {
    if (this.settingsFlight) {
      return this.settingsFlight.then(() => (this.dirtySettings ? this.flushSettings() : undefined))
    }
    if (!this.dirtySettings || !this.link || !this.nativeId || this.running || this.closed) return Promise.resolve()
    this.dirtySettings = false
    const flight = this.applySettings()
      .catch((error) => {
        this.dirtySettings = true
        this.host.log(`${this.name} settings failed`, { error: message(error) })
      })
      .finally(() => {
        if (this.settingsFlight === flight) this.settingsFlight = undefined
      })
    this.settingsFlight = flight
    return flight
  }

  protected setCommands(
    commands: ReadonlyArray<{
      readonly name: string
      readonly description?: string
      readonly hint?: string
      readonly skill?: boolean
      readonly source?: CommandSource
    }>,
  ) {
    this.commands = commands.map((command) => command.name)
    this.driver.knownCommands = [...this.commands]
    for (const resolve of this.commandWaiters) resolve()
    this.commandWaiters.clear()
    this.host.emit({
      type: "commands",
      commands: this.driver.classifyCommands(this.input.directory, commands),
    })
  }

  protected async stop() {
    clearTimeout(this.wakeTimer)
    this.wakeTimer = undefined
    this.abortApprovals()
    this.finishedTools.clear()
    this.open = 0
    this.notifyIdle()
    for (const resolve of this.commandWaiters) resolve()
    this.commandWaiters.clear()
    const link = this.link
    this.link = undefined
    this.ready = undefined
    this.finishAllSubagents()
    this.reset()
    await link?.close()
  }

  protected beginTurn(promptId?: string) {
    clearTimeout(this.wakeTimer)
    this.wakeTimer = undefined
    this.running = true
    this.stopReason = undefined
    this.failure = undefined
    this.host.emit({ type: "turn.started", ...(promptId ? { promptId } : {}) })
  }

  /** Injects a mid-turn steering message via the ACP `_session/steering` extension. */
  private async steerTurn(blocks: ContentBlock[], promptId: string) {
    const link = this.link
    if (!link || !this.nativeId) {
      this.host.emit({ type: "prompt.dropped", promptId })
      return
    }
    try {
      const response = await (link.connection.agent.request as (method: string, params: unknown) => Promise<{ outcome?: string }>)(
        "_session/steering",
        { sessionId: this.nativeId, prompt: blocks },
      )
      if (this.link !== link || this.closed) return
      if (response?.outcome === "injected") {
        this.host.emit({ type: "prompt.delivered", promptId })
        return
      }
      if (response?.outcome === "promptRequired" && !this.running) {
        await this.flushSettings()
        if (this.closed || this.link !== link) return
        if (this.running) {
          this.host.emit({ type: "prompt.dropped", promptId })
          return
        }
        this.beginTurn(promptId)
        void this.send(blocks)
        return
      }
      this.host.emit({ type: "prompt.dropped", promptId })
    } catch (error) {
      if (this.link !== link || this.closed) return
      this.host.log(`${this.name} steering failed`, { error: message(error) })
      this.host.emit({ type: "prompt.dropped", promptId })
    }
  }

  /** Sends a prompt; its answer comes when the harness finishes the turn it started or steered. */
  private async send(blocks: ContentBlock[], steer?: string) {
    const link = this.link
    if (!link || !this.nativeId) {
      if (steer && this.steered.delete(steer)) this.host.emit({ type: "prompt.dropped", promptId: steer })
      else if (this.running) {
        this.failure = `${this.name} is not connected`
        this.finishTurn(undefined)
      }
      return
    }
    this.open++
    try {
      const response = await link.connection.agent.request("session/prompt", {
        sessionId: this.nativeId,
        prompt: this.withAgentInstructions(blocks, steer),
      })
      if (this.link !== link) return
      this.stopReason = this.stopReason === "cancelled" ? "cancelled" : response.stopReason
      // A steer the harness answered was read, even when no reply marked where.
      if (steer && this.steered.delete(steer)) this.host.emit({ type: "prompt.delivered", promptId: steer })
    } catch (error) {
      if (this.link !== link) return
      if (steer && this.steered.delete(steer)) this.host.emit({ type: "prompt.dropped", promptId: steer })
      else this.failure = this.promptFailed(error)
    } finally {
      if (this.link === link) {
        this.open = Math.max(0, this.open - 1)
        this.notifyIdle()
        if (this.open === 0 && this.running && !this.interrupting) {
          const shouldRestart = this.restartAfterError
          this.restartAfterError = false
          if (shouldRestart) await this.stop()
          this.finishTurn(this.stopReason)
        }
      }
    }
  }

  protected finishTurn(stopReason: PromptResponse["stopReason"] | undefined) {
    if (!this.running) return
    clearTimeout(this.wakeTimer)
    this.wakeTimer = undefined
    this.closeParts()
    const aborted = stopReason === "cancelled" || Boolean(this.failure)
    for (const state of this.tools.values()) {
      if (this.driver.isChecklist(state)) continue
      if (!aborted && this.settlesQuietly(state)) this.host.emit({ type: "tool.done", id: state.toolCallId, output: "" })
      else this.host.emit({ type: "tool.done", id: state.toolCallId, output: "", error: "Interrupted" })
      const tracked = this.subagents.get(state.toolCallId)
      if (tracked && !tracked.acp && tracked.running) this.finishSubagent(tracked, { outcome: "interrupted" })
    }
    this.tools.clear()
    this.finishedTools.clear()
    this.answers.clear()
    if (this.plan) this.host.emit({ type: "tool.done", id: this.plan, output: "Checklist" })
    this.plan = undefined
    for (const id of this.steered) this.host.emit({ type: "prompt.dropped", promptId: id })
    this.steered.clear()
    this.replyEnded = false
    this.running = false
    this.interrupting = false
    const outcome = stopReason === "cancelled" ? "interrupted" : this.failure || stopReason === "refusal" || stopReason === "max_tokens" ? "failed" : "succeeded"
    const error = this.failure ?? (stopReason === "refusal" ? `${this.name} refused to continue` : stopReason === "max_tokens" ? `${this.name} hit its output limit` : undefined)
    this.host.emit({ type: "turn.completed", outcome, ...(outcome === "failed" ? { error: { type: stopReason ?? "harness", message: error ?? `${this.name} failed` } } : {}) })
    if (this.restartAfterSandbox) {
      this.restartAfterSandbox = false
      void this.stop()
      return
    }
    if (this.dirtySettings) void this.flushSettings()
  }

  /** A turn the agent started itself (no prompt open) ends once it has been quiet this long. */
  protected settleWake(ms = this.driver.runtime.wakeSettleMs ?? WAKE_SETTLE_MS) {
    if (!this.running || this.open !== 0) return
    clearTimeout(this.wakeTimer)
    this.wakeTimer = setTimeout(() => this.finishTurn("end_turn"), ms)
  }

  // ── Opening the session ──

  /** Starts the harness and opens the session: reopened, or new. */
  protected ensure(): Promise<void> {
    if (this.ready) return this.ready
    this.ready = this.openSession().catch(async (error) => {
      await this.stop()
      throw error
    })
    return this.ready
  }

  protected flushSettings(): Promise<void> {
    return this.doFlushSettings()
  }

  private async openSession() {
    if (!this.driver.runtime.executable()) throw new Error(`${this.name} is not installed: \`${this.driver.binary}\` was not found on PATH`)
    await this.driver.ensureReady()
    if (this.closed) throw new Error("Session is closed")
    if (!this.nativeId) this.costSoFar = 0
    this.commands = []
    this.restartAfterError = false
    const current = () => this.link === link
    const { client } = await loadAcpSdk()
    if (this.closed) throw new Error("Session is closed")
    const app = this.extend(
      client({ name: "mi" })
        .onNotification("session/update", ({ params }) => {
          if (!current()) return
          if (this.replaying && params.sessionId === this.nativeId && params.update.sessionUpdate !== "available_commands_update") return
          const notification = this.normalize(params)
          if (notification.sessionId === this.nativeId) {
            if (this.replaying && notification.update.sessionUpdate !== "available_commands_update") return
            this.update(notification)
          } else {
            const child = this.subagents.get(notification.sessionId)
            if (child) this.updateSubagent(child, notification)
          }
        })
        .onRequest("session/request_permission", ({ params, signal }) => this.permission(params, signal))
        .onRequest("elicitation/create", ({ params, signal }) => this.elicit(params as ElicitationRequest, signal)),
      current,
    )
    const link = this.driver.connect(app, {
      directory: this.input.directory,
      display: true,
      ...(this.input.baseEnv ? { baseEnv: this.input.baseEnv } : {}),
      ...(this.input.env ? { env: this.input.env } : {}),
      ...(this.input.mcpServers?.length ? { mcpServers: this.input.mcpServers } : {}),
      ...(this.sandbox ? { sandbox: this.sandbox } : {}),
    })
    if (this.closed) {
      await link.close()
      throw new Error("Session is closed")
    }
    this.link = link
    void link.exited.then(() => {
      if (this.link !== link) return
      clearTimeout(this.wakeTimer)
      this.wakeTimer = undefined
      this.abortApprovals()
      this.open = 0
      this.notifyIdle()
      for (const resolve of this.commandWaiters) resolve()
      this.commandWaiters.clear()
      this.link = undefined
      this.ready = undefined
      this.finishAllSubagents()
      this.reset()
      if (!this.closed && this.running) {
        this.failure ??= `${this.name} exited`
        this.finishTurn(this.interrupting ? "cancelled" : undefined)
      }
    })
    this.init = await withTimeout(initialize(link, this.driver.clientCapabilities({ session: true })), PROBE_TIMEOUT_MS, `${this.name} initialize timed out`)
    if (record(this.init.agentCapabilities?.sessionCapabilities).fork !== undefined) {
      this.driver.markForkSupported()
    }
    if (this.closed || this.link !== link) return
    const agent = link.connection.agent
    await withTimeout(this.driver.authenticate(agent, this.init), PROBE_TIMEOUT_MS, `${this.name} authenticate timed out`)
    if (this.closed || this.link !== link) return
    const resumed = Boolean(this.nativeId)
    const params = { cwd: this.input.directory, mcpServers: this.sessionMcp() }
    let session: Pick<NewSessionResponse, "modes" | "configOptions"> & { sessionId?: string; models?: unknown }
    if (!this.nativeId) session = await withTimeout(agent.request("session/new", params), PROBE_TIMEOUT_MS, `${this.name} session/new timed out`)
    else if (this.reopen === "resume") session = await withTimeout(agent.request("session/resume", { sessionId: this.nativeId, ...params }), PROBE_TIMEOUT_MS, `${this.name} session/resume timed out`)
    else {
      this.replaying = true
      try {
        session = await withTimeout(agent.request("session/load", { sessionId: this.nativeId, ...params }), PROBE_TIMEOUT_MS, `${this.name} session/load timed out`)
      } finally {
        this.replaying = false
      }
    }
    if (this.closed || this.link !== link) return
    if (!this.nativeId && session.sessionId) {
      this.nativeId = session.sessionId
      this.host.emit({ type: "native", id: session.sessionId })
    }
    this.opened(resumed)
    this.modes = session.modes ?? undefined
    this.config = session.configOptions ?? []
    this.modelState = modelState(session.models)
    this.dirtySettings = false
    await this.applySettings()
  }

  /** The model, effort and mode Mi wants, where the harness offers them. */
  protected async applySettings() {
    const agent = this.link!.connection.agent
    const sessionId = this.nativeId!
    const model = this.config.find((option) => option.id === "model" || option.category === "model")
    if (this.model !== "default") {
      if (model?.type === "select") {
        const listed = flatOptions(model.options).map((option) => option.value)
        if (listed.includes(this.model) && (this.alwaysSetModel || model.currentValue !== this.model)) {
          const response = await agent.request("session/set_config_option", { sessionId, configId: model.id, value: this.model })
          this.config = response.configOptions
        }
      } else if (this.modelState?.availableModels.some((item) => item.modelId === this.model) && (this.alwaysSetModel || this.modelState.currentModelId !== this.model)) {
        await (agent.request as (method: string, params: unknown) => Promise<unknown>)("session/set_model", { sessionId, modelId: this.model })
        this.modelState = { ...this.modelState, currentModelId: this.model }
      }
    }
    const thinking = this.config.find(isEffortOption)
    if (thinking?.type === "select" && this.variant && thinking.currentValue !== this.variant && flatOptions(thinking.options).some((option) => option.value === this.variant)) {
      const response = await agent.request("session/set_config_option", { sessionId, configId: thinking.id, value: this.variant })
      this.config = response.configOptions
    }
    // Build is the harness's default mode, where it asks before acting; never an auto-approve one.
    const mode = this.modeId()
    if (this.modes && mode && this.modes.currentModeId !== mode) {
      await agent.request("session/set_mode", { sessionId, modeId: mode })
      this.modes = { ...this.modes, currentModeId: mode }
    } else if (!this.modes) {
      const modeOpt = this.config.find((option) => option.id === "mode" || option.category === "mode")
      const wanted = this.agent === "plan" ? "plan" : this.buildMode
      if (modeOpt?.type === "select" && modeOpt.currentValue !== wanted && flatOptions(modeOpt.options).some((option) => option.value === wanted)) {
        const response = await agent.request("session/set_config_option", { sessionId, configId: modeOpt.id, value: wanted })
        this.config = response.configOptions
      }
    }
  }

  private modeId() {
    const wanted = this.agent === "plan" ? "plan" : this.buildMode
    return this.modes?.availableModes.find((item) => item.id === wanted || item.id.slice(item.id.lastIndexOf("#") + 1) === wanted)?.id
  }

  private async blocks(prompt: Prompt): Promise<ContentBlock[]> {
    const images = this.init?.agentCapabilities?.promptCapabilities?.image
      ? await Promise.all(
          prompt.files
            .filter((file) => file.mime.startsWith("image/"))
            .map(async (file) => ({ type: "image", data: (await readFile(file.path)).toString("base64"), mimeType: file.mime }) as ContentBlock),
        )
      : []
    const linked = prompt.files
      .filter((file) => !file.mime.startsWith("image/") || images.length === 0)
      .map((file) => ({ type: "resource_link", uri: Bun.pathToFileURL(file.path).href, name: file.name ?? path.basename(file.path), mimeType: file.mime }) as ContentBlock)
    return [...(prompt.text ? [{ type: "text", text: prompt.text } as ContentBlock] : []), ...images, ...linked]
  }

  // ── Updates ──

  private update(notification: SessionNotification) {
    const update = notification.update
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (update.content.type !== "text" || !update.content.text) return
        const text = update.content.text
        this.activity()
        const kind = update.sessionUpdate === "agent_message_chunk" ? "text" : "thought"
        const part = (this.parts[kind] ??= { id: `${this.nativeId}:${++this.parts.count}`, text: "" })
        part.text += text
        this.host.emit({ type: kind === "text" ? "text.delta" : "reasoning.delta", id: part.id, delta: text })
        return
      }
      case "tool_call":
      case "tool_call_update": {
        if (this.routeTool(update)) return
        if (this.finishedTools.has(update.toolCallId)) return
        this.activity()
        const known = this.tools.has(update.toolCallId)
        const state = mergeTool(this.tools.get(update.toolCallId) ?? { toolCallId: update.toolCallId }, update)
        this.tools.set(update.toolCallId, state)
        if (this.driver.isChecklist(state)) {
          const todos = this.checklistOf(state)
          if (todos) this.todos(todos)
          return
        }
        this.closeParts()
        const finished = state.status === "completed" || state.status === "failed"
        const mapped = this.mapTool(state)
        if (!known) this.host.emit({ type: "tool.started", call: mapped })
        else if (!finished) this.host.emit({ type: "tool.updated", id: state.toolCallId, input: mapped.input })
        const ref = sessionRefOf(state.content)
        if (ref && this.subagents.has(ref)) {
          const tracked = this.subagents.get(state.toolCallId)
          if (tracked && !tracked.acp) {
            this.finishSubagent(tracked, { outcome: "succeeded" })
            this.subagents.delete(state.toolCallId)
          }
          this.host.emit({ type: "subagent.updated", id: ref, toolCallId: state.toolCallId })
        } else if (!ref) this.toolChanged(state, mapped, finished)
        if (finished) {
          const result = this.toolResult(state)
          const answers = this.answers.get(state.toolCallId)
          this.answers.delete(state.toolCallId)
          this.host.emit({
            type: "tool.done",
            id: state.toolCallId,
            ...result,
            ...(answers ? { metadata: { ...result.metadata, answers } } : {}),
            input: mapped.input,
          })
          this.tools.delete(state.toolCallId)
          this.finishedTools.add(state.toolCallId)
          if (!result.error) this.toolFinished(state)
        }
        return
      }
      case "plan":
        return this.todos(update.entries.map((entry) => ({ content: entry.content, status: entry.status })))
      case "usage_update": {
        if (this.repliesEndWithUsage) this.closeParts()
        let cost: number | undefined
        let nativeCost: number | undefined
        if (update.cost && update.cost.currency === "USD") {
          const prev = this.costSoFar
          const delta = Math.max(0, update.cost.amount - prev)
          this.costSoFar = Math.max(prev, update.cost.amount)
          if (delta > 0) cost = delta
          if (this.costSoFar > prev) nativeCost = this.costSoFar
        }
        this.host.emit({
          type: "usage",
          context: { input: update.used, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          contextWindow: update.size,
          ...(cost !== undefined ? { cost } : {}),
          ...(nativeCost !== undefined ? { nativeCost } : {}),
        })
        if (this.repliesEndWithUsage) {
          if (this.steered.size) this.replyEnded = true
          // A turn the agent started itself has no prompt to answer; it ends once the agent goes quiet.
          this.settleWake()
        }
        return
      }
      case "available_commands_update":
        return this.setCommands(update.availableCommands)
      case "current_mode_update":
        if (this.modes) this.modes = { ...this.modes, currentModeId: update.currentModeId }
        return
      case "config_option_update":
        this.config = update.configOptions
        return
      case "session_info_update":
        if (update.title) this.host.emit({ type: "title", title: update.title })
        return
      case "subagent_update":
        return this.handleSubagentUpdate(update)
    }
  }

  private handleSubagentUpdate(update: Extract<SessionNotification["update"], { sessionUpdate: "subagent_update" }>, parentId?: string) {
    this.acpSubagents = true
    this.acpSubagentsSeen()
    const id = update.sessionId
    const title = update.description?.trim() || update.title?.trim() || undefined
    const agent = update.description?.trim() && update.title?.trim() ? update.title.trim() : undefined
    const canCancel = update.capabilities === null ? false : update.capabilities !== undefined ? Boolean(update.capabilities.cancel) : undefined
    const state = update.state
    const isIdle = state?.state === "idle"
    const isRunning = state?.state === "running" || state?.state === "requires_action"
    const existing = this.subagents.get(id)
    if (!existing) {
      const child = this.addSubagent({ id, acp: true, canCancel: Boolean(canCancel), running: !isIdle })
      this.host.emit({ type: "subagent.started", id, ...(parentId ? { parentId } : {}), ...(title ? { title } : {}), agent: agent ?? this.name })
      if (isIdle) this.finishSubagent(child, idleOutcome(state))
      return
    }
    if (canCancel !== undefined) existing.canCancel = canCancel
    if (isIdle) {
      if (title || agent) this.host.emit({ type: "subagent.updated", id, ...(title ? { title } : {}), ...(agent ? { agent } : {}) })
      this.finishSubagent(existing, idleOutcome(state))
      return
    }
    if (isRunning && !existing.running) existing.running = true
    if (title || agent || isRunning) {
      this.host.emit({ type: "subagent.updated", id, ...(title ? { title } : {}), ...(agent ? { agent } : {}), ...(isRunning ? { status: "running" } : {}) })
    }
  }

  /** Registers a child; its events are announced by the caller. */
  protected addSubagent(input: Omit<AcpSubagent, "tools" | "finishedTools" | "parts">): AcpSubagent {
    const child: AcpSubagent = { ...input, tools: new Map(), finishedTools: new Set(), parts: { count: 0 } }
    this.subagents.set(child.id, child)
    return child
  }

  protected updateSubagent(child: AcpSubagent, notification: SessionNotification) {
    const update = notification.update
    const emit = (event: DriverEvent) => this.host.emit({ type: "subagent.event", id: child.id, event })
    const closeParts = () => {
      for (const kind of ["text", "thought"] as const) {
        const part = child.parts[kind]
        if (part) emit({ type: kind === "text" ? "text.done" : "reasoning.done", id: part.id, text: part.text })
        child.parts[kind] = undefined
      }
    }
    const wake = () => {
      if (child.running) return
      child.running = true
      this.host.emit({ type: "subagent.updated", id: child.id, status: "running" })
      this.subagentRunning(child)
    }
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (update.content.type !== "text" || !update.content.text) return
        const text = update.content.text
        wake()
        const kind = update.sessionUpdate === "agent_message_chunk" ? "text" : "thought"
        const part = (child.parts[kind] ??= { id: `${child.id}:${++child.parts.count}`, text: "" })
        part.text += text
        if (kind === "text") child.lastText = part.text
        emit({ type: kind === "text" ? "text.delta" : "reasoning.delta", id: part.id, delta: text })
        return
      }
      case "tool_call":
      case "tool_call_update": {
        if (child.finishedTools.has(update.toolCallId)) return
        wake()
        const known = child.tools.has(update.toolCallId)
        const state = mergeTool(child.tools.get(update.toolCallId) ?? { toolCallId: update.toolCallId }, update)
        child.tools.set(update.toolCallId, state)
        if (this.driver.isChecklist(state)) {
          const todos = this.checklistOf(state)
          if (todos) this.subagentTodos(child, todos)
          return
        }
        closeParts()
        const finished = state.status === "completed" || state.status === "failed"
        const mapped = this.mapTool(state)
        if (!known) emit({ type: "tool.started", call: mapped })
        else if (!finished) emit({ type: "tool.updated", id: state.toolCallId, input: mapped.input })
        const ref = sessionRefOf(state.content)
        if (ref && this.subagents.has(ref)) this.host.emit({ type: "subagent.updated", id: ref, toolCallId: state.toolCallId })
        if (finished) {
          emit({ type: "tool.done", id: state.toolCallId, ...this.toolResult(state), input: mapped.input })
          child.tools.delete(state.toolCallId)
          child.finishedTools.add(state.toolCallId)
        }
        return
      }
      case "plan":
        return this.subagentTodos(child, update.entries.map((entry) => ({ content: entry.content, status: entry.status })))
      case "usage_update":
        closeParts()
        emit({ type: "usage", context: { input: update.used, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, contextWindow: update.size })
        return
      case "session_info_update":
        if (update.title) this.host.emit({ type: "subagent.updated", id: child.id, title: update.title })
        return
      case "subagent_update":
        return this.handleSubagentUpdate(update, child.id)
    }
  }

  private subagentTodos(child: AcpSubagent, todos: Todo[]) {
    const emit = (event: DriverEvent) => this.host.emit({ type: "subagent.event", id: child.id, event })
    if (!child.plan) {
      child.plan = `steps-${crypto.randomUUID()}`
      emit({ type: "tool.started", call: { id: child.plan, name: "todowrite", input: { todos }, native: { name: "todowrite", input: { todos } } } })
    } else emit({ type: "tool.updated", id: child.plan, input: { todos } })
  }

  protected finishSubagent(child: AcpSubagent, input: { outcome: "succeeded" | "failed" | "interrupted"; summary?: string; error?: string }) {
    if (!child.running) return
    child.running = false
    for (const kind of ["text", "thought"] as const) {
      const part = child.parts[kind]
      if (part) this.host.emit({ type: "subagent.event", id: child.id, event: { type: kind === "text" ? "text.done" : "reasoning.done", id: part.id, text: part.text } })
      child.parts[kind] = undefined
    }
    child.tools.clear()
    child.finishedTools.clear()
    child.tail = undefined
    child.lastText = undefined
    child.prompt = undefined
    if (child.plan) {
      this.host.emit({ type: "subagent.event", id: child.id, event: { type: "tool.done", id: child.plan, output: "Checklist" } })
      child.plan = undefined
    }
    this.host.emit({ type: "subagent.done", id: child.id, ...input })
    this.subagentFinished()
  }

  private finishAllSubagents() {
    for (const child of this.subagents.values()) {
      if (child.running) this.finishSubagent(child, { outcome: "interrupted" })
    }
    this.subagents.clear()
  }

  /** Output from the harness: starts a turn it began itself, and places steered prompts read after a finished reply. */
  protected activity() {
    clearTimeout(this.wakeTimer)
    this.wakeTimer = undefined
    if (!this.running) this.beginTurn()
    if (this.replyEnded && this.steered.size) {
      for (const id of this.steered) this.host.emit({ type: "prompt.delivered", promptId: id })
      this.steered.clear()
      this.replyEnded = false
    }
  }

  protected closeParts() {
    for (const kind of ["text", "thought"] as const) {
      const part = this.parts[kind]
      if (part) this.host.emit({ type: kind === "text" ? "text.done" : "reasoning.done", id: part.id, text: part.text })
      this.parts[kind] = undefined
    }
  }

  /** The checklist as the todo list, one per turn. */
  private todos(todos: Todo[]) {
    if (!this.plan) {
      this.plan = `steps-${crypto.randomUUID()}`
      this.host.emit({ type: "tool.started", call: { id: this.plan, name: "todowrite", input: { todos }, native: { name: "todowrite", input: { todos } } } })
    } else this.host.emit({ type: "tool.updated", id: this.plan, input: { todos } })
  }

  // ── Requests from the harness ──

  /** Tracks an approval or question so an interrupt can withdraw it. */
  protected async withApproval<T>(signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    if (signal.aborted) controller.abort()
    else signal.addEventListener("abort", onAbort, { once: true })
    this.approvals.add(controller)
    try {
      return await run(controller.signal)
    } finally {
      signal.removeEventListener("abort", onAbort)
      this.removeApproval(controller)
    }
  }

  private permission(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    return this.withApproval(signal, async (signal) => {
      const special = await this.specialPermission(params, signal)
      if (special) return special
      const known = this.knownTool(params)
      const state = mergeTool({ ...(known ?? {}), toolCallId: params.toolCall.toolCallId }, params.toolCall)
      const answer = await this.host.permission(this.mapTool(state), signal)
      if (signal.aborted) return { outcome: { outcome: "cancelled" } }
      // Never select allow_always / reject_always so the harness can't bypass Mi's rules permanently.
      const wanted = answer.allow ? "allow_once" : "reject_once"
      const chosen = params.options.find((item) => item.kind === wanted)
      if (!chosen) {
        this.host.log(`${this.name} offered no single-use permission option; cancelling`, { wanted, kinds: params.options.map((item) => item.kind) })
        return { outcome: { outcome: "cancelled" } }
      }
      return { outcome: { outcome: "selected", optionId: chosen.optionId } }
    })
  }

  private elicit(request: ElicitationRequest, signal: AbortSignal) {
    return this.withApproval(signal, async (signal) => {
      const special = await this.specialElicitation(request, signal)
      if (special) return special as never
      const elicitation = {
        server: this.name,
        message: request.message,
        ...(request.mode === "url" ? { url: request.url ?? "" } : { schema: request.requestedSchema }),
      }
      const form = elicitationForm(elicitation)
      if (form.fields.length === 0) return { action: "decline" } as never
      return elicitationResult(elicitation, await this.host.question(form, signal)) as never
    })
  }
}

export type ToolUpdate = Extract<SessionNotification["update"], { sessionUpdate: "tool_call" | "tool_call_update" }>

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────

/** Mi's MCP servers in ACP's shape; harnesses add them to their own. */
export const acpMcp = (servers: ReadonlyArray<McpServer> = []): McpServerAcp[] =>
  servers.map((server) =>
    server.type === "local"
      ? { name: server.name, command: server.command, args: server.args, env: pairs(server.env) }
      : { type: "http", name: server.name, url: server.url, headers: pairs(server.headers) },
  )

const pairs = (record: Record<string, string>) => Object.entries(record).map(([name, value]) => ({ name, value }))

/** A stored session's replayed history as Mi messages. */
class Transcript {
  private readonly list: Array<{ role: "user" | "assistant"; text: string; reasoning: string; tools: Map<string, AcpToolState> }> = []

  add(notification: SessionNotification) {
    const update = notification.update
    if (update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
      if (update.content.type !== "text" || !update.content.text) return
      const role = update.sessionUpdate === "user_message_chunk" ? "user" : "assistant"
      let last = this.list.at(-1)
      if (!last || last.role !== role) this.list.push((last = { role, text: "", reasoning: "", tools: new Map() }))
      if (update.sessionUpdate === "agent_thought_chunk") last.reasoning += update.content.text
      else last.text += update.content.text
      return
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      let last = this.list.at(-1)
      if (!last || last.role !== "assistant") this.list.push((last = { role: "assistant", text: "", reasoning: "", tools: new Map() }))
      last.tools.set(update.toolCallId, mergeTool(last.tools.get(update.toolCallId) ?? { toolCallId: update.toolCallId }, update))
    }
  }

  messages(driver: AcpDriver): NativeMessage[] {
    const out: NativeMessage[] = []
    for (const entry of this.list) {
      const tools = [...entry.tools.values()].filter((state) => !driver.isChecklist(state)).map((state) => ({ ...driver.mapTool(state), ...acpToolResult(state) }))
      if (!entry.text && !entry.reasoning && tools.length === 0) continue
      out.push({
        id: String(out.length),
        role: entry.role,
        time: 0,
        ...(entry.text ? { text: entry.text } : {}),
        ...(entry.reasoning ? { reasoning: entry.reasoning } : {}),
        ...(tools.length ? { tools } : {}),
      })
    }
    return out
  }
}

/** Runs the harness and connects `app` to its stdio. */
function spawnLink(app: ClientApp, command: string[], options: { cwd: string; env: Record<string, string>; killTimeoutMs?: number }): Link {
  if (!acpSdk) throw new Error("ACP SDK not loaded")
  const proc = Bun.spawn(command, { cwd: options.cwd, env: options.env, stdin: "pipe", stdout: "pipe", stderr: "ignore" })
  const toAgent = new WritableStream<Uint8Array>({
    write: (chunk) => {
      proc.stdin.write(chunk)
      proc.stdin.flush()
    },
  })
  const connection = app.connect(acpSdk.ndJsonStream(toAgent, jsonLines(proc.stdout as ReadableStream<Uint8Array>)))
  const exited = proc.exited.then(() => {})
  return {
    connection,
    exited,
    close: async () => {
      try {
        proc.stdin.end()
      } catch {}
      proc.kill()
      const killed = setTimeout(() => proc.kill("SIGKILL"), options.killTimeoutMs ?? 3_000)
      await exited
      clearTimeout(killed)
    },
  }
}

/** stdout without lines that aren't JSON (some harnesses print sign-in links or banners there). */
export function jsonLines(stream: ReadableStream<Uint8Array>, maxLineBytes = MAX_LINE_BYTES): ReadableStream<Uint8Array> {
  let chunks: Uint8Array[] = []
  let buffered = 0
  let dropping = false
  const startsWithBrace = (line: Uint8Array): boolean => {
    for (let i = 0; i < line.length; i++) {
      const b = line[i]!
      if (b === 0x20 || b === 0x09 || b === 0x0d) continue
      return b === 0x7b
    }
    return false
  }
  const concatPending = (tail: Uint8Array): Uint8Array => {
    if (chunks.length === 0) return tail
    const out = new Uint8Array(buffered + tail.length)
    let offset = 0
    for (const part of chunks) {
      out.set(part, offset)
      offset += part.length
    }
    out.set(tail, offset)
    chunks = []
    buffered = 0
    return out
  }
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        let start = 0
        for (let i = 0; i < chunk.length; i++) {
          if (chunk[i] !== 0x0a) continue
          const slice = chunk.subarray(start, i + 1)
          start = i + 1
          if (dropping) {
            dropping = false
            continue
          }
          if (buffered + slice.byteLength > maxLineBytes) {
            chunks = []
            buffered = 0
            continue
          }
          const line = concatPending(slice)
          if (startsWithBrace(line)) controller.enqueue(line)
        }
        if (start < chunk.length) {
          if (dropping) return
          const rest = chunk.subarray(start)
          if (buffered + rest.length > maxLineBytes) {
            chunks = []
            buffered = 0
            dropping = true
          } else {
            // Copy slice so retaining partial line doesn't pin a larger backing buffer.
            chunks.push(rest.slice())
            buffered += rest.length
          }
        }
      },
      flush(controller) {
        if (!dropping && buffered > 0) {
          const line = concatPending(new Uint8Array(0))
          if (startsWithBrace(line)) controller.enqueue(line)
        }
        chunks = []
        buffered = 0
      },
    }),
  )
}

async function initialize(link: Link, extra: Record<string, unknown>): Promise<InitializeResponse> {
  return link.connection.agent.request("initialize", {
    protocolVersion: 1,
    // Reads and edits stay the harness's own: advertising writes swaps diff edits for whole-file writes.
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...extra },
    clientInfo: CLIENT_INFO,
  })
}

type SelectOptions = Extract<SessionConfigOption, { type: "select" }>["options"]
export const flatOptions = (options: SelectOptions) =>
  options.flatMap((entry) => ("value" in entry ? [entry] : entry.options)) as Array<{ value: string; name: string; description?: string | null }>

/** The reasoning effort option; agents file it under `thought_level`, `thinking`, `effort`, or `effortLevel`. */
export const isEffortOption = (option: SessionConfigOption) =>
  option.type === "select" &&
  (option.category === "thought_level" ||
    option.category === "thinking" ||
    option.id === "effort" ||
    option.id === "effortLevel" ||
    option.id === "reasoning_effort")

function modelState(value: unknown): { availableModels: Array<{ modelId: string; name?: string }>; currentModelId: string } | undefined {
  const state = value as { availableModels?: unknown; currentModelId?: unknown } | null | undefined
  if (!state || !Array.isArray(state.availableModels) || typeof state.currentModelId !== "string") return undefined
  return state as never
}

/** A session's models: from its model config option, else ACP's model state; efforts from its effort option. */
export function modelsOf(session: { configOptions?: ReadonlyArray<SessionConfigOption> | null; models?: unknown }): { models: ModelInfo[]; current?: string } {
  const config = session.configOptions
  const model = config?.find((option) => option.id === "model" || option.category === "model")
  const thinking = config?.find(isEffortOption)
  const variants = thinking?.type === "select" ? flatOptions(thinking.options).map((option) => option.value) : undefined
  const extra = variants?.length ? { variants } : {}
  if (model?.type === "select") {
    return { models: flatOptions(model.options).map((option) => ({ id: option.value, name: option.name, ...extra })), current: model.currentValue }
  }
  const state = modelState(session.models)
  if (!state) return { models: [] }
  return { models: state.availableModels.map((item) => ({ id: item.modelId, name: item.name ?? item.modelId, ...extra })), current: state.currentModelId }
}

function idleOutcome(state: Record<string, unknown>): { outcome: "succeeded" | "failed" | "interrupted"; error?: string } {
  const stopReason = typeof state.stopReason === "string" ? state.stopReason : undefined
  if (stopReason === "cancelled") return { outcome: "interrupted" }
  if (stopReason === "error" || stopReason === "refusal") {
    const err = state.error && typeof state.error === "object" ? (state.error as { message?: unknown }).message : undefined
    return { outcome: "failed", ...(typeof err === "string" && err ? { error: err } : {}) }
  }
  return { outcome: "succeeded" }
}
