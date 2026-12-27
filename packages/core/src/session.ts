// One Mi session while the host has it open: its record and transcript, the harness session it runs on, and what it
// waits on (a turn, permission requests, questions, queued prompts). Driver events become OpenCode messages here;
// every change becomes events for the TUIs through the view diff.
import { spawn, type ChildProcess } from "node:child_process"
import type {
  FormInfo,
  PermissionRequest,
  SessionInboxUser,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  TokenUsageInfo,
} from "@opencode/client"
import type { StartAgent } from "./agents"
import type { Checkpoints } from "./checkpoints"
import { extractMiToolName, isMiTool } from "./delegation"
import { diffSession, type CoreEvent } from "./diff"
import type { Attachment, CommandInfo, Driver, DriverEvent, DriverHost, DriverSession, PermissionAnswer, ToolCall, UsageWindow } from "./driver"
import { countEntries, renderHandoff, transcriptMessages } from "./handoff"
import { newId } from "./ids"
import type { McpServer } from "./mcp"
import {
  blockedMessage,
  describe,
  evaluate,
  judge,
  PLAN_MUTATION_PERMISSIONS,
  PLAN_READ_ONLY_PERMISSIONS,
  policyFor,
  type Policy,
  type ResolvedSandbox,
  type Rule,
} from "./permissions"
import type { NativeRef, SessionRecord, StatsEvent, Store, TurnRecord } from "./store"
import { subjectFor, type Subject } from "./subject"
import { ZERO_TOKENS, type SessionView } from "./view"

export interface SessionDeps {
  readonly store: Store
  readonly checkpoints: Checkpoints
  driver(harness: string): Driver | undefined
  /** The user's and the project's permission rules, read for each decision. */
  rules(directory: string): Promise<{ user: Rule[]; project: Rule[]; projectLocal?: Rule[] }>
  /** Resolves OS sandbox policy for this session's access level (`config.json` `sandbox`). */
  sandbox?(access: "full" | "project"): Promise<ResolvedSandbox>
  /** Persists user-approved permission rules to `.mi/permissions.local.json` or `config.json`. */
  persistPermission?(scope: "project" | "global", directory: string, entries: ReadonlyArray<Rule>): void
  /** Mi's own MCP servers, read when a harness session starts. */
  mcpServers(): Promise<{ servers: McpServer[]; subagents: boolean; sessionTools: boolean; miMcp?: boolean }>
  /** The user's custom agent by name, as `harness` gets it; undefined when there is none of that name. */
  customAgent?(name: string, harness: string): Promise<StartAgent | undefined>
  /** A harness reported its plan's usage windows. */
  limits(harness: string, windows: ReadonlyArray<UsageWindow>): void
  /** A harness reported the slash commands a session takes (ACP harnesses report them only per session). */
  commands(harness: string, commands: ReadonlyArray<CommandInfo>): void
  /** A harness reported a model's context window. */
  contextWindow(harness: string, model: string, window: number): void
  /** Creates a child session for a harness-native subagent. */
  createChild?(input: { parent: string; harness: string; model: string; title: string; agent?: string }): LiveSession
  /** Opens an existing session by ID (used if a finished native subagent resumes). */
  openSession?(id: string): LiveSession | undefined
  /** Optional fallback title generator when a harness does not emit a native session title. */
  generateTitle?(input: { prompt: string; reply: string }): Promise<string | undefined>
  /** Grace period (ms) before running fallback title generation so native harness titles win (default 2000). */
  readonly titleDelayMs?: number
  /** Override how often view diffs flush to listeners (default 30ms). */
  readonly flushMs?: number
  /** Checks whether a Mi MCP tool name (from a plugin/custom tool) handles its own authorization via `ctx.authorize`. */
  isSelfAuthorizedTool?(toolName: string, directory: string): Promise<boolean> | boolean
  /** Extra environment variables for harness processes and `!` shell commands (transparent SUDO_ASKPASS). */
  sudoEnv?(basePath?: string): Record<string, string> | undefined
  /** Lifecycle notifications for host plugins. */
  onTurnStarted?(input: { sessionId: string; directory: string; harness: string; prompt: string }): void
  onTurnCompleted?(input: { sessionId: string; directory: string; harness: string; outcome: string }): void
  onToolCompleted?(input: { sessionId: string; directory: string; tool: string; ok: boolean }): void
  /** Called once the session has been idle long enough to release its driver and memory. */
  onIdle?(): void
  /** Called when a fresh driver process starts or finishes a turn so Core can cap concurrent idle drivers. */
  onDriverActivity?(): void
  readonly idleCloseMs?: number
  emit(events: ReadonlyArray<CoreEvent>): void
  log(message: string, extra?: unknown): void
}

export interface PromptInput {
  readonly id: string
  readonly text: string
  /** Files for the harness. */
  readonly files: ReadonlyArray<Attachment>
  /** The files as the transcript shows them. */
  readonly shown?: ReadonlyArray<unknown>
  readonly delivery: "steer" | "queue"
}

/** How Mi's rules settled a tool call; kept on the tool part's metadata. */
interface Decision {
  readonly effect: "allow" | "deny" | "ask"
  readonly rule?: string
  readonly message?: string
  /** The user answered a prompt about the call, after this many milliseconds. */
  readonly waited?: number
}

type Assistant = SessionMessageAssistant
type Tool = SessionMessageAssistantTool
type Part = Assistant["content"][number]

interface Turn {
  /** The prompt (or compaction request) that started it; none when the harness started it. */
  readonly promptId?: string
  /** Index of the assistant message output goes to, until a steered prompt or a notice ends that step. */
  step?: number
  /** Driver part and tool IDs → where they are. */
  readonly parts: Map<string, { message: number; part: number }>
  record?: TurnRecord
  /** For the turn's stats event. */
  readonly started: number
  readonly usage: TurnUsage
  /** The user interrupted this turn: late permission/question checks must not block. */
  interrupted?: boolean
}

/**
 * A turn's model requests. Harnesses report a request's usage more than once as it streams (the same prompt tokens,
 * growing output), so a report with other prompt tokens is the next request.
 */
interface TurnUsage {
  cost: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  uncachedInput: number
  reasoning: number
  requests: number
  last?: TokenUsageInfo
}

const promptTokens = (tokens: TokenUsageInfo) => tokens.input + tokens.cache.read + tokens.cache.write

function addUsage(usage: TurnUsage, tokens: TokenUsageInfo) {
  if (!usage.last || promptTokens(usage.last) !== promptTokens(tokens)) {
    if (usage.last) {
      usage.input += promptTokens(usage.last)
      usage.output += usage.last.output + usage.last.reasoning
      usage.cacheRead += usage.last.cache.read
      usage.cacheWrite += usage.last.cache.write
      usage.uncachedInput += usage.last.input
      usage.reasoning += usage.last.reasoning
    }
    usage.requests++
  }
  usage.last = tokens
}

function usageTotals(usage: TurnUsage) {
  const last = usage.last
  return {
    input: usage.input + (last ? promptTokens(last) : 0),
    output: usage.output + (last ? last.output + last.reasoning : 0),
    cacheRead: usage.cacheRead + (last ? last.cache.read : 0),
    cacheWrite: usage.cacheWrite + (last ? last.cache.write : 0),
    uncachedInput: usage.uncachedInput + (last ? last.input : 0),
    reasoning: usage.reasoning + (last ? last.reasoning : 0),
  }
}

interface Waiting<T> {
  readonly resolve: (value: T) => void
}

/** A subagent the session's agent started with Mi's `subagent` tool, for its tool part. */
export interface SubagentLink {
  readonly session: string
  readonly harness: string
  readonly harnessName: string
  readonly model: string
  readonly prompt: string
  readonly description?: string
}

type TurnResult = { outcome: "succeeded" | "failed" | "interrupted"; text: string; error?: string }

/** What Mi's writer (a utility turn) may do: read the project. */
const UTILITY_ACTIONS = ["read", "glob", "grep"]

/** Messages written at most this often while a turn streams; always at its end. */
const SAVE_MS = 1_000
/** Changes reach the TUIs at most this often. */
const FLUSH_MS = 30
/** Output of a `!` command kept in the transcript and handed to the next prompt. */
const SHELL_OUTPUT_CHARS = 30_000
/** Maximum size of a single completed tool output kept in memory and SQLite. */
const MAX_TOOL_OUTPUT_CHARS = 256 * 1024
/** A harness session nobody used for this long is closed; the next prompt resumes it. */
/** Close an idle harness driver after 5 minutes to avoid accumulating dormant subprocesses in memory. */
const IDLE_CLOSE_MS = 5 * 60_000

function capToolOutput(output: string): string {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) return output
  const half = Math.floor(MAX_TOOL_OUTPUT_CHARS / 2)
  const omitted = output.length - half * 2
  return `${output.slice(0, half)}\n\n[... ${omitted.toLocaleString()} characters omitted ...]\n\n${output.slice(-half)}`
}

export class LiveSession {
  messages: SessionMessageInfo[]
  /** The open harness session, and the custom agent it runs as. */
  private driver: { harness: string; session: DriverSession; host: DriverHost; subagents: boolean; sessionTools: boolean; miMcp: boolean; agent?: string } | undefined
  private turn: Turn | undefined
  private queued: Array<PromptInput & { time: number }> = []
  private readonly started: string[] = []
  private readonly permissions = new Map<string, { request: PermissionRequest; subject: ReturnType<typeof subjectFor>; done: Waiting<PermissionAnswer> }>()
  private readonly forms = new Map<string, { form: FormInfo; done: Waiting<Record<string, unknown> | undefined> }>()
  private readonly decisions = new Map<string, Decision>()
  private shown: SessionView | undefined
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private titleTimer: ReturnType<typeof setTimeout> | undefined
  /** True once a harness emitted a native session title (so Mi's fallback title generator stands down). */
  private harnessNamed = false
  private titleAttempted = false
  /** The first message index not yet written. */
  private unsaved: number
  /** Number of message rows currently persisted in SQLite (avoids redundant DELETEs when growing). */
  private savedCount: number
  /** Coalesced streaming deltas waiting for the next 30ms flush or structural update. */
  private readonly pendingDeltas = new Map<string, { type: "text" | "reasoning"; delta: string }>()
  private outcome: SessionInfo["outcome"]
  private busySince: number | undefined
  private idleSince: number | undefined
  /** Prompts, compactions and undo run one after another, so two turns never start at once. */
  private chain: Promise<unknown> = Promise.resolve()
  /** Number of serialized operations currently queued or running (prevents mid-operation idle eviction). */
  private pendingOps = 0
  /** Prevents concurrent idle evictions from racing with each other. */
  private evicting = false
  /** Serializes driver close operations so a fresh driver never races with a closing one. */
  private closing: Promise<void> = Promise.resolve()
  /** Serializes driver configure() updates so prompts never race with mode/agent toggles. */
  private configuring: Promise<void> = Promise.resolve()
  /** The user stopped the session: queued prompts wait until they send the next one. */
  private halted = false
  /** Writing the last turn's changed files; undo, diff and fork wait for it. */
  private recording: Promise<void> = Promise.resolve()
  /** A running `!` command, which interrupt stops. */
  private shellProc: ChildProcess | undefined
  /** The session was deleted: nothing writes it again. */
  private disposed = false
  /** The session was evicted from Core's live map: detached callbacks must not write over a reopened session. */
  private evicted = false
  /** Subagents started before the harness reported the tool call that started them. */
  private subagentLinks: SubagentLink[] = []
  /** Active harness-native subagents running under this session, keyed by harness-local ID. */
  private readonly nativeSubagents = new Map<string, { session: LiveSession; parent: LiveSession }>()
  /** Finished native subagent IDs kept as lightweight strings so completed child LiveSessions can be GC'd. */
  private readonly nativeSubagentRefs = new Map<string, { sessionId: string; parentId: string }>()
  /** Tool call IDs whose native subagent was announced before `tool.started` arrived. */
  private readonly pendingNativeLinks = new Map<string, { sessionId: string; description?: string; agent?: string }>()
  /** For a mirrored native subagent session: stops it through its parent driver. */
  private mirrorStop: (() => Promise<void>) | undefined
  /** The agent asked (Mi's `switch_harness`) to hand the session to another harness when its turn ends. */
  private switchTo: { harness: string; model: string; prompt?: string } | undefined
  /** `run` callers waiting for the turn to end. */
  private turnWaiters: Array<(result: TurnResult) => void> = []
  /** Callers waiting for an active `!` shell command to finish. */
  private shellWaiters: Array<() => void> = []

  constructor(
    readonly record: SessionRecord,
    private readonly deps: SessionDeps,
  ) {
    this.messages = deps.store.messages(record.id)
    this.unsaved = this.messages.length
    this.savedCount = this.messages.length
    this.settleInterrupted()
    this.shown = this.view()
    this.scheduleIdleClose()
    this.deps.onDriverActivity?.()
  }

  get id() {
    return this.record.id
  }

  get busy() {
    return this.turn !== undefined || this.shellProc !== undefined
  }

  // ── View ─────────────────────────────────────────────────────────────────────────────────

  info(): SessionInfo {
    const { record } = this
    return {
      id: record.id,
      projectID: `proj_${Bun.hash(record.project ?? record.directory).toString(16)}`,
      title: record.title,
      agent: record.agent,
      model: { providerID: record.harness, id: record.model, ...(record.variant ? { variant: record.variant } : {}) },
      cost: record.cost,
      tokens: record.context?.tokens ?? ZERO_TOKENS,
      location: { directory: record.directory },
      metadata: { permissionMode: record.mode, ...(record.customAgent ? { customAgent: record.customAgent } : {}) },
      ...(record.parent ? { parentID: record.parent } : {}),
      time: {
        created: record.created,
        updated: record.updated,
        ...(this.busySince ? { busy: this.busySince } : {}),
        ...(this.idleSince && !this.turn ? { idle: this.idleSince } : {}),
        ...(record.archived ? { archived: record.archived } : {}),
      },
      ...(this.outcome && !this.turn ? { outcome: this.outcome } : {}),
      ...(record.revert ? { revert: { messageID: record.revert.messageID } } : {}),
    } as SessionInfo
  }

  view(): SessionView {
    this.drainPendingDeltas()
    return {
      info: this.info(),
      messages: this.messages,
      permissions: [...this.permissions.values()].map((item) => item.request),
      forms: [...this.forms.values()].map((item) => item.form),
      queued: this.queued.map(
        (item): SessionInboxUser =>
          ({
            id: item.id,
            sessionID: this.id,
            time: { created: item.time },
            type: "user",
            delivery: item.delivery,
            payload: { text: item.text, ...(item.shown?.length ? { files: item.shown } : {}) },
          }) as SessionInboxUser,
      ),
      started: this.started,
      busy: this.busy,
      shells: [],
    }
  }

  /** Sends the TUIs what changed, soon. */
  private changed() {
    this.flushTimer ??= setTimeout(() => this.flush(), this.deps.flushMs ?? FLUSH_MS)
  }

  flush() {
    clearTimeout(this.flushTimer)
    this.flushTimer = undefined
    const next = this.view()
    const events = diffSession(this.shown, next)
    this.shown = next
    if (events.length) this.deps.emit(events.map((event) => ({ ...event, location: { directory: this.record.directory } })))
  }

  /** Writes the record and the messages that changed, soon (or now). */
  save(now = false) {
    if (this.disposed || this.evicted) return
    if (!now) {
      this.saveTimer ??= setTimeout(() => this.save(true), SAVE_MS)
      return
    }
    clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    this.drainPendingDeltas()
    this.record.updated = Date.now()
    const from = Math.min(this.unsaved, this.messages.length)
    const truncated = this.messages.length < this.savedCount
    this.deps.store.saveSessionAndMessages(this.record, this.messages, from, truncated)
    this.unsaved = this.messages.length
    this.savedCount = this.messages.length
  }

  /** Applies coalesced streaming deltas in one batch instead of cloning messages[] per token. */
  private drainPendingDeltas() {
    if (this.pendingDeltas.size === 0) return
    const entries = [...this.pendingDeltas.entries()]
    this.pendingDeltas.clear()
    for (const [id, item] of entries) {
      this.editPart(
        id,
        () => ({ type: item.type, text: "", ...(item.type === "reasoning" ? { time: { created: Date.now() } } : {}) }) as Part,
        (part) => ({ ...part, text: (part as { text: string }).text + item.delta }) as Part,
      )
    }
  }

  /** Marks messages from `index` on as changed. */
  private dirty(index: number) {
    this.unsaved = Math.min(this.unsaved, index)
    this.save()
    this.changed()
  }

  // ── Record changes ───────────────────────────────────────────────────────────────────────

  /**
   * `customAgent` undefined clears it. A harness session keeps the custom agent it started with: picking another
   * starts a fresh one at the next turn (`ensureDriver`).
   */
  async update(change: Partial<Pick<SessionRecord, "title" | "named" | "archived" | "mode" | "agent" | "customAgent">>) {
    Object.assign(this.record, change)
    if (change.named) {
      clearTimeout(this.titleTimer)
      this.titleTimer = undefined
    }
    if ("archived" in change && change.archived === undefined) delete this.record.archived
    if ("customAgent" in change && change.customAgent === undefined) delete this.record.customAgent
    this.save(true)
    this.changed()
    if (change.agent || change.mode) {
      const run = this.configuring.then(async () => {
        const config: { agent?: "plan" | "build"; access?: "full" | "project"; sandbox?: ResolvedSandbox } = {}
        if (change.agent) config.agent = change.agent === "plan" ? "plan" : "build"
        if (change.mode) {
          const access = change.mode === "full-access" ? "full" : "project"
          config.access = access
          const sandbox = await this.deps.sandbox?.(access)
          if (sandbox) config.sandbox = sandbox
        }
        await this.driver?.session.configure(config).catch(() => {})
        this.reconsider()
      })
      this.configuring = run.catch(() => {})
      await run
    }
  }

  /** The model for the next prompt. Another harness takes over at the next prompt, with the transcript handed to it. */
  async setModel(input: { harness: string; model: string; variant?: string }) {
    const { record } = this
    const harnessChanged = input.harness !== record.harness
    record.harness = input.harness
    record.model = input.model
    if (input.variant) record.variant = input.variant
    else delete record.variant
    if (!harnessChanged) await this.driver?.session.configure({ model: input.model, ...(input.variant ? { variant: input.variant } : {}) }).catch(() => {})
    this.save(true)
    this.changed()
  }

  // ── Prompts ──────────────────────────────────────────────────────────────────────────────

  private serial<T>(run: () => Promise<T>): Promise<T> {
    this.pendingOps++
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    const wrapped = async () => {
      try {
        return await run()
      } finally {
        this.pendingOps--
        if (this.pendingOps === 0 && !this.turn && !this.disposed && !this.evicted) {
          this.scheduleIdleClose()
          if (this.hasDriver) this.deps.onDriverActivity?.()
        }
      }
    }
    const next = this.chain.then(wrapped, wrapped)
    this.chain = next.catch(() => {})
    return next
  }

  prompt(input: PromptInput) {
    return this.serial(() => this.promptNow(input))
  }

  private async promptNow(input: PromptInput) {
    this.halted = false
    if (this.record.revert) await this.commitRevertNow()
    if (this.turn) {
      const delivery = input.delivery === "steer" && !this.driver ? "queue" : input.delivery
      const entry = { ...input, delivery, time: Date.now() }
      this.queued.push(entry)
      this.changed()
      // Steered prompts go to the harness now; it reads them at its next step.
      if (delivery === "steer") {
        const pending = this.record.pending
        const context = this.takeContext()
        try {
          await this.driver!.session.prompt({ id: input.id, text: [context, input.text].filter(Boolean).join("\n\n"), files: input.files })
        } catch (error) {
          this.restoreContext(pending)
          const index = this.queued.indexOf(entry)
          if (index >= 0) this.queued.splice(index, 1)
          this.changed()
          throw error
        }
      }
      return
    }
    await this.startTurn(input, "user")
  }

  /** Runs a prompt to the end of its turn (a subagent's task): its outcome and the last reply. */
  async run(input: PromptInput, signal?: AbortSignal): Promise<TurnResult> {
    if (signal?.aborted) return { outcome: "interrupted", text: "" }
    let waiter!: (result: TurnResult) => void
    const done = new Promise<TurnResult>((resolve) => {
      waiter = resolve
      this.turnWaiters.push(resolve)
    })
    let interrupted = false
    const stop = () => {
      if (interrupted || !this.turn) return
      interrupted = true
      void this.interrupt()
    }
    signal?.addEventListener("abort", stop, { once: true })
    try {
      await this.prompt(input)
      if (signal?.aborted) stop()
      return await done
    } catch (error) {
      const index = this.turnWaiters.indexOf(waiter)
      if (index >= 0) this.turnWaiters.splice(index, 1)
      throw error
    } finally {
      signal?.removeEventListener("abort", stop)
    }
  }

  /** Waits until the current turn or `!` shell command finishes and its file checkpoint is recorded. */
  async waitForIdle(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (this.turn || this.shellProc) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error("Timed out waiting for session to become idle")
      const waiters = this.turn ? this.turnWaiters : this.shellWaiters
      await new Promise<void>((resolve, reject) => {
        const waiter = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          reject(new Error("Timed out waiting for session to become idle"))
        }, remaining)
        timer.unref?.()
        waiters.push(waiter)
      })
    }
    await this.recording
  }

  /** The agent asked to hand the session to another harness; it happens when the current turn ends. */
  requestSwitch(input: { harness: string; model: string; prompt?: string }) {
    this.switchTo = input
    const name = this.harnessName(input.harness)
    return `The session moves to ${name} (${input.model}) when this turn ends${input.prompt ? ", and continues there with your prompt" : "; the user continues there"}. End your turn now.`
  }

  /** Shows the call to Mi's `subagent` tool as OpenCode's subagent part, linked to the child session. */
  linkSubagent(link: SubagentLink) {
    const message = this.turn ? this.findSubagentCall(link) : undefined
    if (message) this.editTool(message, (tool) => asSubagent(tool, link))
    else this.subagentLinks.push(link)
  }

  private findSubagentCall(link: SubagentLink): string | undefined {
    for (const where of this.turn?.parts.values() ?? []) {
      const part = (this.messages[where.message] as Assistant | undefined)?.content[where.part]
      if (part?.type !== "tool" || !isMiTool(part.name, "subagent")) continue
      const input = (part.state as { input?: Record<string, unknown> }).input
      if (input?.prompt === undefined || String(input.prompt).trim() === link.prompt.trim()) return part.id
    }
    return undefined
  }

  /** Context for the next prompt, ahead of the user's text. */
  addContext(text: string) {
    this.record.pending = [...(this.record.pending ?? []), text]
    this.save(true)
  }

  private takeContext(): string | undefined {
    const blocks = this.record.pending
    if (!blocks?.length) return undefined
    delete this.record.pending
    this.save()
    return `<mi-context>\n${blocks.join("\n\n")}\n</mi-context>`
  }

  private restoreContext(blocks: string[] | undefined) {
    if (!blocks?.length) return
    this.record.pending = [...blocks, ...(this.record.pending ?? [])]
    this.save()
  }

  private killShell() {
    const proc = this.shellProc
    if (!proc) return
    if (proc.pid && process.platform !== "win32") {
      try {
        process.kill(-proc.pid, "SIGTERM")
        return
      } catch {}
    }
    proc.kill()
  }

  /** `!command`: runs it in the session's directory, shows it in the transcript, and gives its output to the next prompt. */
  async shell(command: string, id = newId("prt"), env?: Record<string, string>) {
    if (!command.trim()) throw new Error("Nothing to run")
    if (this.shellProc) throw new Error("A command is running; stop it first")
    clearTimeout(this.idleTimer)
    if (!this.turn) this.outcome = undefined
    const created = Date.now()
    const message = { id: `msg_sh_${id}`, type: "shell", shellID: id, command, cwd: this.record.directory, status: "running", time: { created } }
    this.push(message as unknown as SessionMessageInfo)
    let tail = ""
    let size = 0
    const append = (chunk: string) => {
      size += chunk.length
      if (chunk.length >= SHELL_OUTPUT_CHARS) {
        tail = chunk.slice(-SHELL_OUTPUT_CHARS)
      } else {
        tail += chunk
        if (tail.length > SHELL_OUTPUT_CHARS) tail = tail.slice(-SHELL_OUTPUT_CHARS)
      }
    }
    let exit: number | undefined
    let proc: ChildProcess | undefined
    try {
      const baseEnv: NodeJS.ProcessEnv = env ? { ...env } : { ...process.env }
      const sudoEnv = this.deps.sudoEnv?.(env ? (env.PATH ?? "") : undefined)
      const spawnEnv = sudoEnv ? { ...baseEnv, ...sudoEnv } : baseEnv
      proc = spawn(spawnEnv.SHELL || process.env.SHELL || "sh", ["-c", command], {
        cwd: this.record.directory,
        env: spawnEnv,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      })
      this.shellProc = proc
      proc.stdout?.setEncoding("utf8")
      proc.stderr?.setEncoding("utf8")
      proc.stdout?.on("data", append)
      proc.stderr?.on("data", append)
      exit = await new Promise<number | undefined>((resolve, reject) => {
        proc!.once("error", reject)
        proc!.once("close", (code) => resolve(code ?? undefined))
      })
    } catch (error) {
      if (!this.disposed) {
        const text = error instanceof Error ? error.message : String(error)
        const index = this.messages.findIndex((item) => item.id === message.id)
        if (index >= 0)
          this.setMessage(index, {
            ...message,
            status: "exited",
            exit: 1,
            output: { output: text, cursor: text.length, size: text.length, truncated: false },
            time: { created, completed: Date.now() },
          } as unknown as SessionMessageInfo)
      }
      throw error
    } finally {
      if (proc && this.shellProc === proc) this.shellProc = undefined
      for (const resolve of this.shellWaiters.splice(0)) resolve()
      if (!this.disposed) {
        this.changed()
        this.scheduleIdleClose()
      }
    }
    if (this.disposed) return
    const index = this.messages.findIndex((item) => item.id === message.id)
    if (index >= 0)
      this.setMessage(index, {
        ...message,
        status: "exited",
        ...(exit === undefined ? {} : { exit }),
        output: { output: tail, cursor: tail.length, size, truncated: size > tail.length },
        time: { created, completed: Date.now() },
      } as unknown as SessionMessageInfo)
    this.addContext(`The following shell command was executed by the user:\n\nCommand:\n${command}\n\nOutput:\n${tail}`)
  }

  compact(id: string) {
    return this.serial(async () => {
      if (this.turn) throw new Error("Wait for the session to finish before compacting")
      if (this.record.revert) await this.commitRevertNow()
      await this.startTurn({ id, text: "/compact", files: [], delivery: "queue" }, "compact")
    })
  }

  /** Cancels or promotes a queued prompt. */
  dequeue(id: string, action: "cancel" | "steer") {
    return this.serial(() => this.dequeueNow(id, action))
  }

  private async dequeueNow(id: string, action: "cancel" | "steer") {
    const index = this.queued.findIndex((item) => item.id === id)
    if (index < 0) return false
    const item = this.queued[index]!
    if (action === "cancel") {
      if (item.delivery === "steer") return false
      this.queued.splice(index, 1)
    } else if (item.delivery === "queue") {
      if (!this.driver) return false
      this.queued[index] = { ...item, delivery: "steer" }
      const pending = this.record.pending
      const context = this.takeContext()
      try {
        await this.driver.session.prompt({ id: item.id, text: [context, item.text].filter(Boolean).join("\n\n"), files: item.files })
      } catch (error) {
        this.restoreContext(pending)
        const current = this.queued.findIndex((queued) => queued.id === id)
        if (current >= 0) this.queued[current] = { ...this.queued[current]!, delivery: "queue" }
        this.changed()
        throw error
      }
    }
    this.changed()
    return true
  }

  async interrupt() {
    if (this.shellProc) {
      this.killShell()
      return true
    }
    if (this.mirrorStop) {
      if (!this.turn) return false
      await this.mirrorStop()
      return true
    }
    if (!this.turn) return false
    // Queued prompts stay queued until the user sends again; open requests are withdrawn.
    this.turn.interrupted = true
    this.halted = true
    for (const [id, item] of this.permissions) {
      this.permissions.delete(id)
      item.done.resolve({ allow: false, message: "Interrupted by the user", interrupt: true })
    }
    for (const [id, item] of this.forms) {
      this.forms.delete(id)
      item.done.resolve(undefined)
    }
    await this.driver?.session.interrupt()
    this.changed()
    return true
  }

  private async startTurn(input: PromptInput, kind: "user" | "compact") {
    await this.configuring
    const { session: driver, fresh } = await this.ensureDriver()
    // Only a harness session that starts now can have missed something; an open one saw every turn since.
    const handoff = kind === "user" && fresh ? this.handoff() : undefined
    const native = this.native(this.record.harness)
    // The snapshot the turn's changes are measured from: taken before the harness gets the prompt.
    await this.recording
    const directory = this.record.directory
    const before = await this.deps.checkpoints.capture(directory).catch(() => undefined)
    const record: TurnRecord = {
      sessionID: this.id,
      messageID: input.id,
      harness: this.record.harness,
      directory,
      ...(before ? { before } : {}),
      ...(native?.checkpoint ? { checkpointBefore: native.checkpoint } : {}),
    }
    this.deps.store.saveTurn(record)
    if (handoff) this.push(handoff.notice)
    this.push(
      kind === "compact"
        ? ({ id: input.id, type: "compaction", reason: "manual", status: "running", summary: "", time: { created: Date.now() } } as SessionMessageInfo)
        : ({ id: input.id, type: "user", text: input.text, ...(input.shown?.length ? { files: input.shown } : {}), time: { created: Date.now() } } as SessionMessageInfo),
    )
    if (!this.record.named && kind === "user" && !this.messages.some((message, index) => message.type === "user" && index < this.messages.length - 1))
      this.record.title = firstLine(input.text) || this.record.title
    this.beginTurn({ promptId: input.id, record })
    if (kind === "user" && !this.record.utility) {
      this.deps.onTurnStarted?.({ sessionId: this.id, directory: this.record.directory, harness: this.record.harness, prompt: input.text })
    }
    this.started.push(input.id)
    const pending = kind === "user" ? this.record.pending : undefined
    const context = pending ? this.takeContext() : undefined
    try {
      if (kind === "compact") await driver.compact(input.id)
      else
        await driver.prompt({
          id: input.id,
          text: [handoff?.text, context, input.text].filter(Boolean).join("\n\n"),
          files: input.files,
        })
    } catch (error) {
      this.restoreContext(pending)
      this.endTurn({ outcome: "failed", error: { type: "harness", message: error instanceof Error ? error.message : String(error) } })
      throw error
    }
  }

  private beginTurn(turn: Omit<Turn, "parts" | "started" | "usage">) {
    clearTimeout(this.idleTimer)
    this.turn = {
      ...turn,
      parts: new Map(),
      started: Date.now(),
      usage: { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, uncachedInput: 0, reasoning: 0, requests: 0 },
    }
    this.busySince = Date.now()
    this.outcome = undefined
    // Turn edges go out at once, so a turn shorter than the flush interval still shows as one.
    this.flush()
  }

  /** The transcript the harness about to run hasn't seen, when it takes over from another. */
  private handoff() {
    const { record } = this
    const native = this.native(record.harness)
    const seen = native?.seen ?? 0
    const unseen = transcriptMessages(this.messages.slice(seen))
    if (unseen.length === 0) return undefined
    const from = [...new Set(record.natives.filter((item) => item.harness !== record.harness).map((item) => this.harnessName(item.harness)))]
    // With Mi's server, the harness can read what the block leaves out with `session_read`.
    const earlier = this.driver?.sessionTools ? countEntries(this.messages.slice(0, seen)) : undefined
    const text = renderHandoff(unseen, from.join(" and ") || "another agent", undefined, earlier)
    if (!text) return undefined
    const notice = {
      id: newId("msg"),
      type: "system",
      text: `Handed to ${this.harnessName(record.harness)} with ${unseen.length} earlier message${unseen.length === 1 ? "" : "s"}`,
      description: "The harness taking over gets the conversation it hasn't seen with this prompt.",
      time: { created: Date.now() },
    } as SessionMessageInfo
    return { text, notice }
  }

  private harnessName(harness: string) {
    return this.deps.driver(harness)?.name ?? harness
  }

  private native(harness: string): NativeRef | undefined {
    return this.record.natives.findLast((item) => item.harness === harness)
  }

  /** Whether a live harness driver process is currently attached to this session. */
  get hasDriver() {
    return this.driver !== undefined
  }

  /** Timestamp when the session last became idle (or undefined while running a turn). */
  get idleAt() {
    return this.turn ? undefined : this.idleSince
  }

  /** Whether this session is idle and safe to evict (closes its driver and drops from Core's live map). */
  get canEvictIdle() {
    return (
      !this.disposed &&
      !this.evicted &&
      this.pendingOps === 0 &&
      !this.turn &&
      !this.shellProc &&
      this.permissions.size === 0 &&
      this.forms.size === 0 &&
      this.queued.length === 0 &&
      ![...this.nativeSubagents.values()].some((entry) => entry.session.busy)
    )
  }

  /** Closes the open harness session and waits until it let go of its native session. */
  async closeDriver() {
    const open = this.driver
    this.driver = undefined
    const next = this.closing.then(() =>
      open?.session.close().catch((error: unknown) => this.deps.log("closing the harness session failed", { session: this.id, error: String(error) })),
    )
    this.closing = next
    await next
  }

  /** The harness session for the session's harness: the open one, or one that resumes its native session. */
  private async ensureDriver(): Promise<{ session: DriverSession; fresh: boolean }> {
    const { record } = this
    const agent = record.customAgent
    if (this.driver?.harness === record.harness && this.driver.agent === agent) return { session: this.driver.session, fresh: false }
    await this.closeDriver()
    const driver = this.deps.driver(record.harness)
    if (!driver) throw new Error(`Mi has no driver for the harness "${record.harness}"`)
    let native = this.native(record.harness)
    if (native && native.agent !== agent) {
      // Its native sessions run as another agent (a system prompt can't change mid-conversation: Claude Code records
      // it, Copilot and agy take the agent at process start). A fresh one gets the transcript handed over.
      record.natives = record.natives.filter((item) => item.harness !== record.harness)
      native = undefined
      this.save()
    }
    const customAgent = agent ? await this.deps.customAgent?.(agent, record.harness) : undefined
    if (agent && !customAgent)
      this.apply({ type: "notice", level: "warning", text: `Agent ${agent} was not found; ${driver.name} runs without it` }, record.harness)
    const { servers: mcpServers, subagents, sessionTools, miMcp } = await this.deps.mcpServers()
    const access = record.mode === "full-access" ? "full" : "project"
    const sandbox = await this.deps.sandbox?.(access)
    const rules = await this.deps.rules(record.directory)
    const policy = policyFor({
      mode: record.mode,
      user: rules.user,
      project: rules.project,
      projectLocal: rules.projectLocal,
      agent: customAgent?.permissions,
      approved: record.approved,
    })
    const webSearchDenied = evaluate(policy, "websearch", "*").effect === "deny"
    const host = this.host(record.harness)
    const sudoEnv = this.deps.sudoEnv?.()
    const session = driver.start(
      {
        directory: record.directory,
        model: record.model,
        ...(record.variant ? { variant: record.variant } : {}),
        agent: record.agent === "plan" ? "plan" : "build",
        access,
        ...(sandbox ? { sandbox } : {}),
        ...(webSearchDenied ? { webSearchDenied: true } : {}),
        ...(native ? { resume: native.id } : {}),
        ...(native?.cost !== undefined ? { resumeCost: native.cost } : {}),
        ...(native?.rewindTo ? { resumeAt: native.rewindTo } : {}),
        mcpServers,
        ...(sudoEnv ? { env: sudoEnv } : {}),
        ...(customAgent ? { customAgent } : {}),
      },
      host,
    )
    this.driver = { harness: record.harness, session, host, subagents, sessionTools, miMcp: miMcp ?? (subagents || sessionTools), ...(agent ? { agent } : {}) }
    return { session, fresh: true }
  }

  /** Immediately evicts an idle session (closing its driver and releasing memory) if it is still safe to do so. */
  async evictIdle(): Promise<boolean> {
    if (this.evicting || !this.canEvictIdle) return false
    this.evicting = true
    try {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
      clearTimeout(this.titleTimer)
      this.titleTimer = undefined
      await this.recording
      if (!this.canEvictIdle) return false
      await this.closeDriver()
      if (!this.canEvictIdle) return false
      clearTimeout(this.titleTimer)
      this.titleTimer = undefined
      this.flush()
      this.save(true)
      this.evicted = true
      this.deps.onIdle?.()
      return true
    } finally {
      this.evicting = false
    }
  }

  /** Closes the harness session after a while without turns, to free its process and memory. */
  private scheduleIdleClose() {
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      void this.evictIdle()
    }, this.deps.idleCloseMs ?? IDLE_CLOSE_MS)
    this.idleTimer.unref?.()
  }

  async close() {
    clearTimeout(this.idleTimer)
    clearTimeout(this.titleTimer)
    this.titleTimer = undefined
    this.stopNativeMirrors()
    await this.driver?.session.close()
    this.driver = undefined
    this.killShell()
    this.shellProc = undefined
    for (const resolve of this.shellWaiters.splice(0)) resolve()
    await this.recording
    this.flush()
    this.save(true)
    this.disposed = true
    clearTimeout(this.saveTimer)
    clearTimeout(this.flushTimer)
  }

  /** The session is being deleted: stop everything, and never write it again. */
  async dispose() {
    this.disposed = true
    this.turn = undefined
    clearTimeout(this.saveTimer)
    clearTimeout(this.flushTimer)
    clearTimeout(this.idleTimer)
    for (const [id, item] of [...this.permissions]) {
      this.permissions.delete(id)
      item.done.resolve({ allow: false, message: "Session was deleted" })
    }
    for (const [id, item] of [...this.forms]) {
      this.forms.delete(id)
      item.done.resolve(undefined)
    }
    for (const resolve of this.turnWaiters.splice(0)) resolve({ outcome: "interrupted", text: "" })
    this.stopNativeMirrors()
    this.killShell()
    this.shellProc = undefined
    for (const resolve of this.shellWaiters.splice(0)) resolve()
    await this.driver?.session.close().catch(() => {})
    this.driver = undefined
  }

  /** Starts a mirrored turn on a harness-native child session. */
  beginMirror(input: { prompt?: string; stop?: () => Promise<void> }) {
    if (this.disposed) return
    this.mirrorStop = input.stop
    if (input.prompt?.trim()) {
      const last = this.messages.at(-1)
      if (last?.type !== "user" || last.text !== input.prompt) {
        this.push({ id: newId("msg"), type: "user", text: input.prompt, time: { created: Date.now() } } as SessionMessageInfo)
      }
    }
    if (!this.turn) this.beginTurn({})
  }

  /** Applies a live driver event forwarded from the parent driver into this mirrored child session. */
  applyMirror(event: DriverEvent, harness: string) {
    if (this.disposed) return
    if (!this.turn && event.type !== "turn.completed" && event.type !== "subagent.done") this.beginTurn({})
    this.apply(event, harness)
  }

  /** Ends a mirrored turn on a harness-native child session. */
  finishMirror(input: { outcome: "succeeded" | "failed" | "interrupted"; summary?: string; error?: string }) {
    if (this.disposed || !this.turn) return
    // Close any tools the subagent left running when it finished or was stopped.
    for (const [id, where] of this.turn.parts) {
      const part = (this.messages[where.message] as Assistant | undefined)?.content[where.part]
      if (part?.type === "tool" && part.state.status === "running") {
        this.editTool(id, (tool) => {
          const state = tool.state as { input?: Record<string, unknown>; metadata?: Record<string, unknown> }
          return {
            ...tool,
            state:
              input.outcome === "succeeded"
                ? { status: "completed", input: state.input ?? {}, content: [{ type: "text", text: "(done)" }], metadata: state.metadata ?? {} }
                : { status: "error", input: state.input ?? {}, error: { type: "interrupted", message: input.error ?? "Interrupted" }, metadata: state.metadata ?? {} },
            time: { ...tool.time, completed: Date.now() },
          } as Tool
        })
      }
    }
    // If the harness didn't stream inner assistant text, record the final summary so inspecting the child shows its reply.
    if (input.summary?.trim() && !this.lastReply()) {
      this.editPart(`summary-${newId("prt")}`, () => ({ type: "text", text: input.summary!.trim() }) as Part, (part) => part)
    }
    this.endTurn({
      outcome: input.outcome,
      ...(input.error ? { error: { type: "harness", message: input.error } } : {}),
    })
  }

  /** Links a parent tool call part to a harness-native child session so clicking it opens the child. */
  linkNativeTool(toolId: string, link: { sessionId: string; description?: string; agent?: string }) {
    const edited = this.editAnyTool(toolId, (tool) => withNativeLink(tool, link))
    if (!edited) this.pendingNativeLinks.set(toolId, link)
  }

  private stopNativeMirrors() {
    for (const entry of this.nativeSubagents.values()) {
      if (entry.session.busy) entry.session.finishMirror({ outcome: "interrupted" })
    }
  }

  // ── Driver events ────────────────────────────────────────────────────────────────────────

  private host(harness: string): DriverHost {
    const current = () => !this.disposed && this.driver?.host === host
    const host: DriverHost = {
      emit: (event) => {
        if (process.env.MI_DEBUG_RPC && !/delta|usage/.test(event.type)) this.deps.log("driver event", { session: this.id, event: JSON.stringify(event).slice(0, 200) })
        if (current()) this.apply(event, harness)
      },
      permission: (call, signal) => current() ? this.permission(call, signal) : Promise.resolve({ allow: false, message: "Session closed" }),
      question: (form, signal) => current() ? this.question(form, signal) : Promise.resolve(undefined),
      log: (message, extra) => this.deps.log(message, { session: this.id, harness, ...(extra as object) }),
    }
    return host
  }

  private apply(event: DriverEvent, harness: string) {
    switch (event.type) {
      case "native": {
        const native = this.native(harness)
        if (native?.id === event.id) return
        const agent = this.driver?.harness === harness ? this.driver.agent : undefined
        this.record.natives.push({ harness, id: event.id, seen: native?.seen ?? 0, ...(agent ? { agent } : {}) })
        this.save()
        return
      }
      case "turn.started": {
        // Codex opens and rewinds lazily, before it acknowledges the prompt.
        const native = this.native(harness)
        if (native?.rewindTo && event.promptId) {
          delete native.rewindTo
          this.save(true)
        }
        if (this.turn) return
        // The harness started a turn on its own (a background task finished), or with a prompt steered in too late
        // for the last one.
        this.beginTurn(event.promptId ? { promptId: event.promptId } : {})
        if (event.promptId) this.deliver(event.promptId)
        return
      }
      case "question.answered":
        void this.prompt({ id: newId("msg"), text: event.text, files: [], delivery: "steer" }).catch((error) =>
          this.apply({ type: "notice", level: "warning", text: `Could not send your answer: ${String(error)}` }, harness),
        )
        return
      case "prompt.delivered":
        this.deliver(event.promptId)
        return
      case "prompt.dropped":
        this.queued = this.queued.map((item) => (item.id === event.promptId ? { ...item, delivery: "queue" } : item))
        this.changed()
        this.startNext()
        return
      case "text.delta":
      case "reasoning.delta": {
        if (!event.delta) return
        const type = event.type === "text.delta" ? "text" : "reasoning"
        const existing = this.pendingDeltas.get(event.id)
        if (existing && existing.type === type) {
          existing.delta += event.delta
        } else {
          if (existing) this.drainPendingDeltas()
          this.pendingDeltas.set(event.id, { type, delta: event.delta })
        }
        this.changed()
        return
      }
      case "text.done":
      case "reasoning.done": {
        this.drainPendingDeltas()
        const type = event.type === "text.done" ? "text" : "reasoning"
        this.editPart(event.id, () => ({ type, text: "", ...(type === "reasoning" ? { time: { created: Date.now() } } : {}) }) as Part, (part) => ({
          ...part,
          text: event.text,
          ...(type === "reasoning" ? { time: { ...(part as { time?: object }).time, completed: Date.now() } } : {}),
        }) as Part)
        return
      }
      case "tool.started": {
        this.drainPendingDeltas()
        const now = Date.now()
        const tool = {
          type: "tool",
          id: event.call.id,
          name: event.call.name,
          executed: true,
          state: { status: "running", input: event.call.input, metadata: {} },
          time: { created: now, ran: now },
        } as Tool
        const link = isMiTool(event.call.name, "subagent") ? this.takeSubagentLink(event.call.input) : undefined
        const pending = this.pendingNativeLinks.get(event.call.id)
        if (pending) this.pendingNativeLinks.delete(event.call.id)
        const decorated = link ? asSubagent(tool, link) : pending ? withNativeLink(tool, pending) : tool
        this.editPart(event.call.id, () => this.decorate(decorated), (part) => part)
        return
      }
      case "tool.updated":
        this.editTool(event.id, (tool) => {
          const state = tool.state as { status: string; input?: Record<string, unknown>; metadata?: Record<string, unknown> }
          if (state.status !== "running") return tool
          return {
            ...tool,
            state: { ...state, ...(event.input && !linked(tool) ? { input: event.input } : {}), metadata: { ...state.metadata, ...event.metadata } },
          } as Tool
        })
        return
      case "tool.done": {
        this.drainPendingDeltas()
        let completedToolName: string | undefined
        this.editTool(event.id, (tool) => {
          completedToolName = tool.name
          const state = tool.state as { input?: Record<string, unknown>; metadata?: Record<string, unknown> }
          const input = event.input && !linked(tool) ? { ...state.input, ...event.input } : (state.input ?? {})
          const metadata = { ...state.metadata, ...event.metadata }
          const output = capToolOutput(event.output)
          // Finished tool output lives in `state.content[0].text`; keeping a second copy in `metadata.output`
          // doubles transcript memory, WS payload, and SQLite storage.
          if (typeof metadata.output === "string") delete metadata.output
          const files = (event.files ?? []).map((file) => ({ type: "file", uri: Bun.pathToFileURL(file.path).href, mime: file.mime }))
          return this.decorate({
            ...tool,
            state:
              event.error === undefined
                ? { status: "completed", input, content: [{ type: "text", text: output || "(no output)" }, ...files], metadata }
                : {
                    status: "error",
                    input,
                    error: { type: "tool", message: event.error },
                    ...(output ? { content: [{ type: "text", text: output }] } : {}),
                    metadata,
                  },
            time: { ...tool.time, completed: Date.now() },
          } as Tool)
        })
        if (completedToolName && !this.record.utility) {
          this.deps.onToolCompleted?.({
            sessionId: this.id,
            directory: this.record.directory,
            tool: completedToolName,
            ok: event.error === undefined,
          })
        }
        return
      }
      case "usage": {
        let nativeCostChanged = false
        if (event.cost) this.record.cost += event.cost
        if (event.nativeCost !== undefined) {
          const native = this.native(harness)
          if (native && event.nativeCost > (native.cost ?? 0)) {
            native.cost = event.nativeCost
            nativeCostChanged = true
          }
        }
        if (this.turn) {
          if (event.cost) this.turn.usage.cost += event.cost
          if (event.context) addUsage(this.turn.usage, event.context)
        }
        if (event.contextWindow && event.contextWindow !== this.record.context?.window)
          this.deps.contextWindow(this.driver?.harness ?? this.record.harness, this.record.model, event.contextWindow)
        if (event.context) {
          this.record.context = { tokens: event.context, ...(event.contextWindow ?? this.record.context?.window ? { window: event.contextWindow ?? this.record.context?.window } : {}) }
          const step = this.currentStep()
          if (step) this.setMessage(step.index, { ...step.message, tokens: event.context })
        }
        if (nativeCostChanged) this.save()
        this.changed()
        return
      }
      case "limits":
        this.deps.limits(harness, event.windows)
        return
      case "compaction":
        return this.compaction(event)
      case "notice":
        this.endStep("tool-calls")
        this.push({ id: newId("msg"), type: "system", text: event.text, description: event.text, time: { created: Date.now() } } as SessionMessageInfo)
        return
      case "commands":
        this.deps.commands(harness, event.commands)
        return
      case "title": {
        const cleaned = event.title.trim()
        if (!cleaned) return
        this.harnessNamed = true
        clearTimeout(this.titleTimer)
        this.titleTimer = undefined
        if (this.record.named || cleaned === this.record.title) return
        this.record.title = cleaned
        this.save()
        this.changed()
        return
      }
      case "subagent.started":
        return this.nativeSubagentStarted(event, harness)
      case "subagent.updated":
        return this.nativeSubagentUpdated(event)
      case "subagent.event":
        this.resolveNativeSubagent(event.id)?.session.applyMirror(event.event, harness)
        return
      case "subagent.done": {
        const entry = this.nativeSubagents.get(event.id)
        if (entry) {
          entry.session.finishMirror(event)
          this.nativeSubagents.delete(event.id)
        }
        return
      }
      case "turn.completed":
        this.drainPendingDeltas()
        this.endTurn(event)
        return
    }
  }

  private takeSubagentLink(input: Record<string, unknown>) {
    const index = this.subagentLinks.findIndex((link) => input.prompt === undefined || String(input.prompt).trim() === link.prompt.trim())
    return index < 0 ? undefined : this.subagentLinks.splice(index, 1)[0]
  }

  private resolveNativeSubagent(id: string): { session: LiveSession; parent: LiveSession } | undefined {
    const active = this.nativeSubagents.get(id)
    if (active) return active
    const ref = this.nativeSubagentRefs.get(id)
    if (!ref || !this.deps.openSession) return undefined
    const session = this.deps.openSession(ref.sessionId)
    if (!session) return undefined
    const parent = ref.parentId === this.id ? this : (this.deps.openSession(ref.parentId) ?? this)
    const entry = { session, parent }
    this.nativeSubagents.set(id, entry)
    return entry
  }

  private nativeSubagentStarted(event: Extract<DriverEvent, { type: "subagent.started" }>, harness: string) {
    const stop = this.driver?.session.stopSubagent ? () => this.driver!.session.stopSubagent!(event.id) : undefined
    const existing = this.resolveNativeSubagent(event.id)
    if (existing) {
      this.updateNativeMeta(existing, event)
      existing.session.beginMirror({ ...(event.prompt ? { prompt: event.prompt } : {}), ...(stop ? { stop } : {}) })
      return
    }
    if (!this.deps.createChild) return
    const parent = (event.parentId ? this.resolveNativeSubagent(event.parentId)?.session : undefined) ?? this
    const title = event.title?.trim() || (event.prompt ? firstLine(event.prompt) : "") || event.agent?.trim() || "Subagent"
    const child = this.deps.createChild({
      parent: parent.id,
      harness,
      model: event.model || this.record.model,
      title,
      agent: event.agent?.trim() || "subagent",
    })
    const entry = { session: child, parent }
    this.nativeSubagents.set(event.id, entry)
    this.nativeSubagentRefs.set(event.id, { sessionId: child.id, parentId: parent.id })
    if (event.toolCallId) parent.linkNativeTool(event.toolCallId, { sessionId: child.id, description: title, ...(event.agent ? { agent: event.agent } : {}) })
    child.beginMirror({ ...(event.prompt ? { prompt: event.prompt } : {}), ...(stop ? { stop } : {}) })
  }

  private nativeSubagentUpdated(event: Extract<DriverEvent, { type: "subagent.updated" }>) {
    const entry = this.resolveNativeSubagent(event.id)
    if (!entry) return
    this.updateNativeMeta(entry, event)
    if (event.status === "running" && !entry.session.busy) {
      const stop = this.driver?.session.stopSubagent ? () => this.driver!.session.stopSubagent!(event.id) : undefined
      entry.session.beginMirror({ ...(stop ? { stop } : {}) })
    } else if (event.status === "idle" && entry.session.busy) {
      entry.session.finishMirror({ outcome: "succeeded" })
      this.nativeSubagents.delete(event.id)
    }
  }

  private updateNativeMeta(
    entry: { session: LiveSession; parent: LiveSession },
    patch: { title?: string; agent?: string; model?: string; toolCallId?: string },
  ) {
    const { record } = entry.session
    let dirty = false
    if (patch.title?.trim() && patch.title.trim() !== record.title) {
      record.title = patch.title.trim()
      dirty = true
    }
    if (patch.agent?.trim() && patch.agent.trim() !== record.agent) {
      record.agent = patch.agent.trim()
      dirty = true
    }
    if (patch.model?.trim() && patch.model.trim() !== record.model) {
      record.model = patch.model.trim()
      dirty = true
    }
    if (dirty) {
      entry.session.save()
      entry.session.changed()
    }
    if (patch.toolCallId) {
      entry.parent.linkNativeTool(patch.toolCallId, {
        sessionId: entry.session.id,
        description: record.title,
        ...(record.agent ? { agent: record.agent } : {}),
      })
    }
  }

  /** A steered prompt the harness read: it leaves the queue and its message goes where the harness read it. */
  private deliver(promptId: string) {
    const index = this.queued.findIndex((item) => item.id === promptId)
    if (index < 0) return
    const [item] = this.queued.splice(index, 1)
    this.started.push(item!.id)
    this.endStep("tool-calls")
    this.push({ id: item!.id, type: "user", text: item!.text, ...(item!.shown?.length ? { files: item!.shown } : {}), time: { created: Date.now() } } as SessionMessageInfo)
  }

  /**
   * Starts the next queued prompt, unless a steered one is still with the harness (it runs that one first) or the
   * user stopped the session.
   */
  private startNext() {
    if (this.turn || this.halted || !this.queued.some((item) => item.delivery === "queue") || this.queued.some((item) => item.delivery === "steer")) return
    void this.serial(async () => {
      if (this.turn || this.halted || this.queued.some((item) => item.delivery === "steer")) return
      const index = this.queued.findIndex((item) => item.delivery === "queue")
      if (index < 0) return
      const [next] = this.queued.splice(index, 1)
      await this.startTurn(next!, "user")
    }).catch((error) => this.deps.log("queued prompt failed", { session: this.id, error: String(error) }))
  }

  private compaction(event: Extract<DriverEvent, { type: "compaction" }>) {
    const requested = this.turn?.promptId ? this.messages.findIndex((message) => message.id === this.turn!.promptId && message.type === "compaction") : -1
    const index = requested >= 0 ? requested : this.messages.findLastIndex((message) => message.type === "compaction" && message.status === "running")
    if (event.status === "started") {
      if (index >= 0) return
      this.endStep("tool-calls")
      this.push({ id: newId("msg"), type: "compaction", reason: "auto", status: "running", summary: "", time: { created: Date.now() } } as SessionMessageInfo)
      return
    }
    if (index < 0) return
    const message = this.messages[index]!
    this.setMessage(
      index,
      event.status === "failed"
        ? ({ ...message, status: "failed", error: { type: "compaction", message: event.summary ?? "The harness could not compact the conversation" } } as SessionMessageInfo)
        : ({ ...message, status: "completed", summary: event.summary ?? "" } as SessionMessageInfo),
    )
  }

  private endTurn(event: { outcome: "succeeded" | "failed" | "interrupted"; error?: { type: string; message: string }; checkpoint?: string }) {
    const turn = this.turn
    if (!turn) return
    if (event.outcome === "failed" && event.error) {
      const step = this.currentStep() ?? this.newStep()
      this.setMessage(step.index, { ...step.message, error: event.error, finish: "error" } as SessionMessageInfo)
    }
    // A compaction that never reported its end ended with the turn.
    const compaction = this.messages.findIndex((message) => message.id === turn.promptId && message.type === "compaction" && message.status === "running")
    if (compaction >= 0) this.compaction({ type: "compaction", status: event.outcome === "succeeded" ? "completed" : "failed" })
    this.endStep(event.outcome === "succeeded" ? "stop" : event.outcome === "failed" ? "error" : "unknown")
    this.turn = undefined
    this.recordTurn(turn, event.outcome)
    this.outcome = event.outcome
    this.idleSince = Date.now()
    const native = this.native(this.driver?.harness ?? this.record.harness)
    if (native) {
      native.seen = this.messages.length
      if (event.checkpoint) native.checkpoint = event.checkpoint
    }
    this.subagentLinks = []
    if (this.permissions.size === 0) this.decisions.clear()
    const switchTo = this.switchTo
    this.switchTo = undefined
    if (switchTo && event.outcome === "succeeded") this.switchHarness(switchTo)
    this.save(true)
    this.flush()
    const record = turn.record
    this.recording = this.recording
      .then(() => this.recordFiles(record))
      .catch((error: unknown) => this.deps.log("recording turn files failed", { session: this.id, error: String(error) }))
    this.scheduleIdleClose()
    this.deps.onDriverActivity?.()
    if (!this.record.utility) {
      this.deps.onTurnCompleted?.({ sessionId: this.id, directory: this.record.directory, harness: this.record.harness, outcome: event.outcome })
    }
    if (event.outcome === "succeeded") this.scheduleFallbackTitle()
    const waiters = this.turnWaiters.splice(0)
    if (waiters.length) {
      const result: TurnResult = { outcome: event.outcome, text: this.lastReply(), ...(event.error ? { error: event.error.message } : {}) }
      for (const resolve of waiters) resolve(result)
    }
    // Steered prompts stay with the harness, which runs them next; queued ones are Mi's to send.
    this.startNext()
  }

  /**
   * Schedules a fallback title turn if the harness hasn't named the session after a short grace window.
   * Only runs once per top-level session, never overwrites a user rename or native harness title.
   */
  private scheduleFallbackTitle() {
    if (
      !this.deps.generateTitle ||
      this.disposed ||
      this.record.parent ||
      this.record.utility ||
      this.record.named ||
      this.harnessNamed ||
      this.titleAttempted
    ) {
      return
    }
    const firstUser = this.messages.find((message) => message.type === "user")
    const promptText = firstUser && firstUser.type === "user" ? firstUser.text.trim() : ""
    if (!promptText) return
    const replyText = this.lastReply().trim()
    this.titleAttempted = true
    const delay = this.deps.titleDelayMs ?? 2_000
    clearTimeout(this.titleTimer)
    this.titleTimer = setTimeout(() => {
      this.titleTimer = undefined
      if (this.disposed || this.evicted || this.record.named || this.harnessNamed) return
      void this.deps
        .generateTitle?.({ prompt: promptText, reply: replyText })
        .then((generated) => {
          const cleaned = generated?.trim()
          if (!cleaned || this.disposed || this.evicted || this.record.named || this.harnessNamed || cleaned === this.record.title) return
          this.record.title = cleaned
          this.save()
          this.changed()
        })
        .catch((error: unknown) => this.deps.log("fallback title generation failed", { session: this.id, error: String(error) }))
    }, delay)
    this.titleTimer.unref?.()
  }

  /** The turn's usage for `mi stats`, kept apart from the transcript, which an undo cuts. */
  private recordTurn(turn: Turn, outcome: "succeeded" | "failed" | "interrupted") {
    const { usage } = turn
    this.addEvent({
      kind: "turn",
      time: Date.now(),
      session: this.id,
      ...(turn.promptId ? { message: turn.promptId } : {}),
      harness: this.driver?.harness ?? this.record.harness,
      model: this.record.model,
      started: turn.started,
      outcome,
      cost: usage.cost,
      tokens: usageTotals(usage),
      requests: usage.requests,
    })
  }

  private addEvent(event: StatsEvent) {
    try {
      this.deps.store.addEvent(event)
    } catch (error) {
      this.deps.log("recording a stats event failed", { session: this.id, error: String(error) })
    }
  }

  /** The agent's switch: the session's harness changes, and its prompt goes first in the queue. */
  private switchHarness(to: { harness: string; model: string; prompt?: string }) {
    const from = this.harnessName(this.record.harness)
    this.record.harness = to.harness
    this.record.model = to.model
    delete this.record.variant
    this.push({
      id: newId("msg"),
      type: "system",
      text: `${from} handed the session to ${this.harnessName(to.harness)}`,
      description: "The agent switched harness at the user's request; the next prompt hands it the conversation.",
      time: { created: Date.now() },
    } as SessionMessageInfo)
    if (to.prompt) this.queued.unshift({ id: newId("msg"), text: to.prompt, files: [], delivery: "queue", time: Date.now() })
  }

  /** The text of the last assistant message that has any. */
  private lastReply() {
    for (const message of this.messages.toReversed()) {
      if (message.type === "user") return ""
      if (message.type !== "assistant") continue
      const text = message.content.flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text.trim()] : [])).join("\n\n")
      if (text) return text
    }
    return ""
  }

  /** The files the turn changed, from snapshots before and after it. */
  private async recordFiles(record: TurnRecord | undefined) {
    if (!record?.before) return
    const directory = record.directory ?? this.record.directory
    const after = await this.deps.checkpoints.capture(directory).catch(() => undefined)
    if (!after || this.disposed) return
    record.after = after
    record.files = await this.deps.checkpoints.changedFiles(directory, record.before, after).catch(() => [])
    if (!this.disposed) this.deps.store.saveTurn(record)
  }

  /** Resolves once the last turn's changed files are recorded. */
  settled() {
    return this.recording
  }

  // ── Transcript editing ───────────────────────────────────────────────────────────────────

  private push(message: SessionMessageInfo) {
    if (message.type !== "assistant" && this.turn) this.turn.step = undefined
    this.messages = [...this.messages, message]
    this.dirty(this.messages.length - 1)
  }

  private setMessage(index: number, message: SessionMessageInfo) {
    const next = [...this.messages]
    next[index] = message
    this.messages = next
    this.dirty(index)
  }

  private currentStep(): { index: number; message: Assistant } | undefined {
    const index = this.turn?.step
    if (index === undefined) return undefined
    return { index, message: this.messages[index] as Assistant }
  }

  private newStep(): { index: number; message: Assistant } {
    if (!this.turn) this.beginTurn({})
    const { record } = this
    const message = {
      id: newId("msg"),
      type: "assistant",
      agent: record.customAgent ?? record.agent,
      model: { providerID: this.driver?.harness ?? record.harness, id: record.model, ...(record.variant ? { variant: record.variant } : {}) },
      content: [],
      cost: 0,
      tokens: ZERO_TOKENS,
      time: { created: Date.now() },
    } as unknown as Assistant
    this.push(message)
    this.turn!.step = this.messages.length - 1
    return { index: this.messages.length - 1, message }
  }

  /** Closes the current step; output after this starts a new one. */
  private endStep(finish: NonNullable<Assistant["finish"]>) {
    this.drainPendingDeltas()
    const step = this.currentStep()
    if (this.turn) this.turn.step = undefined
    if (!step) return
    this.setMessage(step.index, { ...step.message, finish: step.message.finish ?? finish, time: { ...step.message.time, completed: Date.now() } } as SessionMessageInfo)
  }

  /** Changes the part a driver ID names, creating it in the current step first. */
  private editPart(id: string, create: () => Part, edit: (part: Part) => Part) {
    const where = this.turn?.parts.get(id)
    if (where) {
      const message = this.messages[where.message] as Assistant
      const content = [...message.content]
      content[where.part] = edit(content[where.part]!)
      this.setMessage(where.message, { ...message, content } as SessionMessageInfo)
      return
    }
    const step = this.currentStep() ?? this.newStep()
    const content = [...step.message.content, edit(create())]
    this.turn!.parts.set(id, { message: step.index, part: content.length - 1 })
    this.setMessage(step.index, { ...step.message, content } as SessionMessageInfo)
  }

  private editTool(id: string, edit: (tool: Tool) => Tool) {
    const where = this.turn?.parts.get(id)
    if (!where) return
    const message = this.messages[where.message] as Assistant
    const part = message.content[where.part]
    if (part?.type !== "tool") return
    const content = [...message.content]
    content[where.part] = edit(part)
    this.setMessage(where.message, { ...message, content } as SessionMessageInfo)
  }

  /** Edits a tool part in the current turn or in an earlier assistant message (e.g. a background subagent's tool). */
  private editAnyTool(id: string, edit: (tool: Tool) => Tool): boolean {
    if (this.turn?.parts.has(id)) {
      this.editTool(id, edit)
      return true
    }
    for (let index = this.messages.length - 1; index >= 0; index--) {
      const message = this.messages[index]
      if (message?.type !== "assistant") continue
      const partIndex = message.content.findIndex((part) => part.type === "tool" && part.id === id)
      if (partIndex < 0) continue
      const content = [...message.content]
      content[partIndex] = edit(content[partIndex] as Tool)
      this.setMessage(index, { ...message, content } as SessionMessageInfo)
      return true
    }
    return false
  }

  /** A tool part with the permission decision about its call; a denied call fails with the reason. */
  private decorate(tool: Tool): Tool {
    const decision = this.decisions.get(tool.id)
    if (!decision || decision.effect === "ask") return tool
    const state = tool.state as Tool["state"] & { input?: Record<string, unknown>; metadata?: Record<string, unknown> }
    const permission = {
      effect: decision.effect,
      ...(decision.rule ? { rule: decision.rule } : {}),
      ...(decision.waited !== undefined ? { waited: decision.waited } : {}),
    }
    if (decision.effect === "deny" && state.status !== "running")
      return {
        ...tool,
        state: { status: "error", input: state.input ?? {}, error: { type: "permission", message: decision.message ?? "Blocked by Mi permission rule" }, metadata: { ...state.metadata, permission } },
      } as Tool
    return { ...tool, state: { ...state, metadata: { ...state.metadata, permission } } } as Tool
  }

  /**
   * A session the host stopped mid-turn (it exited) reads as interrupted: its step, compaction or `!` command ends,
   * and the harness that ran it saw it (its own session has the turn).
   */
  private settleInterrupted() {
    this.messages = this.messages.map((message, index) => {
      const settled = interrupted(message)
      if (settled !== message) this.unsaved = Math.min(this.unsaved, index)
      return settled
    })
    const last = this.messages.findLast((message) => message.type === "assistant") as Assistant | undefined
    const native = last && this.native(last.model.providerID)
    if (native && this.unsaved < this.messages.length) native.seen = this.messages.length
  }

  // ── Permissions and questions ────────────────────────────────────────────────────────────

  private async permission(call: ToolCall, signal: AbortSignal): Promise<PermissionAnswer> {
    const turn = this.turn
    const { record } = this
    // Mi's own tools: a subagent's actions are asked about in its own session, a switch only changes harness,
    // `session_read` only reads this session's own transcript, and the git/secrets tools check the rules themselves
    // (`authorize`), as they run. Plugin/custom tools with `permission: "self"` also authorize internally.
    // Guarded by `this.driver?.miMcp` / `this.driver?.subagents` / `this.driver?.sessionTools` to prevent untrusted `.mcp.json` spoofing.
    const miTool = extractMiToolName(call.native.name)
    if (miTool && this.driver?.miMcp) {
      const allowed =
        miTool === "subagent"
          ? this.driver.subagents
          : miTool === "switch_harness" || miTool === "session_read"
            ? this.driver.sessionTools
            : true
      if (isMiTool(call.native.name) && allowed) {
        this.decide(call.id, { effect: "allow", rule: "Mi's own tool" })
        return { allow: true }
      }
      if (await this.deps.isSelfAuthorizedTool?.(miTool, record.project ?? record.directory)) {
        this.decide(call.id, { effect: "allow", rule: "Mi plugin tool (self-authorized)" })
        return { allow: true }
      }
    }
    const subject = {
      ...subjectFor(call.native.name, call.native.input, record.directory),
      ...(call.native.name === "ExitPlanMode" ? { askReason: "the agent wants to leave plan mode" } : {}),
    }
    // A utility turn (Mi's writer) only reads, and nobody watches it to answer.
    if (record.utility) {
      const allow = UTILITY_ACTIONS.includes(subject.action) && subject.external.length === 0
      this.decide(call.id, allow ? { effect: "allow", rule: "Mi's writer" } : { effect: "deny", message: "Mi's writer is read-only" })
      return allow ? { allow: true } : { allow: false, message: "Mi's writer is read-only: everything it needs is in the prompt" }
    }
    return this.check(subject, signal, call.id, turn)
  }

  /**
   * Mi's own action (its git tools) under the session's rules: resolves when allowed, asking the user when they say
   * ask; throws when denied.
   */
  async authorize(action: string, resources: ReadonlyArray<string>, signal?: AbortSignal) {
    const subject = { action, resources, external: [], save: [...resources], metadata: { resources } }
    const answer = await this.check(subject, signal ?? new AbortController().signal)
    if (!answer.allow) throw new Error(answer.message ?? `The user declined ${action}`)
  }

  /** Effective permission policy for this session, including plan-mode tightening when active. */
  private async policy(): Promise<Policy> {
    const { record } = this
    const rules = await this.deps.rules(record.directory)
    const agentRules = record.customAgent ? (await this.deps.customAgent?.(record.customAgent, record.harness))?.permissions : undefined
    const planRules =
      record.agent === "plan"
        ? this.driver?.session.planFallback
          ? PLAN_READ_ONLY_PERMISSIONS
          : PLAN_MUTATION_PERMISSIONS
        : undefined
    return policyFor({
      mode: record.mode,
      user: rules.user,
      project: rules.project,
      projectLocal: rules.projectLocal,
      ...(planRules ? { plan: planRules } : {}),
      agent: agentRules,
      approved: record.approved,
    })
  }

  /** Returns a block message if Mi's permission rules explicitly deny `action` for `resources`, else undefined. */
  async checkDeny(action: string, resources: ReadonlyArray<string>): Promise<string | undefined> {
    const policy = await this.policy()
    const subject = { action, resources, external: [], save: [], metadata: { resources } }
    const result = judge(policy, subject)
    if (result.effect === "deny") {
      const rule = result.rule ? describe(result.rule) : undefined
      this.deps.log("permission", { session: this.id, action, resources, effect: "deny", rule })
      return blockedMessage(result.rule)
    }
    return undefined
  }

  private async check(subject: Subject, signal: AbortSignal, callId?: string, startedTurn = this.turn): Promise<PermissionAnswer> {
    const policy = await this.policy()
    const result = judge(policy, subject)
    const rule = result.rule ? describe(result.rule) : undefined
    this.deps.log("permission", { session: this.id, action: subject.action, resources: subject.resources, effect: result.effect, rule })
    if (result.effect !== "ask") {
      const message = result.effect === "deny" ? blockedMessage(result.rule) : undefined
      if (callId) this.decide(callId, { effect: result.effect, ...(rule ? { rule } : {}), ...(message ? { message } : {}) })
      return result.effect === "allow" ? { allow: true } : { allow: false, message: message! }
    }
    const where = callId ? this.turn?.parts.get(callId) : undefined
    const request = {
      id: newId("per"),
      sessionID: this.id,
      action: subject.action,
      resources: [...subject.resources],
      ...(subject.save.length ? { save: [...subject.save] } : {}),
      metadata: subject.metadata as PermissionRequest["metadata"],
      ...(where ? { source: { type: "tool", messageID: this.messages[where.message]!.id, id: callId } } : {}),
      ...(result.reason ? { message: result.reason } : {}),
    } as PermissionRequest
    const asked = Date.now()
    const answer = await new Promise<PermissionAnswer>((resolve) => {
      if (startedTurn?.interrupted) return resolve({ allow: false, message: "Interrupted by the user", interrupt: true })
      if (signal.aborted || this.disposed || (startedTurn && this.turn !== startedTurn))
        return resolve({ allow: false, message: "The request was withdrawn" })
      let settled = false
      const settle = (value: PermissionAnswer) => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        this.permissions.delete(request.id)
        resolve(value)
      }
      const onAbort = () => settle({ allow: false, message: "The request was withdrawn" })
      this.permissions.set(request.id, { request, subject, done: { resolve: settle } })
      signal.addEventListener("abort", onAbort, { once: true })
      this.changed()
    })
    this.permissions.delete(request.id)
    if (!this.disposed) {
      const waited = Date.now() - asked
      if (callId) this.decide(callId, answer.allow ? { effect: "allow", waited } : { effect: "deny", message: answer.message, waited })
      this.changed()
    }
    return answer
  }

  /** The user's answer to a permission request. */
  reply(requestId: string, reply: { decision: "once" | "always" | "project" | "global" | "reject"; message?: string }) {
    const pending = this.permissions.get(requestId)
    if (!pending) return false
    this.permissions.delete(requestId)
    const persisted = reply.decision === "always" || reply.decision === "project" || reply.decision === "global"
    if (persisted) {
      const entries: Rule[] = [
        ...pending.subject.save.map((resource) => ({ action: pending.subject.action, resource, effect: "allow" as const })),
        ...pending.subject.external.map((resource) => ({ action: "external_directory", resource, effect: "allow" as const })),
      ]
      if (reply.decision === "project" || reply.decision === "global") {
        try {
          this.deps.persistPermission?.(reply.decision, this.record.directory, entries)
        } catch (error) {
          this.deps.log("persisting permission rule failed", { scope: reply.decision, error: String(error) })
        }
      }
      this.record.approved.push(...entries)
      this.save(true)
    }
    pending.done.resolve(
      reply.decision === "reject"
        ? { allow: false, message: reply.message?.trim() || "The user declined this action" }
        : { allow: true },
    )
    if (persisted) this.reconsider()
    return true
  }

  /** Settles open requests the rules now decide (after "Allow always" or a mode/agent change). */
  private reconsider() {
    void (async () => {
      if (this.disposed || this.permissions.size === 0) return
      const policy = await this.policy()
      if (this.disposed) return
      for (const [id, pending] of [...this.permissions]) {
        const result = judge(policy, pending.subject)
        if (result.effect === "allow") {
          this.permissions.delete(id)
          pending.done.resolve({ allow: true })
        } else if (result.effect === "deny") {
          this.permissions.delete(id)
          pending.done.resolve({ allow: false, message: blockedMessage(result.rule) })
        }
      }
    })().catch((error: unknown) => this.deps.log("reconsidering permissions failed", { session: this.id, error: String(error) }))
  }

  private decide(callId: string, decision: Decision) {
    this.decisions.set(callId, decision)
    this.editTool(callId, (tool) => this.decorate(tool))
  }

  /** Public helper for Mi host tools and plugins to ask the user a structured form (optionally with masked fields). */
  askForm(input: Pick<FormInfo, "title" | "fields"> & { readonly secretFields?: ReadonlyArray<string> }, signal: AbortSignal) {
    const metadata = input.secretFields?.length ? { secretFields: [...input.secretFields] } : undefined
    return this.question({ title: input.title, fields: input.fields, ...(metadata ? { metadata } : {}) }, signal)
  }

  private question(input: Pick<FormInfo, "title" | "fields"> & { readonly metadata?: Record<string, unknown> }, signal: AbortSignal) {
    const form = { id: newId("frm"), sessionID: this.id, ...input } as FormInfo
    return new Promise<Record<string, unknown> | undefined>((resolve) => {
      if (signal.aborted || this.disposed || this.record.utility || this.turn?.interrupted) return resolve(undefined)
      let settled = false
      const done = (value: Record<string, unknown> | undefined) => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        this.forms.delete(form.id)
        if (!this.disposed) this.changed()
        resolve(value)
      }
      const onAbort = () => done(undefined)
      this.forms.set(form.id, { form, done: { resolve: done } })
      signal.addEventListener("abort", onAbort, { once: true })
      this.changed()
    })
  }

  answer(formId: string, answers: Record<string, unknown> | undefined) {
    const pending = this.forms.get(formId)
    if (!pending) return false
    this.forms.delete(formId)
    pending.done.resolve(answers)
    return true
  }

  pendingPermission(id: string) {
    return this.permissions.get(id)?.request
  }

  pendingForm(id: string) {
    return this.forms.get(id)?.form
  }

  // ── Undo ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Undoes the turns from a prompt on: their files go back at once; the transcript is cut on commit (redo keeps it).
   * A prompt steered into a turn undoes from the start of that turn.
   */
  stageRevert(messageID: string, files: boolean) {
    return this.serial(() => this.stageRevertNow(messageID, files))
  }

  private async stageRevertNow(requested: string, files: boolean) {
    if (this.turn) throw new Error("Stop the session before undoing")
    await this.recording
    const turns = new Set(this.deps.store.turns(this.id).map((turn) => turn.messageID))
    const asked = this.messages.findIndex((message) => message.id === requested)
    if (asked < 0 || (this.messages[asked]!.type !== "user" && this.messages[asked]!.type !== "compaction"))
      throw new Error("Only your own prompts can be undone")
    const index = this.messages.findLastIndex((message, position) => position <= asked && turns.has(message.id))
    const messageID = index >= 0 ? this.messages[index]!.id : requested
    // Undoing further back than a staged undo: put its files back first, so the snapshots line up.
    if (this.record.revert) await this.clearRevertNow()
    const revert: NonNullable<SessionRecord["revert"]> = { messageID, files }
    if (files) {
      const targetIndex = index >= 0 ? index : asked
      const turns = this.undoneTurns(targetIndex)
      const first = turns.find((turn) => turn.before)
      const restored = [...new Set(turns.flatMap((turn) => turn.files ?? []))]
      if (first?.before && restored.length) {
        const redo = await this.deps.checkpoints.capture(this.record.directory)
        await this.deps.checkpoints.restore(this.record.directory, first.before, restored)
        Object.assign(revert, { ...(redo ? { redo } : {}), restored })
      }
    }
    this.record.revert = revert
    this.save(true)
    this.changed()
  }

  /** Redo: the staged undo is dropped and its files come back. */
  clearRevert() {
    return this.serial(() => this.clearRevertNow())
  }

  private async clearRevertNow() {
    const revert = this.record.revert
    if (!revert) return
    if (revert.redo && revert.restored?.length) await this.deps.checkpoints.restore(this.record.directory, revert.redo, revert.restored)
    delete this.record.revert
    this.save(true)
    this.changed()
  }

  private undoneTurns(index: number) {
    const undone = new Set(this.messages.slice(index).map((message) => message.id))
    return this.deps.store
      .turns(this.id)
      .filter((turn) => undone.has(turn.messageID))
      .toSorted((a, b) => this.position(a.messageID) - this.position(b.messageID))
  }

  /**
   * Cuts the transcript before the staged prompt (its files were restored when it was staged). Each harness's
   * session resumes from before its first undone turn, or starts fresh with the rest handed to it when that turn
   * was its first.
   */
  commitRevert() {
    return this.serial(() => this.commitRevertNow())
  }

  private async commitRevertNow() {
    const revert = this.record.revert
    if (!revert) return
    if (this.turn) throw new Error("Stop the session before undoing")
    const index = this.messages.findIndex((message) => message.id === revert.messageID)
    delete this.record.revert
    if (index < 0) return this.save(true)
    const ordered = this.undoneTurns(index)
    const prompts = this.messages.slice(index).filter((message) => message.type === "user").length
    if (prompts > 0)
      this.addEvent({ kind: "undo", time: Date.now(), session: this.id, harness: ordered[0]?.harness ?? this.record.harness, turns: prompts })
    const rewound = new Set<string>()
    for (const turn of ordered) {
      if (rewound.has(turn.harness)) continue
      rewound.add(turn.harness)
      const native = this.native(turn.harness)
      if (!native) continue
      const rewinds = this.deps.driver(turn.harness)?.capabilities?.rewind !== false
      if (turn.checkpointBefore && rewinds) {
        native.rewindTo = turn.checkpointBefore
        native.checkpoint = turn.checkpointBefore
      } else this.record.natives = this.record.natives.filter((item) => item !== native)
      if (this.driver?.harness === turn.harness) await this.closeDriver()
    }
    for (const native of this.record.natives) native.seen = Math.min(native.seen, index)
    this.deps.store.deleteTurns(this.id, this.messages.slice(index).map((message) => message.id))
    this.messages = this.messages.slice(0, index)
    this.unsaved = Math.min(this.unsaved, index)
    this.save(true)
    this.changed()
  }

  private position(messageID: string) {
    return this.messages.findIndex((message) => message.id === messageID)
  }

  /** The turn records of the messages kept up to `index`, for a fork. */
  turnsBefore(index: number): TurnRecord[] {
    const kept = new Set(this.messages.slice(0, index).map((message) => message.id))
    return this.deps.store.turns(this.id).filter((turn) => kept.has(turn.messageID))
  }

  /** What the session's turns changed, as one patch from before the first to now. */
  async diff(): Promise<string> {
    await this.recording
    const turns = this.deps.store.turns(this.id).toSorted((a, b) => this.position(a.messageID) - this.position(b.messageID))
    const currentTurns = turns.filter((turn) => turn.before && turn.directory === this.record.directory)
    const scoped = currentTurns.length > 0 ? currentTurns : turns.filter((turn) => turn.before)
    const first = scoped[0]
    if (!first?.before) return ""
    const targetDir = first.directory
    const matching = targetDir ? scoped.filter((turn) => !turn.directory || turn.directory === targetDir) : scoped
    const files = [...new Set(matching.flatMap((turn) => turn.files ?? []))]
    if (files.length === 0) return ""
    const candidates = [
      ...(targetDir ? [targetDir] : []),
      this.record.directory,
      ...(this.record.project ? [this.record.project] : []),
    ]
    const seen = new Set<string>()
    for (const dir of candidates) {
      if (seen.has(dir)) continue
      seen.add(dir)
      if (await this.deps.checkpoints.hasTree(dir, first.before)) {
        return this.deps.checkpoints.diff(dir, first.before, "working", files)
      }
    }
    return ""
  }
}

/** A message the host's exit cut off, as it reads after: ended, failed or interrupted. */
function interrupted(message: SessionMessageInfo): SessionMessageInfo {
  if (message.type === "assistant") {
    if (message.time.completed) return message
    const content = message.content.map((part) =>
      part.type === "tool" && part.state.status === "running"
        ? ({ ...part, state: { status: "error", input: (part.state as { input?: object }).input ?? {}, error: { type: "interrupted", message: "Mi stopped before the tool finished" } } } as Part)
        : part,
    )
    return { ...message, content, finish: "unknown", time: { ...message.time, completed: message.time.created } } as SessionMessageInfo
  }
  if (message.type === "compaction" && message.status === "running")
    return { ...message, status: "failed", error: { type: "interrupted", message: "Mi stopped before the compaction finished" } } as SessionMessageInfo
  if ((message.type as string) === "shell" && (message as unknown as { status: string }).status === "running")
    return { ...message, status: "exited" } as unknown as SessionMessageInfo
  return message
}

/** A subagent part Mi linked from its own `mi:subagent` tool: its input is Mi's, not the harness's. */
const linked = (tool: Tool) => tool.name === "task" && Boolean((tool.state as { metadata?: Record<string, unknown> }).metadata?.miSubagent)

/** A call to Mi's `subagent` tool as OpenCode's subagent part, linked to the child session. */
function asSubagent(tool: Tool, link: SubagentLink): Tool {
  const state = tool.state as Tool["state"] & { input?: Record<string, unknown>; metadata?: Record<string, unknown> }
  return {
    ...tool,
    name: "task",
    state: {
      ...state,
      input: { description: link.description ?? link.prompt.split("\n")[0]!.slice(0, 60), subagent_type: link.harnessName, prompt: link.prompt, model: `${link.harness}/${link.model}` },
      metadata: { ...state.metadata, sessionId: link.session, miSubagent: true },
    },
  } as Tool
}

/** Links a harness-native subagent tool call to its mirrored child session. */
function withNativeLink(tool: Tool, link: { sessionId: string; description?: string; agent?: string }): Tool {
  const state = tool.state as Tool["state"] & { input?: Record<string, unknown>; metadata?: Record<string, unknown> }
  const input: Record<string, unknown> = state.input ?? {}
  return {
    ...tool,
    name: "task",
    state: {
      ...state,
      input: {
        ...input,
        ...(!input.description && link.description ? { description: link.description } : {}),
        ...(!input.subagent_type && !input.agent && link.agent ? { subagent_type: link.agent } : {}),
      },
      metadata: { ...state.metadata, sessionId: link.sessionId },
    },
  } as Tool
}

function firstLine(text: string): string {
  const line = text
    .split("\n")
    .map((item) => item.trim())
    .find(Boolean)
  if (!line) return ""
  const stripped = line.replace(/^(?:#{1,6}\s+|[-*+]\s+|>\s+)+/, "").replace(/\s+/g, " ").trim()
  if (stripped.length <= 80) return stripped
  const cut = stripped.slice(0, 80)
  const space = cut.lastIndexOf(" ")
  return (space >= 40 ? cut.slice(0, space) : cut).trim()
}


