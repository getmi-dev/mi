// Muse Code through `muse serve` over MSP (Muse Session Protocol, NDJSON JSON-RPC 2.0 via StdioRpc).
// One `muse serve` process per Mi session. Muse always runs with permission profile `:ask-me` and approval mode
// `promptUnmatched` so every tool action reaches Mi's rules (`host.permission`), and `approval/decide` only ever
// selects single-use allow/deny choices. `access === "full"` relaxes only Muse's second fence (`--disable-sandbox`).
import { readFile } from "node:fs/promises"
import os from "node:os"
import type { FormField, TokenUsageInfo } from "@opencode/client"
import type {
  Access,
  Agent,
  CommandInfo,
  DriverHost,
  DriverSession,
  HarnessStatus,
  ModelInfo,
  NativeMessage,
  NativeSession,
  PermissionAnswer,
  Prompt,
  StartInput,
  ToolCall,
  UsageWindow,
} from "../driver"
import type { McpServer } from "../mcp"
import type { ResolvedSandbox } from "../permissions"
import {
  appendTail,
  asRecord,
  BaseDriver,
  clampPercent,
  DEFAULT_PROBE_TIMEOUT_MS,
  defined,
  errorMessage,
  isRecord,
  makeFilePatch,
  pickString,
  runCommand,
  shellQuote,
  toolCall,
  withTimeout,
} from "./driver-base"
import { StdioRpc, StdioRpcError, type StdioRpcOptions } from "./stdio-rpc"

const CLIENT = { name: "mi", title: "Mi", version: "0.1.0" }
const PROBE_TIMEOUT_MS = DEFAULT_PROBE_TIMEOUT_MS
const VERSION_TIMEOUT_MS = 5_000
const INTERRUPT_TIMEOUT_MS = 10_000
const INTERRUPT_SETTLE_MS = 5_000
const MAX_LIVE_OUTPUT = 64 * 1024
const MUSE_SIGN_IN = "Muse Code is not signed in. Run `muse login`, then try again."
const REASONING_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"])
const FALLBACK_EFFORTS = ["low", "medium", "high", "xhigh", "max"]
const FALLBACK_DEFAULT_EFFORT = "high"
const TOOLS_WITH_NATIVE_ROWS = new Set(["write_todos", "request_user_input", "workflow"])
const TERMINAL_ITEM_STATUSES = new Set(["completed", "failed", "cancelled", "rejected", "aborted"])
const SKILL_SOURCES = new Set(["bundled", "user", "project", "plugin"])

/** Minimal JSON-RPC connection surface needed by MuseDriver; tests inject a scripted implementation. */
export type MuseRpcLike = Pick<StdioRpc, "request" | "notify" | "running"> & {
  close(): Promise<void> | void
}

/** How the driver starts Muse Code: `muse` on PATH via StdioRpc, unless a test overrides it. */
export interface MuseRuntime {
  readonly executable: () => string | undefined
  /** Starts `muse serve` over stdio JSON-RPC 2.0; tests script it. */
  readonly connect?: (options: StdioRpcOptions) => MuseRpcLike
  /** Optional version probe override; defaults to `muse --version` when `connect` is not mocked. */
  readonly version?: () => Promise<string | undefined>
  /** Override for post-interrupt turn completion wait; tests use a short value. */
  readonly interruptSettleMs?: number
}

const RUNTIME: MuseRuntime = { executable: () => Bun.which("muse") ?? undefined }

// ── MSP wire shapes (subset of MSP v1 used by Mi) ───────────────────────────────────────────

interface MuseInitializeResult {
  readonly grantedCapabilities?: ReadonlyArray<string>
  readonly schema?: { readonly version?: number; readonly fingerprint?: string }
  readonly serverInfo?: { readonly name?: string; readonly version?: string }
}

interface MuseModelEntry {
  readonly modelId: string
  readonly displayLabel?: string
  readonly providerId?: string
  readonly isDefault?: boolean
  readonly contextLimit?: number | null
  readonly variants?: ReadonlyArray<string> | "unknown"
  readonly defaultReasoningEffort?: string
}

interface MuseModelListResult {
  readonly providerId?: string
  readonly source?: string
  readonly models?: ReadonlyArray<MuseModelEntry>
}

interface MuseSubscriptionUsage {
  readonly observedAtMs?: number
  readonly tier?: string
  readonly window?: { readonly usedPercent?: number; readonly windowDurationMins?: number; readonly resetsAtMs?: number }
  readonly weekly?: { readonly usedPercent?: number; readonly resetsAtMs?: number }
}

interface MuseUsageReadResult {
  readonly usage?: MuseSubscriptionUsage
}

interface MuseTokenUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedTokens?: number
  readonly reasoningTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
}

interface MuseSkillEntry {
  readonly selector: string
  readonly displayName?: string
  readonly description?: string
  readonly argumentHint?: string
  readonly aliases?: ReadonlyArray<string>
  readonly source?: string
}

interface MuseSessionInfo {
  readonly sessionId: string
  readonly modelId?: string | null
  readonly providerId?: string | null
  readonly workspaceRoot?: string | null
  readonly title?: string
  readonly generatedName?: string
  readonly name?: string
  readonly firstUserPrompt?: string
  readonly kind?: string
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly lastActivityAt?: string
}

interface MuseSessionResult {
  readonly session: MuseSessionInfo
  readonly history?: {
    readonly items?: ReadonlyArray<MuseItem> | null
    readonly noneReason?: string
    readonly snapshot?: { readonly state?: { readonly items?: ReadonlyArray<MuseItem> } } | null
  }
}

interface MuseWorkflowChild {
  readonly childId: string
  readonly attempt?: number
  readonly status?: string
  readonly label?: string
  readonly terminal?: string
  readonly failureKind?: string
  readonly failureReason?: string
}

interface MuseItem {
  readonly itemId: string
  readonly kind: string
  readonly revision: number
  readonly status: string
  readonly turnId?: string | null
  readonly commandId?: string
  readonly recordedAt?: string
  readonly retracted?: boolean
  readonly steered?: boolean
  readonly text?: string
  readonly summary?: ReadonlyArray<string>
  readonly tool?: string
  readonly args?: string
  readonly bashTitle?: string
  readonly visibleOutput?: string
  readonly failureReason?: string
  readonly fallbackText?: string
  readonly commandText?: string
  readonly exitCode?: number
  readonly entryId?: string
  readonly finalSummary?: string
  readonly children?: ReadonlyArray<MuseWorkflowChild>
  readonly subagentId?: string
  readonly parentSubagentId?: string
  readonly childSessionId?: string
  readonly objective?: string
  readonly role?: string
  readonly controlStatus?: string
  readonly result?: { readonly summary?: string; readonly text?: string; readonly errorKind?: string }
  readonly outcome?: string
  readonly trigger?: string
  readonly reason?: string
  readonly noticeSeverity?: string
}

interface MuseApprovalChoice {
  readonly choiceId: string
  readonly label?: string
  readonly decision: string
  readonly scope?: string
  readonly acceptsFeedback?: boolean
}

interface MuseApprovalStage {
  readonly argv?: ReadonlyArray<string>
  readonly requirementId?: { readonly approvalId: string; readonly sourceIndex: number }
}

interface MuseApproval {
  readonly approvalId: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly itemId?: string
  readonly toolName?: string
  readonly rawArgs?: string
  readonly currentRequirementId: { readonly approvalId: string; readonly sourceIndex: number }
  readonly availableChoices: ReadonlyArray<MuseApprovalChoice>
  readonly subject?: {
    readonly kind?: string
    readonly access?: string
    readonly command?: string
    readonly path?: string
    readonly paths?: ReadonlyArray<string>
    readonly host?: string
    readonly port?: number
    readonly protocol?: string
    readonly target?: string
    readonly origin?: { readonly kind?: string; readonly command?: string; readonly url?: string }
    readonly stages?: ReadonlyArray<MuseApprovalStage>
  }
}

interface MuseUserInputQuestion {
  readonly id: string
  readonly header?: string
  readonly question: string
  readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>
  readonly selection?: { readonly mode?: string; readonly minSelections?: number; readonly maxSelections?: number }
}

interface MuseUserInput {
  readonly userInputId: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly questions: ReadonlyArray<MuseUserInputQuestion>
}

// ── Driver ───────────────────────────────────────────────────────────────────────────────────

export class MuseDriver extends BaseDriver<MuseRuntime> {
  readonly id = "muse"
  readonly name = "Muse Code"
  readonly binary = "muse"
  // MSP `session/resume` cannot truncate/rewind in place, while `session/fork` accepts `cutPoint.lastTurnId`.
  override readonly capabilities = { rewind: false, forkAt: true }

  constructor(runtime: MuseRuntime = RUNTIME) {
    super(runtime)
  }

  protected override async probe(executable: string): Promise<HarnessStatus> {
    const cliVersion = await readVersion(executable, this.runtime)
    if (cliVersion.problem) {
      return {
        installed: true,
        ...(cliVersion.version ? { version: cliVersion.version } : {}),
        models: [],
        problem: cliVersion.problem,
        checkedAt: Date.now(),
      }
    }
    return this.withServer(os.homedir(), { readOnly: true }, async (rpc, init) => {
      const version = cliVersion.version ?? parseMuseVersion(init.serverInfo?.version ?? "")
      const [catalogResult, usageResult] = await Promise.all([
        rpc
          .request<MuseModelListResult>("model/list", {}, PROBE_TIMEOUT_MS)
          .then((value) => ({ ok: true as const, value }))
          .catch((error: unknown) => ({ ok: false as const, error })),
        rpc.request<MuseUsageReadResult>("usage/read", undefined, PROBE_TIMEOUT_MS).catch(() => undefined),
      ])
      const usage = usageResult?.usage
      const plan = usage?.tier?.trim() || undefined
      const limits = usage ? usageToLimits(usage) : undefined

      if (!catalogResult.ok) {
        if (isAuthError(catalogResult.error)) {
          return {
            installed: true,
            ...(version ? { version } : {}),
            signedIn: false,
            models: [],
            problem: MUSE_SIGN_IN,
            checkedAt: Date.now(),
          }
        }
        throw catalogResult.error
      }

      const { models, defaultModel } = mapModelCatalog(catalogResult.value)
      if (!models.length) {
        return {
          installed: true,
          ...(version ? { version } : {}),
          signedIn: false,
          ...(plan ? { plan } : {}),
          ...(limits ? { limits } : {}),
          models: [],
          problem: MUSE_SIGN_IN,
          checkedAt: Date.now(),
        }
      }

      const signedIn = usage !== undefined || catalogResult.value.source === "providerCatalog" ? true : undefined
      return {
        installed: true,
        ...(version ? { version } : {}),
        ...(signedIn !== undefined ? { signedIn } : {}),
        ...(plan ? { plan } : {}),
        models,
        ...(defaultModel ? { defaultModel } : {}),
        ...(limits ? { limits } : {}),
        checkedAt: Date.now(),
      }
    })
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new MuseSession(input, host, this.runtime)
  }

  async fork(input: { readonly directory: string; readonly id: string; readonly upTo?: string }): Promise<string> {
    const mint = createUuidV7Mint()
    return this.withServer(input.directory, { readOnly: false }, async (rpc) => {
      const forked = await rpc.request<MuseSessionResult>(
        "session/fork",
        {
          commandId: mint(),
          sessionId: input.id,
          excludeItems: true,
          ...(input.upTo ? { cutPoint: { lastTurnId: input.upTo } } : {}),
        },
        PROBE_TIMEOUT_MS,
      )
      return forked.session.sessionId
    })
  }

  async listNative(input: { readonly directory?: string; readonly limit: number }): Promise<NativeSession[]> {
    if (!this.runtime.executable()) return []
    return this.withServer(input.directory ?? os.homedir(), { readOnly: true }, async (rpc) => {
      const result = await rpc.request<{ readonly sessions?: ReadonlyArray<MuseSessionInfo> }>(
        "session/list",
        {
          limit: Math.min(200, Math.max(1, input.limit)),
          sort: "updated",
          ...(input.directory ? { workspaceRoot: input.directory } : {}),
        },
        PROBE_TIMEOUT_MS,
      )
      return (result.sessions ?? [])
        .filter((session) => session.kind !== "subagent")
        .map((session) => ({
          id: session.sessionId,
          title:
            session.title?.trim() ||
            session.generatedName?.trim() ||
            session.name?.trim() ||
            session.firstUserPrompt?.trim() ||
            "Muse session",
          directory: session.workspaceRoot ?? input.directory ?? "",
          updated: parseIsoMs(session.lastActivityAt ?? session.updatedAt),
          ...(session.createdAt ? { created: parseIsoMs(session.createdAt) } : {}),
        }))
    })
  }

  async readNative(input: { readonly directory: string; readonly id: string }): Promise<NativeMessage[]> {
    return this.withServer(input.directory, { readOnly: true }, async (rpc) => {
      const read = await rpc.request<MuseSessionResult>(
        "session/read",
        { sessionId: input.id, excludeItems: false },
        PROBE_TIMEOUT_MS,
      )
      const items = read.history?.items ?? read.history?.snapshot?.state?.items ?? []
      return foldNativeMessages(items, read.session.modelId ?? undefined)
    })
  }

  /** Short-lived `muse serve` process for status probes, listings, reads, and forks. */
  private async withServer<T>(
    directory: string,
    options: { readonly readOnly: boolean },
    run: (rpc: MuseRpcLike, init: MuseInitializeResult) => Promise<T>,
  ): Promise<T> {
    const args = options.readOnly
      ? ["serve", "--disable-shell", "--disable-write", "--no-session-log"]
      : ["serve", "--trust-workspace"]
    const rpc = connect(this.runtime, directory, args, {
      onNotification: () => {},
      onRequest: async () => {
        throw new Error("Mi answers nothing here")
      },
      onExit: () => {},
    })
    try {
      const init = await initialize(rpc, options.readOnly)
      return await run(rpc, init)
    } finally {
      await rpc.close()
    }
  }
}

// ── Session ──────────────────────────────────────────────────────────────────────────────────

interface TodoItem {
  readonly content: string
  readonly status: string
}

interface SubagentState {
  readonly id: string
  subagentId?: string
  running: boolean
  title?: string
  agent?: string
}

class MuseSession implements DriverSession {
  nativeId: string | undefined
  private rpc: MuseRpcLike | undefined
  private ready: Promise<void> | undefined
  private readonly mint = createUuidV7Mint()
  private running = false
  private compacting = false
  private interrupting = false
  private closed = false
  private needsRestart = false
  private turnId: string | undefined
  private model: string
  private resolvedModel: string | undefined
  private providerId: string | undefined
  private variant: string | undefined
  private agent: Agent
  private access: Access
  private sandbox: ResolvedSandbox | undefined
  private contextWindow: number | undefined
  private hasTokenUsage = false
  private skills: MuseSkillEntry[] = []
  /** Steered prompts awaiting confirmation on a `userMessage` item: `commandId -> Mi promptId`. */
  private readonly steered = new Map<string, string>()
  private readonly items = new Map<string, MuseItem>()
  private readonly itemRevisions = new Map<string, number>()
  private readonly completedItems = new Set<string>()
  private readonly startedTools = new Map<string, ToolCall>()
  private readonly streamText = new Map<string, string>()
  private readonly streamReasoning = new Map<string, string>()
  private readonly streamOutput = new Map<string, string>()
  private readonly subagents = new Map<string, SubagentState>()
  private readonly subagentByItem = new Map<string, string>()
  private readonly pendingApprovals = new Map<string, { controller: AbortController; stageKey: string }>()
  private readonly decidedStages = new Set<string>()
  private readonly resolvedApprovals = new Set<string>()
  private readonly pendingQuestions = new Map<string, AbortController>()
  private readonly settledQuestions = new Set<string>()
  private interruptTimer: ReturnType<typeof setTimeout> | undefined
  private todoState: { id: string; todos: TodoItem[] } | undefined

  constructor(
    private readonly input: StartInput,
    private readonly host: DriverHost,
    private readonly runtime: MuseRuntime,
  ) {
    this.nativeId = input.resume
    this.model = input.model
    this.variant = input.variant || undefined
    this.agent = input.agent
    this.access = input.access
    this.sandbox = input.sandbox
  }

  async prompt(prompt: Prompt) {
    if (this.closed) throw new Error("Session is closed")
    await this.ensure()
    if (this.closed || !this.rpc) throw new Error("Session is closed")

    const parts = await this.buildInputParts(prompt)
    if (this.closed || !this.rpc) throw new Error("Session is closed")
    const effort = validEffort(this.variant)

    if (this.running) {
      if (!this.turnId || this.compacting) {
        this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
        return
      }
      const commandId = this.mint()
      this.steered.set(commandId, prompt.id)
      try {
        await this.rpc.request("turn/steer", {
          commandId,
          sessionId: this.nativeId,
          expectedTurnId: this.turnId,
          input: parts,
          ...(effort ? { reasoningEffort: effort } : {}),
        })
        return
      } catch (error) {
        this.steered.delete(commandId)
        if (this.running) {
          this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
          throw error
        }
      }
    }

    if (this.closed || !this.rpc) throw new Error("Session is closed")
    if (this.needsRestart) {
      await this.ensure()
      if (this.closed || !this.rpc) throw new Error("Session is closed")
    }
    await this.syncModelIfNeeded()
    if (this.closed || !this.rpc) throw new Error("Session is closed")

    const commandId = this.mint()
    this.running = true
    this.compacting = false
    this.interrupting = false
    this.hasTokenUsage = false
    this.host.emit({ type: "turn.started", promptId: prompt.id })
    try {
      const started = await this.rpc.request<{ readonly turnId?: string }>("turn/start", {
        commandId,
        sessionId: this.nativeId,
        input: parts,
        displayText: prompt.text || (prompt.files.length ? "Image attachment" : ""),
        workspaceRoots: [this.input.directory],
        ifBusy: "queue",
        ...(effort ? { reasoningEffort: effort } : {}),
      })
      if (this.running && started?.turnId) this.turnId ??= started.turnId
    } catch (error) {
      const msg = isAuthError(error) ? MUSE_SIGN_IN : errorMessage(error)
      this.finishTurn({
        outcome: "failed",
        error: { type: isAuthError(error) ? "authRequired" : "harness", message: msg },
      })
    }
  }

  async compact(id: string) {
    if (this.closed) throw new Error("Session is closed")
    await this.ensure()
    if (this.closed || !this.rpc) throw new Error("Session is closed")

    this.running = true
    this.compacting = true
    this.interrupting = false
    this.host.emit({ type: "turn.started", promptId: id })
    this.host.emit({ type: "compaction", status: "started" })
    try {
      const result = await this.rpc!.request<{ readonly status?: string; readonly reason?: string }>("session/compact", {
        commandId: this.mint(),
        sessionId: this.nativeId,
      })
      if (result?.status === "noop") {
        this.host.emit({
          type: "compaction",
          status: "completed",
          summary: result.reason ?? "No context to compact",
        })
        this.finishTurn({ outcome: "succeeded" })
      } else if (result?.status && result.status !== "accepted") {
        const msg = result.reason ?? `Muse returned unexpected compaction status: ${result.status}`
        this.host.emit({ type: "compaction", status: "failed", summary: msg })
        this.finishTurn({ outcome: "failed", error: { type: "compaction", message: msg } })
      }
    } catch (error) {
      const msg = errorMessage(error)
      this.host.emit({ type: "compaction", status: "failed", summary: msg })
      this.finishTurn({ outcome: "failed", error: { type: "harness", message: msg } })
    }
  }

  async interrupt() {
    const rpc = this.rpc
    if (!this.running || !rpc) return
    this.interrupting = true
    this.abortPending()
    if (this.compacting || !this.turnId) {
      if (this.compacting) this.host.emit({ type: "compaction", status: "failed", summary: "Interrupted" })
      await this.stop()
      this.finishTurn({ outcome: "interrupted" })
      return
    }
    const turnId = this.turnId
    const stillInterrupting = () => this.rpc === rpc && this.turnId === turnId && this.interrupting
    try {
      await withTimeout(
        rpc.request("turn/interrupt", { commandId: this.mint(), sessionId: this.nativeId, turnId }),
        INTERRUPT_TIMEOUT_MS,
        "Muse did not confirm interruption",
      )
      if (!stillInterrupting()) return
      clearTimeout(this.interruptTimer)
      this.interruptTimer = setTimeout(() => {
        if (!stillInterrupting()) return
        this.host.log("muse did not finish turn after interrupt, closing server")
        void this.stop().finally(() => this.finishTurn({ outcome: "interrupted" }))
      }, this.runtime.interruptSettleMs ?? INTERRUPT_SETTLE_MS)
    } catch (error) {
      if (!stillInterrupting()) return
      this.host.log("muse interrupt failed, closing server", { error: errorMessage(error) })
      await this.stop()
      this.finishTurn({ outcome: "interrupted" })
    }
  }

  async stopSubagent(id: string) {
    const child = this.subagents.get(id)
    const subagentId = child?.subagentId ?? id
    if (!this.rpc?.running || !this.nativeId || !subagentId) return
    await this.rpc
      .request("subagent/stop", { commandId: this.mint(), sessionId: this.nativeId, subagentId })
      .catch(() => {})
  }

  async configure(input: { readonly model?: string; readonly variant?: string; readonly agent?: Agent; readonly access?: Access; readonly sandbox?: ResolvedSandbox }) {
    const prevArgs = this.launchArgs().join("\0")
    if (input.model !== undefined) this.model = input.model
    if (input.variant !== undefined) this.variant = input.variant || undefined
    if (input.agent !== undefined) this.agent = input.agent
    if (input.access !== undefined) this.access = input.access
    if (input.sandbox !== undefined) this.sandbox = input.sandbox

    const flagsChanged = this.launchArgs().join("\0") !== prevArgs
    if (flagsChanged && this.rpc?.running) {
      if (this.running) this.needsRestart = true
      else await this.stop()
      return
    }
    if (!this.rpc?.running || !this.nativeId) return

    if (input.model !== undefined) {
      await this.syncModelIfNeeded().catch((error: unknown) =>
        this.host.log("muse session/setModel failed", { error: errorMessage(error) }),
      )
    }
    if (input.variant !== undefined) {
      const effort = validEffort(this.variant) ?? null
      await this.rpc
        .request("session/setReasoningEffort", {
          commandId: this.mint(),
          sessionId: this.nativeId,
          reasoningEffort: effort,
        })
        .catch((error: unknown) => this.host.log("muse session/setReasoningEffort failed", { error: errorMessage(error) }))
    }
  }

  async close() {
    this.closed = true
    await this.stop()
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────────────────

  private launchArgs(): string[] {
    if (this.agent === "plan") return ["serve", "--trust-workspace", "--disable-shell", "--disable-write"]
    const mode = this.sandbox?.mode ?? (this.access === "full" ? "off" : "workspace-write")
    if (mode === "read-only") return ["serve", "--trust-workspace", "--disable-write"]
    return ["serve", "--trust-workspace", ...(mode === "off" ? ["--disable-sandbox"] : [])]
  }

  private ensure(): Promise<void> {
    if (this.rpc?.running && this.ready && (!this.needsRestart || this.running)) return this.ready
    const restart = this.needsRestart && !this.running && this.rpc !== undefined
    if (restart) this.needsRestart = false
    this.ready = (restart ? this.stop() : Promise.resolve())
      .then(() => this.open())
      .catch(async (error) => {
        await this.stop()
        throw error
      })
    return this.ready
  }

  private async open() {
    if (!this.runtime.executable()) throw new Error("Muse Code is not installed: `muse` was not found on PATH")
    const rpc = connect(this.runtime, this.input.directory, this.launchArgs(), {
      onNotification: (method, params) => {
        if (this.rpc === rpc) this.notification(method, asRecord(params))
      },
      onRequest: (method, params) => {
        if (this.rpc !== rpc) return Promise.reject(new Error("Muse session stopped"))
        return this.serverRequest(method, asRecord(params))
      },
      onExit: (code, stderr) => {
        if (this.rpc !== rpc) return
        clearTimeout(this.interruptTimer)
        this.interruptTimer = undefined
        this.abortPending()
        this.rpc = undefined
        this.ready = undefined
        if (this.closed) return
        this.host.log("muse serve exited", { code, stderr: stderr.slice(-1000) })
        this.finishAllSubagents("interrupted")
        if (this.running) {
          if (this.compacting) this.host.emit({ type: "compaction", status: "failed", summary: "Muse exited" })
          const outcome = this.interrupting ? "interrupted" : "failed"
          this.finishTurn(
            outcome === "interrupted"
              ? { outcome }
              : { outcome, error: { type: "harness", message: "Muse Code exited unexpectedly" } },
          )
        }
      },
      log: (text, extra) => this.host.log(text, extra),
    }, this.input.env)
    this.rpc = rpc
    const init = await initialize(rpc, false)
    if (this.closed || this.rpc !== rpc) return
    const granted = new Set(init.grantedCapabilities ?? [])
    const config = this.sessionConfig(granted.has("sessionMcp"))
    const requestedModel = this.model === "default" ? undefined : this.model

    if (this.nativeId) {
      const resumed = await rpc.request<MuseSessionResult>(
        "session/resume",
        {
          commandId: this.mint(),
          sessionId: this.nativeId,
          excludeItems: true,
          permissionProfile: ":ask-me",
          ...(requestedModel ? { modelId: requestedModel } : {}),
          ...(config ? { config } : {}),
        },
        PROBE_TIMEOUT_MS,
      )
      if (this.closed || this.rpc !== rpc) return
      this.resolvedModel = resumed.session.modelId ?? requestedModel ?? this.resolvedModel
      this.providerId = resumed.session.providerId ?? this.providerId
      await rpc.request(
        "session/setApprovalMode",
        { commandId: this.mint(), sessionId: this.nativeId, mode: "promptUnmatched" },
        PROBE_TIMEOUT_MS,
      )
    } else {
      const started = await rpc.request<MuseSessionResult>(
        "session/start",
        {
          commandId: this.mint(),
          workspaceRoot: this.input.directory,
          approvalMode: "promptUnmatched",
          permissionProfile: ":ask-me",
          ...(requestedModel ? { modelId: requestedModel } : {}),
          ...(config ? { config } : {}),
        },
        PROBE_TIMEOUT_MS,
      )
      if (this.closed || this.rpc !== rpc) return
      this.nativeId = started.session.sessionId
      this.resolvedModel = started.session.modelId ?? requestedModel
      this.providerId = started.session.providerId ?? undefined
      this.host.emit({ type: "native", id: this.nativeId })
    }
    if (this.closed || this.rpc !== rpc) return

    await Promise.all([
      this.refreshSkills(rpc),
      rpc
        .request<MuseUsageReadResult>("usage/read", undefined, PROBE_TIMEOUT_MS)
        .then((res) => {
          if (!this.closed && this.rpc === rpc && res?.usage) {
            this.host.emit({ type: "limits", windows: usageToLimits(res.usage) })
          }
        })
        .catch(() => {}),
    ])
  }

  private sessionConfig(allowMcp: boolean): Record<string, unknown> | undefined {
    const mcpServers = allowMcp && this.input.mcpServers?.length ? museMcpConfig(this.input.mcpServers) : undefined
    const developerPrompt = this.input.customAgent?.prompt?.trim() || undefined
    if (!mcpServers && !developerPrompt) return undefined
    return defined({ mcpServers, developerPrompt })
  }

  private async syncModelIfNeeded() {
    if (!this.rpc?.running || !this.nativeId) return
    if (this.model === "default" || this.model === this.resolvedModel) return
    await this.rpc.request("session/setModel", {
      commandId: this.mint(),
      sessionId: this.nativeId,
      model: { modelId: this.model, ...(this.providerId ? { providerId: this.providerId } : {}) },
    })
    this.resolvedModel = this.model
  }

  private async refreshSkills(rpc: MuseRpcLike) {
    if (!this.nativeId) return
    const list = await rpc
      .request<{ readonly skills?: ReadonlyArray<MuseSkillEntry> }>("skill/list", { sessionId: this.nativeId }, PROBE_TIMEOUT_MS)
      .catch(() => undefined)
    if (this.closed || this.rpc !== rpc || !list?.skills) return
    this.skills = [...list.skills]
    const commands: CommandInfo[] = this.skills.map((skill) => {
      const skillOrigin =
        skill.source === "project" ? "project" : skill.source === "bundled" || skill.source === "plugin" ? "harness" : undefined
      return {
        name: skill.selector,
        ...(skill.description || skill.displayName ? { description: skill.description || skill.displayName } : {}),
        ...(skill.argumentHint ? { hint: skill.argumentHint } : {}),
        skill: true,
        ...(skillOrigin ? { skillOrigin } : {}),
      }
    })
    this.host.emit({ type: "commands", commands })
  }

  private async buildInputParts(prompt: Prompt): Promise<Array<Record<string, unknown>>> {
    const parts: Array<Record<string, unknown>> = []
    const match = /^\/([\w.:-]+)(?:\s+([\s\S]*))?$/.exec(prompt.text.trim())
    const skill = match
      ? this.skills.find((entry) => entry.selector === match[1] || entry.aliases?.includes(match[1]!))
      : undefined
    const rawText = skill ? "" : prompt.text
    const skillArgs = skill ? match![2]?.trim() || undefined : undefined

    if (skill) {
      parts.push({
        type: "skill",
        selector: skill.selector,
        ...(skillArgs ? { arguments: skillArgs } : {}),
        ...(skill.source && SKILL_SOURCES.has(skill.source) ? { source: skill.source } : {}),
      })
    }

    const nonImages: string[] = []
    const imageParts: Array<Record<string, unknown>> = []
    for (const file of prompt.files) {
      if (file.mime.startsWith("image/")) {
        try {
          const bytes = await readFile(file.path)
          imageParts.push({ type: "image", base64Data: bytes.toString("base64"), mediaType: file.mime })
        } catch (error) {
          this.host.log("muse could not read image attachment", { path: file.path, error: errorMessage(error) })
          nonImages.push(file.path)
        }
      } else {
        nonImages.push(file.path)
      }
    }

    const body = nonImages.length ? [rawText, nonImages.join("\n")].filter(Boolean).join("\n\n") : rawText
    if (body) parts.push({ type: "text", text: body })
    parts.push(...imageParts)
    if (!parts.length) parts.push({ type: "text", text: prompt.text || " " })
    return parts
  }

  private abortPending() {
    for (const entry of this.pendingApprovals.values()) entry.controller.abort()
    this.pendingApprovals.clear()
    for (const controller of this.pendingQuestions.values()) controller.abort()
    this.pendingQuestions.clear()
  }

  private async stop() {
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    this.abortPending()
    const rpc = this.rpc
    this.rpc = undefined
    this.ready = undefined
    this.needsRestart = false
    this.items.clear()
    this.itemRevisions.clear()
    this.completedItems.clear()
    this.startedTools.clear()
    this.streamText.clear()
    this.streamReasoning.clear()
    this.streamOutput.clear()
    this.decidedStages.clear()
    this.resolvedApprovals.clear()
    this.settledQuestions.clear()
    this.todoState = undefined
    this.finishAllSubagents("interrupted")
    await rpc?.close()
  }

  // ── Notifications ────────────────────────────────────────────────────────────────────────

  private notification(method: string, params: Record<string, unknown>) {
    if (method === "usage/changed") {
      this.host.emit({ type: "limits", windows: usageToLimits(params as unknown as MuseSubscriptionUsage) })
      return
    }
    if (params.sessionId !== undefined && this.nativeId && params.sessionId !== this.nativeId) return

    switch (method) {
      case "turn/started": {
        const turnId = pickString(params, ["turnId"])
        if (!this.running) {
          this.running = true
          this.compacting = false
          this.interrupting = false
          this.turnId = turnId
          this.host.emit({ type: "turn.started" })
        } else if (turnId && !this.turnId) {
          this.turnId = turnId
        }
        return
      }
      case "item/started":
      case "item/updated":
      case "item/completed":
        return this.handleItem(method, params.item as MuseItem | undefined)
      case "item/delta":
        return this.handleDelta(params)
      case "turn/completed":
        return this.handleTurnCompleted(params)
      case "session/tokenUsage":
        return this.handleTokenUsage(params)
      case "session/contextUsage":
        return this.handleContextUsage(params)
      case "session/todoListChanged":
        return this.handleTodoList(params)
      case "session/modelChanged": {
        const modelId = pickString(params, ["modelId"])
        if (modelId) this.resolvedModel = modelId
        const providerId = pickString(params, ["providerId"])
        if (providerId) this.providerId = providerId
        return
      }
      case "session/nameChanged": {
        const title = pickString(params, ["generatedName", "name"])
        if (title) this.host.emit({ type: "title", title })
        return
      }
      case "skill/changed": {
        if (this.rpc?.running) void this.refreshSkills(this.rpc)
        return
      }
      case "turn/retryScheduled":
      case "turn/modelRetryScheduled": {
        const reason =
          pickString(params, ["reason"]) ??
          (typeof params.httpStatus === "number" ? `HTTP ${params.httpStatus}` : pickString(params, ["errorKind"])) ??
          "Model request failed"
        const nextAttempt = typeof params.nextAttempt === "number" ? params.nextAttempt : undefined
        const maxAttempts = typeof params.maxAttempts === "number" ? params.maxAttempts : undefined
        const prefix = nextAttempt && maxAttempts ? `Retrying (${nextAttempt}/${maxAttempts})` : "Retrying"
        this.host.emit({ type: "notice", level: "warning", text: `${prefix}: ${reason}` })
        return
      }
      case "approval/requested":
      case "approval/updated":
        return this.handleApproval(params as unknown as MuseApproval)
      case "approval/resolved":
        return this.handleApprovalResolved(params)
      case "userInput/requested":
        return this.handleUserInput(params as unknown as MuseUserInput)
      case "userInput/settled":
        return this.handleUserInputSettled(params)
      case "session/closed":
        if (this.running) {
          this.finishTurn({ outcome: "failed", error: { type: "harness", message: "Muse closed the session" } })
        }
        return
    }
  }

  private handleItem(method: "item/started" | "item/updated" | "item/completed", item: MuseItem | undefined) {
    if (!item || typeof item.itemId !== "string" || typeof item.kind !== "string") return
    const prevRev = this.itemRevisions.get(item.itemId) ?? 0
    const isTerminal = method === "item/completed" || TERMINAL_ITEM_STATUSES.has(item.status)
    if (prevRev > item.revision) return
    if (prevRev === item.revision && (!isTerminal || this.completedItems.has(item.itemId))) return
    this.itemRevisions.set(item.itemId, item.revision)

    switch (item.kind) {
      case "userMessage": {
        if (item.commandId && this.steered.has(item.commandId)) {
          const promptId = this.steered.get(item.commandId)!
          this.steered.delete(item.commandId)
          this.host.emit({ type: "prompt.delivered", promptId })
        } else if (item.steered && this.steered.size > 0) {
          const first = this.steered.entries().next().value
          if (first) {
            this.steered.delete(first[0])
            this.host.emit({ type: "prompt.delivered", promptId: first[1] })
          }
        }
        return
      }
      case "reminderChild":
        return
      case "agentMessage": {
        if (!isTerminal) {
          this.items.set(item.itemId, item)
          if (item.text) this.streamText.set(item.itemId, item.text)
          return
        }
        const text = item.text ?? this.streamText.get(item.itemId) ?? ""
        this.items.delete(item.itemId)
        this.streamText.delete(item.itemId)
        this.completedItems.add(item.itemId)
        if (text) this.host.emit({ type: "text.done", id: item.itemId, text })
        return
      }
      case "reasoning": {
        if (!isTerminal) {
          this.items.set(item.itemId, item)
          return
        }
        const text =
          (item.summary?.length ? item.summary.join("\n\n") : undefined) ??
          item.text ??
          this.streamReasoning.get(item.itemId) ??
          ""
        this.items.delete(item.itemId)
        this.streamReasoning.delete(item.itemId)
        this.completedItems.add(item.itemId)
        if (text) this.host.emit({ type: "reasoning.done", id: item.itemId, text })
        return
      }
      case "compaction": {
        const auto = item.trigger === "auto" || !this.compacting
        if (!isTerminal) {
          if (auto) this.host.emit({ type: "compaction", status: "started", auto: true })
          return
        }
        this.completedItems.add(item.itemId)
        const succeeded =
          item.status === "completed" && (!item.outcome || item.outcome === "compacted" || item.outcome === "noop")
        const summary = item.text ?? item.fallbackText ?? item.failureReason ?? item.reason
        this.host.emit({
          type: "compaction",
          status: succeeded ? "completed" : "failed",
          ...(summary ? { summary } : {}),
          ...(auto ? { auto: true } : {}),
        })
        if (this.compacting) {
          const outcome = succeeded ? "succeeded" : item.status === "cancelled" ? "interrupted" : "failed"
          this.finishTurn({
            outcome,
            ...(outcome === "failed"
              ? { error: { type: "compaction", message: summary || "Muse compaction failed" } }
              : {}),
          })
        }
        return
      }
      case "subagent":
        return this.handleSubagentItem(item, isTerminal)
      case "systemNotice": {
        const text = item.text ?? item.fallbackText ?? ""
        if (!text) return
        const level =
          item.noticeSeverity === "error" || item.noticeSeverity === "warning" || item.noticeSeverity === "info"
            ? item.noticeSeverity
            : undefined
        this.host.emit({ type: "notice", text, ...(level ? { level } : {}) })
        return
      }
      case "workflow": {
        this.handleToolItem(item, isTerminal)
        this.handleWorkflowChildren(item, isTerminal)
        return
      }
      case "toolCall":
      case "userShell":
      case "webSearch":
        return this.handleToolItem(item, isTerminal)
    }
  }

  private handleToolItem(item: MuseItem, isTerminal: boolean) {
    if (item.kind === "toolCall" && item.tool && TOOLS_WITH_NATIVE_ROWS.has(item.tool) && item.status !== "failed") return
    const prev = this.items.get(item.itemId)
    const merged: MuseItem =
      prev && prev.kind === item.kind ? { ...prev, ...item, tool: item.tool ?? prev.tool, args: item.args ?? prev.args } : item
    const call = museTool(merged, this.input.mcpServers)
    const existing = this.startedTools.get(item.itemId)

    if (!existing) {
      this.startedTools.set(item.itemId, call)
      this.host.emit({ type: "tool.started", call })
    } else if (!isTerminal) {
      const inputChanged = JSON.stringify(existing.input) !== JSON.stringify(call.input)
      if (inputChanged || merged.visibleOutput !== undefined) {
        if (inputChanged) this.startedTools.set(item.itemId, call)
        this.host.emit({
          type: "tool.updated",
          id: item.itemId,
          ...(inputChanged ? { input: call.input } : {}),
          ...(merged.visibleOutput !== undefined ? { metadata: { output: merged.visibleOutput } } : {}),
        })
      }
    }

    if (!isTerminal) {
      this.items.set(item.itemId, merged)
      return
    }

    const accumulated = this.streamOutput.get(item.itemId)
    this.items.delete(item.itemId)
    this.startedTools.delete(item.itemId)
    this.streamOutput.delete(item.itemId)
    this.completedItems.add(item.itemId)
    const result = museToolResult(merged, call, accumulated)
    const inputChanged = existing && JSON.stringify(existing.input) !== JSON.stringify(call.input)
    this.host.emit({
      type: "tool.done",
      id: item.itemId,
      ...result,
      ...(inputChanged ? { input: call.input } : {}),
    })
  }

  private handleSubagentItem(item: MuseItem, isTerminal: boolean) {
    const id = this.subagentByItem.get(item.itemId) ?? item.subagentId ?? item.childSessionId ?? item.itemId
    this.subagentByItem.set(item.itemId, id)
    const terminal = isTerminal || item.controlStatus === "resultReady" || item.controlStatus === "closed"
    const title = item.role?.trim() || firstLine(item.objective) || item.fallbackText?.trim() || "Muse subagent"
    const agent = item.role?.trim() || "Muse"
    let state = this.subagents.get(id)
    const isNew = !state

    if (!state) {
      state = { id, ...(item.subagentId ? { subagentId: item.subagentId } : {}), running: !terminal, title, agent }
      this.subagents.set(id, state)
      this.host.emit({
        type: "subagent.started",
        id,
        ...(item.parentSubagentId ? { parentId: item.parentSubagentId } : {}),
        title,
        agent,
        ...(item.objective ? { prompt: item.objective } : {}),
      })
    } else {
      if (item.subagentId) state.subagentId = item.subagentId
      if (!terminal) {
        if (!state.running) state.running = true
        this.host.emit({
          type: "subagent.updated",
          id,
          ...(item.role ? { agent } : {}),
          status: "running",
        })
      }
    }

    if (terminal) {
      this.completedItems.add(item.itemId)
      const outcome =
        item.status === "cancelled"
          ? "interrupted"
          : item.status === "failed" || item.result?.errorKind
            ? "failed"
            : "succeeded"
      const summary = item.result?.text ?? item.result?.summary
      const error = outcome === "failed" ? item.failureReason ?? item.result?.errorKind ?? "Subagent failed" : undefined
      if (isNew || state.running) {
        state.running = false
        this.host.emit({
          type: "subagent.done",
          id,
          outcome,
          ...(summary ? { summary } : {}),
          ...(error ? { error } : {}),
        })
      }
    }
  }

  private handleWorkflowChildren(item: MuseItem, workflowTerminal: boolean) {
    for (const child of item.children ?? []) {
      const id = `${item.itemId}:${child.childId}`
      const title = child.label?.trim() || child.childId
      const terminal = child.terminal !== undefined || workflowTerminal
      let state = this.subagents.get(id)
      const isNew = !state
      if (!state) {
        state = { id, running: !terminal, title, agent: "Muse" }
        this.subagents.set(id, state)
        this.host.emit({ type: "subagent.started", id, toolCallId: item.itemId, title, agent: "Muse" })
      } else if (!terminal && !state.running) {
        state.running = true
        this.host.emit({ type: "subagent.updated", id, toolCallId: item.itemId, status: "running" })
      }
      if (terminal && (isNew || state.running)) {
        state.running = false
        const failed = child.failureKind !== undefined || (child.terminal !== undefined && child.terminal !== "completed" && child.terminal !== "cancelled")
        const outcome = child.terminal === "cancelled" ? "interrupted" : failed ? "failed" : "succeeded"
        const error = outcome === "failed" ? child.failureReason ?? child.failureKind ?? "Workflow child failed" : undefined
        this.host.emit({ type: "subagent.done", id, outcome, ...(error ? { error } : {}) })
      }
    }
  }

  private finishAllSubagents(outcome: "interrupted" | "failed") {
    for (const child of this.subagents.values()) {
      if (!child.running) continue
      child.running = false
      this.host.emit({ type: "subagent.done", id: child.id, outcome })
    }
    this.subagents.clear()
    this.subagentByItem.clear()
  }

  private handleDelta(params: Record<string, unknown>) {
    const itemId = pickString(params, ["itemId"])
    const delta = typeof params.delta === "string" ? params.delta : ""
    if (!itemId || !delta) return
    const field = typeof params.field === "string" ? params.field : "text"
    const item = this.items.get(itemId)

    if (item?.kind === "reasoning" || field.startsWith("summary.")) {
      this.streamReasoning.set(itemId, (this.streamReasoning.get(itemId) ?? "") + delta)
      this.host.emit({ type: "reasoning.delta", id: itemId, delta })
      return
    }
    if (field === "output" || field === "visibleOutput") {
      const next = appendTail(this.streamOutput.get(itemId) ?? "", delta, MAX_LIVE_OUTPUT)
      this.streamOutput.set(itemId, next)
      this.host.emit({ type: "tool.updated", id: itemId, metadata: { output: next } })
      return
    }
    if (!item || item.kind === "agentMessage") {
      this.streamText.set(itemId, (this.streamText.get(itemId) ?? "") + delta)
      this.host.emit({ type: "text.delta", id: itemId, delta })
    }
  }

  private handleTurnCompleted(params: Record<string, unknown>) {
    if (this.compacting) return
    const turnId = pickString(params, ["turnId"])
    if (turnId && this.turnId && turnId !== this.turnId) return
    const usage = isRecord(params.usage) ? (params.usage as MuseTokenUsage) : undefined
    if (usage && !this.hasTokenUsage) {
      this.host.emit({
        type: "usage",
        context: mapTokens(usage),
        ...(this.contextWindow ? { contextWindow: this.contextWindow } : {}),
      })
    }
    const terminal = pickString(params, ["terminal"]) ?? "completed"
    const outcome =
      this.interrupting || terminal === "cancelled"
        ? "interrupted"
        : terminal === "completed"
          ? "succeeded"
          : "failed"
    const err = asRecord(params.error)
    const errKind = pickString(err, ["kind"]) ?? "harness"
    const rawMsg = pickString(err, ["message"]) ?? pickString(params, ["reason"]) ?? "Muse turn failed"
    const errMessage = errKind === "authRequired" && !/muse login/i.test(rawMsg) ? MUSE_SIGN_IN : rawMsg
    this.finishTurn({
      outcome,
      ...(outcome === "failed" ? { error: { type: errKind, message: errMessage } } : {}),
      ...(turnId ? { checkpoint: turnId } : {}),
    })
  }

  private handleTokenUsage(params: Record<string, unknown>) {
    const usage = isRecord(params.usage) ? (params.usage as MuseTokenUsage) : undefined
    if (!usage) return
    this.hasTokenUsage = true
    const promptTokens = typeof params.promptTokens === "number" ? params.promptTokens : undefined
    this.host.emit({
      type: "usage",
      context: mapTokens(usage, promptTokens),
      ...(this.contextWindow ? { contextWindow: this.contextWindow } : {}),
    })
  }

  private handleContextUsage(params: Record<string, unknown>) {
    const windowTokens = typeof params.windowTokens === "number" && params.windowTokens > 0 ? params.windowTokens : undefined
    const usedTokens = typeof params.usedTokens === "number" && params.usedTokens >= 0 ? params.usedTokens : undefined
    if (windowTokens) this.contextWindow = windowTokens
    if (windowTokens || (usedTokens !== undefined && !this.hasTokenUsage)) {
      this.host.emit({
        type: "usage",
        ...(windowTokens ? { contextWindow: windowTokens } : {}),
        ...(usedTokens !== undefined && !this.hasTokenUsage
          ? { context: { input: usedTokens, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }
          : {}),
      })
    }
  }

  private handleTodoList(params: Record<string, unknown>) {
    const rawItems = Array.isArray(params.items) ? params.items : []
    const todos: TodoItem[] = rawItems.flatMap((entry) => {
      const item = asRecord(entry)
      const content = typeof item.text === "string" ? item.text.trim() : ""
      const status = typeof item.status === "string" ? item.status : "pending"
      if (!content || status === "cancelled") return []
      return [{ content, status: status === "inProgress" ? "in_progress" : status }]
    })
    const id = `todo-${this.turnId ?? "session"}`
    if (this.todoState?.id !== id) {
      this.todoState = { id, todos }
      this.host.emit({
        type: "tool.started",
        call: { id, name: "todowrite", input: { todos }, native: { name: "todowrite", input: { todos } } },
      })
    } else {
      this.todoState.todos = todos
      this.host.emit({ type: "tool.updated", id, input: { todos } })
    }
  }

  private finishTurn(input: {
    readonly outcome: "succeeded" | "failed" | "interrupted"
    readonly error?: { readonly type: string; readonly message: string }
    readonly checkpoint?: string
  }) {
    if (!this.running) return
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    this.abortPending()
    for (const itemId of this.startedTools.keys()) {
      this.host.emit({ type: "tool.done", id: itemId, output: "", error: "Interrupted" })
    }
    this.startedTools.clear()
    this.items.clear()
    this.itemRevisions.clear()
    this.completedItems.clear()
    this.streamText.clear()
    this.streamReasoning.clear()
    this.streamOutput.clear()
    this.decidedStages.clear()
    this.resolvedApprovals.clear()
    this.settledQuestions.clear()
    if (this.todoState) {
      const { id, todos } = this.todoState
      this.todoState = undefined
      this.host.emit({ type: "tool.done", id, output: `${todos.length} todos`, input: { todos } })
    }
    for (const promptId of this.steered.values()) {
      this.host.emit({ type: "prompt.dropped", promptId })
    }
    this.steered.clear()
    this.running = false
    this.compacting = false
    this.interrupting = false
    this.turnId = undefined
    this.host.emit({ type: "turn.completed", ...input })
  }

  // ── Approvals & User Input ───────────────────────────────────────────────────────────────

  private async serverRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "approval/request") {
      this.handleApproval(params as unknown as MuseApproval)
      return {}
    }
    if (method === "userInput/request") {
      this.handleUserInput(params as unknown as MuseUserInput)
      return {}
    }
    throw new Error(`Mi doesn't handle ${method}`)
  }

  private handleApproval(approval: MuseApproval) {
    if (!approval?.approvalId || !approval.currentRequirementId) return
    if (approval.sessionId && this.nativeId && approval.sessionId !== this.nativeId) return
    if (this.resolvedApprovals.has(approval.approvalId)) return
    const stageKey = `${approval.approvalId}:${approval.currentRequirementId.sourceIndex}`
    if (this.decidedStages.has(stageKey)) return
    const existing = this.pendingApprovals.get(approval.approvalId)
    if (existing?.stageKey === stageKey) return
    if (existing) existing.controller.abort()

    const controller = new AbortController()
    this.pendingApprovals.set(approval.approvalId, { controller, stageKey })
    const call = this.approvalToToolCall(approval)

    void this.decideApproval(approval, stageKey, call, controller).catch((error: unknown) =>
      this.host.log("muse approval handling failed", { approvalId: approval.approvalId, error: errorMessage(error) }),
    )
  }

  private async decideApproval(
    approval: MuseApproval,
    stageKey: string,
    call: ToolCall,
    controller: AbortController,
  ) {
    let answer: PermissionAnswer
    try {
      answer = await this.host.permission(call, controller.signal)
    } finally {
      if (this.pendingApprovals.get(approval.approvalId)?.controller === controller) {
        this.pendingApprovals.delete(approval.approvalId)
      }
    }
    if (controller.signal.aborted || this.closed || !this.rpc?.running) return
    this.decidedStages.add(stageKey)

    let choice = selectSingleUseChoice(approval.availableChoices ?? [], answer.allow)
    let fellBackToDeny = false
    if (!choice && answer.allow) {
      fellBackToDeny = true
      choice = selectSingleUseChoice(approval.availableChoices ?? [], false)
      this.host.log("muse offered no single-use allow choice; declining instead of granting persistent scope", {
        approvalId: approval.approvalId,
        choiceId: choice?.choiceId,
      })
    }
    if (!choice) {
      this.host.log("muse offered no single-use approval choice; interrupting turn", {
        approvalId: approval.approvalId,
        allow: answer.allow,
      })
      void this.interrupt()
      return
    }
    const feedback = choice.acceptsFeedback
      ? !answer.allow
        ? answer.message || undefined
        : fellBackToDeny
          ? "No single-use approval choice was available."
          : undefined
      : undefined
    await this.rpc
      .request("approval/decide", {
        commandId: this.mint(),
        sessionId: this.nativeId,
        approvalId: approval.approvalId,
        requirementId: approval.currentRequirementId,
        choiceId: choice.choiceId,
        ...(feedback ? { feedback } : {}),
      })
      .catch((error: unknown) =>
        this.host.log("muse approval/decide failed", { approvalId: approval.approvalId, error: errorMessage(error) }),
      )
    if (!answer.allow && answer.interrupt) void this.interrupt()
  }

  private handleApprovalResolved(params: Record<string, unknown>) {
    const approvalId = pickString(params, ["approvalId"])
    if (!approvalId) return
    this.resolvedApprovals.add(approvalId)
    const pending = this.pendingApprovals.get(approvalId)
    if (!pending) return
    this.pendingApprovals.delete(approvalId)
    pending.controller.abort()
  }

  private approvalToToolCall(approval: MuseApproval): ToolCall {
    const id = approval.itemId ?? approval.approvalId
    const rawArgs = parseJsonRecord(approval.rawArgs)
    const subject = approval.subject
    const rawName = approval.toolName ?? subject?.kind ?? "permission"

    if (subject?.kind === "shell") {
      const stage = subject.stages?.find(
        (entry) => entry.requirementId?.sourceIndex === approval.currentRequirementId.sourceIndex,
      )
      const stageCmd = stage?.argv?.length ? stage.argv.map(shellQuote).join(" ") : undefined
      const command = stageCmd || subject.command || pickString(rawArgs, ["command", "cmd"]) || ""
      const nativeInput = defined({ command: command || undefined })
      return toolCall(id, "bash", { command }, { name: "bash", input: nativeInput })
    }
    if (subject?.kind === "fileAccess") {
      const extraPaths = Array.isArray(subject.paths)
        ? subject.paths.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
        : Array.isArray(rawArgs.paths)
          ? rawArgs.paths.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
          : []
      const filePath = subject.path ?? pickString(rawArgs, ["file_path", "path", "filePath", "target_file"]) ?? extraPaths[0] ?? ""
      const paths = [...new Set([filePath, ...extraPaths].filter(Boolean))]
      const nativeInput = defined({
        path: filePath || undefined,
        paths: paths.length > 1 ? paths : undefined,
      })
      if (subject.access === "read") {
        return toolCall(id, "read", { path: filePath, ...(paths.length > 1 ? { paths } : {}) }, { name: "read", input: nativeInput })
      }
      const mapped = /write|create/i.test(rawName) ? "write" : "edit"
      return toolCall(id, mapped, { path: filePath, ...(paths.length > 1 ? { paths } : {}) }, { name: "edit", input: nativeInput })
    }
    if (subject?.kind === "network") {
      const hostUrl = subject.host
        ? `${subject.protocol ?? "https"}://${subject.host}${subject.port ? `:${subject.port}` : ""}`
        : undefined
      const url = subject.origin?.url ?? pickString(rawArgs, ["url"]) ?? hostUrl ?? ""
      const nativeInput = defined({ url: url || undefined })
      return toolCall(id, "webfetch", { url }, { name: "webfetch", input: nativeInput })
    }
    const existing = approval.itemId ? this.startedTools.get(approval.itemId) : undefined
    if (existing) return existing
    return mapMuseToolName(id, rawName, rawArgs, this.input.mcpServers)
  }

  private handleUserInput(request: MuseUserInput) {
    if (!request?.userInputId || !Array.isArray(request.questions)) return
    if (request.sessionId && this.nativeId && request.sessionId !== this.nativeId) return
    if (this.settledQuestions.has(request.userInputId) || this.pendingQuestions.has(request.userInputId)) return

    const controller = new AbortController()
    this.pendingQuestions.set(request.userInputId, controller)
    void this.answerUserInput(request, controller).catch((error: unknown) =>
      this.host.log("muse userInput handling failed", { userInputId: request.userInputId, error: errorMessage(error) }),
    )
  }

  private async answerUserInput(request: MuseUserInput, controller: AbortController) {
    const fields: FormField[] = request.questions.map((question) => {
      const options = question.options?.map((opt) => ({
        value: opt.label,
        label: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
      }))
      if (question.selection?.mode === "multiple" && options?.length) {
        return {
          type: "multiselect",
          key: question.id,
          title: question.header || "Question",
          description: question.question,
          options,
          ...(question.selection.minSelections !== undefined ? { minItems: question.selection.minSelections } : {}),
          ...(question.selection.maxSelections !== undefined ? { maxItems: question.selection.maxSelections } : {}),
          required: true,
        } as FormField
      }
      return {
        type: "string",
        key: question.id,
        title: question.header || "Question",
        description: question.question,
        ...(options?.length ? { options, custom: true } : {}),
        required: true,
      } as FormField
    })

    const first = fields[0]
    if (!first) {
      if (this.pendingQuestions.get(request.userInputId) === controller) {
        this.pendingQuestions.delete(request.userInputId)
      }
      return
    }
    let response: Record<string, unknown> | undefined
    try {
      response = await this.host.question(
        { title: request.questions[0]?.header || "Question", fields: [first, ...fields.slice(1)] },
        controller.signal,
      )
    } finally {
      if (this.pendingQuestions.get(request.userInputId) === controller) {
        this.pendingQuestions.delete(request.userInputId)
      }
    }
    if (controller.signal.aborted || this.closed || !this.rpc?.running) return
    this.settledQuestions.add(request.userInputId)

    if (!response) {
      await this.rpc
        .request("userInput/cancel", {
          commandId: this.mint(),
          sessionId: this.nativeId,
          userInputId: request.userInputId,
        })
        .catch(() => {})
      return
    }

    const answers = request.questions.map((question) => {
      const raw = response[question.id]
      const values = Array.isArray(raw) ? raw.map(String) : raw !== undefined ? [String(raw)] : []
      const optionLabels = new Set((question.options ?? []).map((opt) => opt.label))
      const selected = values.filter((val) => optionLabels.has(val))
      const freeText = values.filter((val) => !optionLabels.has(val)).join("\n")
      return {
        questionId: question.id,
        ...(selected.length
          ? question.selection?.mode === "multiple"
            ? { selectedLabels: selected }
            : { selectedLabel: selected[0] }
          : {}),
        ...(freeText ? (selected.length ? { note: freeText } : { freeText }) : {}),
      }
    })
    await this.rpc
      .request("userInput/answer", {
        commandId: this.mint(),
        sessionId: this.nativeId,
        userInputId: request.userInputId,
        answers,
      })
      .catch(() => {})
  }

  private handleUserInputSettled(params: Record<string, unknown>) {
    const id = pickString(params, ["userInputId"])
    if (!id) return
    this.settledQuestions.add(id)
    const controller = this.pendingQuestions.get(id)
    if (!controller) return
    this.pendingQuestions.delete(id)
    controller.abort()
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────

function makeMuseEnv(extraEnv?: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key.toUpperCase() !== "META_API_KEY") env[key] = value
  }
  if (extraEnv) Object.assign(env, extraEnv)
  env.MUSE_NO_AUTO_UPDATE = "1"
  env.DO_NOT_TRACK = "1"
  return env
}

function connect(
  runtime: MuseRuntime,
  directory: string,
  args: ReadonlyArray<string>,
  handlers: Pick<StdioRpcOptions, "onNotification" | "onRequest" | "onExit" | "log">,
  extraEnv?: Readonly<Record<string, string>>,
): MuseRpcLike {
  const options: StdioRpcOptions = {
    label: "Muse",
    jsonrpcVersion: true,
    command: [runtime.executable() ?? "muse", ...args],
    cwd: directory,
    env: makeMuseEnv(extraEnv),
    ...handlers,
  }
  return runtime.connect ? runtime.connect(options) : new StdioRpc(options)
}

async function initialize(rpc: MuseRpcLike, readOnly: boolean): Promise<MuseInitializeResult> {
  const result = await rpc.request<MuseInitializeResult>(
    "initialize",
    {
      clientInfo: CLIENT,
      capabilities: { requestedCapabilities: readOnly ? [] : ["sessionMcp"] },
    },
    PROBE_TIMEOUT_MS,
  )
  if (result?.schema?.version !== 1) {
    throw new Error("Muse Code returned an unsupported MSP protocol version")
  }
  rpc.notify("initialized")
  return result
}

/** Monotonic RFC 9562 UUIDv7 generator for MSP `commandId` values. */
function createUuidV7Mint(): () => string {
  let lastMs = -1
  let seq = 0
  return () => {
    let now = Date.now()
    if (now <= lastMs) {
      now = lastMs
      seq += 1
      if (seq > 0x0fff) {
        now += 1
        seq = 0
      }
    } else {
      seq = 0
    }
    lastMs = now
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    let ts = now
    for (let i = 5; i >= 0; i -= 1) {
      bytes[i] = ts & 0xff
      ts = Math.floor(ts / 256)
    }
    bytes[6] = 0x70 | ((seq >> 8) & 0x0f)
    bytes[7] = seq & 0xff
    bytes[8] = (bytes[8]! & 0x3f) | 0x80
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
}

async function readVersion(executable: string, runtime: MuseRuntime): Promise<{ version?: string; problem?: string }> {
  if (runtime.version) {
    const v = await runtime.version().catch(() => undefined)
    return v ? { version: parseMuseVersion(v) ?? v } : {}
  }
  if (runtime.connect) return {}
  try {
    const out = await runCommand([executable, "--version"], { env: makeMuseEnv(), timeoutMs: VERSION_TIMEOUT_MS })
    const version = parseMuseVersion(`${out.stdout}\n${out.stderr}`)
    if (out.code !== 0) {
      return {
        ...(version ? { version } : {}),
        problem: out.stderr.includes("installed binary is missing")
          ? "Muse Code has not finished installing. Run `muse --version`, then try again."
          : "Muse Code CLI failed to run.",
      }
    }
    return version ? { version } : {}
  } catch {
    return {}
  }
}

function parseMuseVersion(output: string): string | undefined {
  return (
    output.match(/\b\d+\.\d+\.\d+-R\d+(?:\.\d+)?\b/)?.[0] ??
    output.match(/\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/)?.[1]
  )
}

function isAuthError(error: unknown): boolean {
  if (error instanceof StdioRpcError) {
    const data = asRecord(error.error.data)
    if (data.kind === "authRequired") return true
  }
  const msg = errorMessage(error)
  return /not\s+(?:signed|logged)\s+in|auth(?:entication)?\s+required|unauthenticated|unauthorized|muse login/i.test(msg)
}

function mapModelCatalog(catalog: MuseModelListResult): { models: ModelInfo[]; defaultModel?: string } {
  const seen = new Set<string>()
  const models: ModelInfo[] = []
  let defaultModel: string | undefined

  for (const entry of catalog.models ?? []) {
    if (!entry.modelId || seen.has(entry.modelId)) continue
    if (catalog.providerId && entry.providerId && entry.providerId !== catalog.providerId) continue
    seen.add(entry.modelId)

    const rawLabel = entry.displayLabel?.trim() || entry.modelId
    const name =
      rawLabel === entry.modelId && rawLabel.startsWith("muse-")
        ? rawLabel.replaceAll("-", " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
        : rawLabel
    const reported = Array.isArray(entry.variants)
    const variants = (reported ? entry.variants : FALLBACK_EFFORTS).filter((tier) => REASONING_EFFORTS.has(tier))
    const preferred = reported ? entry.defaultReasoningEffort : FALLBACK_DEFAULT_EFFORT
    const defaultVariant = variants.find((tier) => tier === preferred) ?? variants[0]

    models.push({
      id: entry.modelId,
      name,
      ...(variants.length ? { variants } : {}),
      ...(defaultVariant ? { defaultVariant } : {}),
      ...(typeof entry.contextLimit === "number" && entry.contextLimit > 0 ? { contextWindow: entry.contextLimit } : {}),
    })
    if (entry.isDefault && !defaultModel) defaultModel = entry.modelId
  }

  return { models, defaultModel: defaultModel ?? models[0]?.id }
}

function usageToLimits(usage: MuseSubscriptionUsage): UsageWindow[] {
  const windows: UsageWindow[] = []
  if (usage.window && typeof usage.window.usedPercent === "number") {
    const mins = usage.window.windowDurationMins
    const label = mins === 300 ? "5-hour limit" : mins ? `${mins}-minute limit` : "Session limit"
    windows.push({
      id: "window",
      label,
      usedPercent: clampPercent(Math.round(usage.window.usedPercent)),
      ...(typeof usage.window.resetsAtMs === "number" ? { resetsAt: usage.window.resetsAtMs } : {}),
    })
  }
  if (usage.weekly && typeof usage.weekly.usedPercent === "number") {
    windows.push({
      id: "weekly",
      label: "Weekly limit",
      usedPercent: clampPercent(Math.round(usage.weekly.usedPercent)),
      ...(typeof usage.weekly.resetsAtMs === "number" ? { resetsAt: usage.weekly.resetsAtMs } : {}),
    })
  }
  return windows
}

function validEffort(value: string | undefined): string | undefined {
  return value && REASONING_EFFORTS.has(value) ? value : undefined
}

/** Converts Mi's MCP servers into Muse's `SessionConfig.mcpServers` (all marked `optional`). */
function museMcpConfig(servers: ReadonlyArray<McpServer>): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    servers.map((server) => [
      server.name,
      server.type === "local"
        ? defined({
            transport: "stdio",
            mode: "optional",
            command: server.command,
            args: server.args.length ? server.args : undefined,
            env: Object.keys(server.env).length ? server.env : undefined,
          })
        : defined({
            transport: "streamableHttp",
            mode: "optional",
            url: server.url,
            headers: Object.keys(server.headers).length ? server.headers : undefined,
          }),
    ]),
  )
}

/**
 * Picks ONLY a single-use approval choice so Muse never persists session/local rules past Mi's policy.
 * Shell approvals may omit `denied` and offer `abort`, so denies fall back to `abort`.
 */
function selectSingleUseChoice(
  choices: ReadonlyArray<MuseApprovalChoice>,
  allow: boolean,
): MuseApprovalChoice | undefined {
  const isOnce = (choice: MuseApprovalChoice) => choice.scope === undefined || choice.scope === "once"
  if (allow) {
    return choices.find((choice) => choice.decision === "approved" && isOnce(choice))
  }
  return (
    choices.find((choice) => choice.decision === "denied" && isOnce(choice)) ??
    choices.find((choice) => choice.decision === "abort" && isOnce(choice)) ??
    choices.find((choice) => choice.decision === "abort")
  )
}

function mapTokens(usage: MuseTokenUsage, promptTokens?: number): TokenUsageInfo {
  const cacheRead = usage.cacheReadTokens ?? usage.cachedTokens ?? 0
  const cacheWrite = usage.cacheWriteTokens ?? 0
  const input =
    promptTokens !== undefined
      ? Math.max(0, promptTokens - cacheRead - cacheWrite)
      : Math.max(0, (usage.inputTokens ?? 0) - cacheRead)
  return {
    input,
    output: usage.outputTokens ?? 0,
    reasoning: usage.reasoningTokens ?? 0,
    cache: { read: cacheRead, write: cacheWrite },
  }
}

function parseJsonRecord(text: string | undefined): Record<string, unknown> {
  if (!text) return {}
  try {
    return asRecord(JSON.parse(text))
  } catch {
    return {}
  }
}

function museTool(item: MuseItem, mcpServers?: ReadonlyArray<McpServer>): ToolCall {
  const args = parseJsonRecord(item.args)
  if (item.kind === "userShell") {
    const command = item.commandText ?? ""
    return toolCall(item.itemId, "bash", { command }, { name: "bash", input: { command } })
  }
  if (item.kind === "webSearch") {
    const query = pickString(args, ["query", "q"]) ?? item.text ?? ""
    return toolCall(item.itemId, "websearch", { query }, { name: "websearch", input: defined({ ...args, query }) })
  }
  if (item.kind === "workflow") {
    const description = item.entryId ?? "Workflow"
    return toolCall(item.itemId, "task", { description, subagent_type: "Muse" }, { name: "workflow", input: { entryId: item.entryId } })
  }
  return mapMuseToolName(
    item.itemId,
    item.tool ?? item.kind,
    args,
    mcpServers,
    item.commandText,
    item.bashTitle,
  )
}

function mapMuseToolName(
  id: string,
  rawName: string,
  args: Record<string, unknown>,
  mcpServers?: ReadonlyArray<McpServer>,
  commandText?: string,
  bashTitle?: string,
): ToolCall {
  const native = { name: rawName, input: args }

  // MCP tool calls: `mcp__<server>__<tool>`, `mcp:<server>:<tool>`, or `<server>/<tool>` / `<server>.<tool>`.
  const mcpDouble = /^mcp__(.+?)__(.+)$/.exec(rawName) ?? /^mcp:([^:]+):(.+)$/.exec(rawName)
  if (mcpDouble) {
    return toolCall(id, `${mcpDouble[1]}_${mcpDouble[2]}`, args, {
      name: `mcp__${mcpDouble[1]}__${mcpDouble[2]}`,
      input: args,
    })
  }
  if (mcpServers?.length) {
    for (const server of mcpServers) {
      if (rawName.startsWith(`${server.name}/`) || rawName.startsWith(`${server.name}.`)) {
        const tool = rawName.slice(server.name.length + 1)
        return toolCall(id, `${server.name}_${tool}`, args, {
          name: `mcp__${server.name}__${tool}`,
          input: args,
        })
      }
    }
  }
  const mcpSlash = /^([A-Za-z0-9_-]+)\/(.+)$/.exec(rawName)
  if (mcpSlash) {
    return toolCall(id, `${mcpSlash[1]}_${mcpSlash[2]}`, args, {
      name: `mcp__${mcpSlash[1]}__${mcpSlash[2]}`,
      input: args,
    })
  }

  const normalized = rawName.toLowerCase()
  if (/^(?:bash|shell|exec_command|run_command|execute_command|local_shell|terminal)$/.test(normalized)) {
    const command = commandText ?? pickString(args, ["command", "cmd", "script"]) ?? ""
    const description = bashTitle ?? pickString(args, ["description"])
    return toolCall(id, "bash", { command, description }, { name: "bash", input: defined({ ...args, command }) })
  }
  if (/^(?:read|read_file|view_file|open_file|cat|view_image)$/.test(normalized)) {
    const filePath = pickString(args, ["file_path", "path", "filePath", "target_file"])
    const offset = typeof args.offset === "number" ? args.offset : typeof args.start_line === "number" ? args.start_line : undefined
    const limit = typeof args.limit === "number" ? args.limit : undefined
    return toolCall(id, "read", { path: filePath, offset, limit }, { name: "read", input: defined({ ...args, path: filePath }) })
  }
  if (/^(?:write|write_file|create_file|save_file)$/.test(normalized)) {
    const filePath = pickString(args, ["file_path", "path", "filePath", "target_file"])
    const content = pickString(args, ["content", "text", "new_string", "newText"])
    return toolCall(id, "write", { path: filePath, content }, { name: "write", input: defined({ ...args, path: filePath }) })
  }
  if (/^(?:edit|edit_file|str_replace|replace_in_file|apply_patch|patch|multi_edit|notebook_edit)$/.test(normalized)) {
    const filePath = pickString(args, ["file_path", "path", "filePath", "target_file", "notebook_path"])
    return toolCall(id, "edit", { path: filePath }, { name: "edit", input: defined({ ...args, path: filePath }) })
  }
  if (/^(?:glob|find_files|list_files|ls|list_dir|find_by_name)$/.test(normalized)) {
    const pattern = pickString(args, ["pattern", "glob", "query"])
    const filePath = pickString(args, ["path", "directory", "dir", "root"])
    return toolCall(id, "glob", { pattern, path: filePath }, { name: "glob", input: defined({ ...args, pattern, path: filePath }) })
  }
  if (/^(?:grep|grep_search|search_files|ripgrep|rg|search_code|find_in_files)$/.test(normalized)) {
    const pattern = pickString(args, ["pattern", "query", "regex", "text"])
    const filePath = pickString(args, ["path", "directory", "glob", "include"])
    return toolCall(id, "grep", { pattern, path: filePath }, { name: "grep", input: defined({ ...args, pattern, path: filePath }) })
  }
  if (/^(?:webfetch|web_fetch|fetch_url|fetch|http_fetch|open_url|browse)$/.test(normalized)) {
    const url = pickString(args, ["url", "uri", "href"])
    return toolCall(id, "webfetch", { url }, { name: "webfetch", input: defined({ ...args, url }) })
  }
  if (/^(?:websearch|web_search|search_web|internet_search)$/.test(normalized)) {
    const query = pickString(args, ["query", "q", "search_query"])
    return toolCall(id, "websearch", { query }, { name: "websearch", input: defined({ ...args, query }) })
  }
  if (/^(?:task|agent|spawn_subagent|subagent|delegate)$/.test(normalized)) {
    const description = pickString(args, ["description", "title", "role"])
    const prompt = pickString(args, ["prompt", "objective", "task", "instructions"])
    const subagentType = pickString(args, ["subagent_type", "role", "agent"]) ?? "Muse"
    return toolCall(
      id,
      "task",
      { description, prompt, subagent_type: subagentType, model: pickString(args, ["model"]) },
      { name: "subagent", input: defined({ ...args, agent: subagentType, description }) },
    )
  }
  if (/^(?:skill|use_skill)$/.test(normalized)) {
    return toolCall(id, "skill", { id: pickString(args, ["selector", "skill", "name"]) }, native)
  }
  return toolCall(id, rawName, args, native)
}

function museToolResult(
  item: MuseItem,
  call: ToolCall,
  streamedOutput?: string,
): { readonly output: string; readonly error?: string; readonly metadata?: Record<string, unknown> } {
  const output =
    item.visibleOutput ??
    streamedOutput ??
    item.finalSummary ??
    item.result?.text ??
    item.result?.summary ??
    item.text ??
    item.fallbackText ??
    ""
  const failed = item.status !== "completed"
  const error = failed
    ? item.failureReason ||
      (item.status === "cancelled"
        ? "Cancelled"
        : item.status === "rejected"
          ? "Declined"
          : item.exitCode !== undefined
            ? `Exit code ${item.exitCode}`
            : `Tool ${item.status}`)
    : undefined

  let metadata: Record<string, unknown> | undefined
  if (call.name === "bash") {
    metadata = defined({ output, exit: item.exitCode, description: call.input.description })
  } else if ((call.name === "write" || call.name === "edit") && typeof call.input.path === "string" && call.input.path) {
    const nativeInput = call.native.input
    const oldText =
      call.name === "write"
        ? null
        : typeof nativeInput.old_string === "string"
          ? nativeInput.old_string
          : typeof nativeInput.old_str === "string"
            ? nativeInput.old_str
            : typeof nativeInput.oldText === "string"
              ? nativeInput.oldText
              : undefined
    const newText =
      typeof nativeInput.new_string === "string"
        ? nativeInput.new_string
        : typeof nativeInput.new_str === "string"
          ? nativeInput.new_str
          : typeof nativeInput.newText === "string"
            ? nativeInput.newText
            : typeof nativeInput.content === "string"
              ? nativeInput.content
              : undefined
    if (oldText !== undefined && newText !== undefined) {
      metadata = { files: [makeFilePatch({ filePath: call.input.path, oldText, newText })] }
    }
  }

  return {
    output,
    ...(error ? { error } : {}),
    ...(metadata && Object.keys(metadata).length ? { metadata } : {}),
  }
}

function foldNativeMessages(items: ReadonlyArray<MuseItem>, model?: string): NativeMessage[] {
  const out: NativeMessage[] = []
  let assistant:
    | {
        id: string
        turnId?: string
        time: number
        text: string[]
        reasoning: string[]
        tools: NonNullable<NativeMessage["tools"]>[number][]
      }
    | undefined

  const flush = () => {
    if (!assistant) return
    if (assistant.text.length || assistant.reasoning.length || assistant.tools.length) {
      out.push({
        id: assistant.turnId ?? assistant.id,
        role: "assistant",
        time: assistant.time,
        ...(assistant.text.length ? { text: assistant.text.join("\n\n") } : {}),
        ...(assistant.reasoning.length ? { reasoning: assistant.reasoning.join("\n\n") } : {}),
        ...(assistant.tools.length ? { tools: assistant.tools } : {}),
        ...(model ? { model } : {}),
      })
    }
    assistant = undefined
  }

  for (const item of items) {
    const time = parseIsoMs(item.recordedAt)
    if (item.kind === "userMessage") {
      if (item.retracted) continue
      flush()
      if (item.text) out.push({ id: item.itemId, role: "user", time, text: item.text })
      continue
    }
    const turnId = item.turnId ?? undefined
    if (assistant && turnId && assistant.turnId && assistant.turnId !== turnId) flush()
    assistant ??= { id: item.itemId, ...(turnId ? { turnId } : {}), time, text: [], reasoning: [], tools: [] }
    if (turnId) assistant.turnId ??= turnId

    if (item.kind === "agentMessage" && item.text) {
      assistant.text.push(item.text)
    } else if (item.kind === "reasoning") {
      const text = (item.summary?.length ? item.summary.join("\n\n") : undefined) ?? item.text
      if (text) assistant.reasoning.push(text)
    } else if (item.kind === "toolCall" || item.kind === "userShell" || item.kind === "webSearch") {
      if (item.kind === "toolCall" && item.tool && TOOLS_WITH_NATIVE_ROWS.has(item.tool) && item.status !== "failed") continue
      const call = museTool(item)
      assistant.tools.push({ ...call, ...museToolResult(item, call) })
    }
  }
  flush()
  return out
}

function firstLine(text: string | undefined): string | undefined {
  const line = text?.trim().split("\n")[0]?.trim()
  return line ? line.slice(0, 100) : undefined
}

function parseIsoMs(value: string | undefined): number {
  if (!value) return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}
