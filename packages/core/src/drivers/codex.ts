/// <reference path="../text-modules.d.ts" />
// Codex through `codex app-server`: one app-server process per Mi session, speaking its JSON-RPC protocol (types in
// codex-protocol/, generated from the installed codex by scripts/codex-protocol.ts). Codex runs with its own config,
// AGENTS.md, skills and MCP servers; Mi adds no instructions or tools. It asks before every command and patch
// (approval policy `untrusted`), so each reaches Mi's rules, inside a sandbox limited to the project unless the
// session has full access.
import { readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { TokenUsageInfo } from "../types"
import type { InitializeResponse } from "./codex-protocol/InitializeResponse"
import type { ReasoningEffort } from "./codex-protocol/ReasoningEffort"
import type { GetAccountResponse } from "./codex-protocol/v2/GetAccountResponse"
import type { GetAccountRateLimitsResponse } from "./codex-protocol/v2/GetAccountRateLimitsResponse"
import type { ModelListResponse } from "./codex-protocol/v2/ModelListResponse"
import type { RateLimitSnapshot } from "./codex-protocol/v2/RateLimitSnapshot"
import type { SandboxPolicy } from "./codex-protocol/v2/SandboxPolicy"
import type { SkillsListResponse } from "./codex-protocol/v2/SkillsListResponse"
import type { Thread } from "./codex-protocol/v2/Thread"
import type { ThreadForkResponse } from "./codex-protocol/v2/ThreadForkResponse"
import type { ThreadItem } from "./codex-protocol/v2/ThreadItem"
import type { ThreadListResponse } from "./codex-protocol/v2/ThreadListResponse"
import type { ThreadReadResponse } from "./codex-protocol/v2/ThreadReadResponse"
import type { ThreadResumeResponse } from "./codex-protocol/v2/ThreadResumeResponse"
import type { ThreadStartResponse } from "./codex-protocol/v2/ThreadStartResponse"
import type { ThreadTokenUsage } from "./codex-protocol/v2/ThreadTokenUsage"
import type { ThreadTurnsListResponse } from "./codex-protocol/v2/ThreadTurnsListResponse"
import type { ToolRequestUserInputParams } from "./codex-protocol/v2/ToolRequestUserInputParams"
import type { Turn } from "./codex-protocol/v2/Turn"
import type { TurnPlanStep } from "./codex-protocol/v2/TurnPlanStep"
import type { TurnStartResponse } from "./codex-protocol/v2/TurnStartResponse"
import type { UserInput } from "./codex-protocol/v2/UserInput"
import type {
  Access,
  Agent,
  CommandInfo,
  DriverEvent,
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
import { elicitationForm, elicitationResult, type Elicitation } from "../elicitation"
import { resolveMcpCwd, type McpServer } from "../mcp"
import type { ResolvedSandbox } from "../permissions"
import { CodexRpc } from "./codex-rpc"
import { codexTool, codexToolResult, editedFiles, TOOL_ITEMS, unwrapCommand } from "./codex-tools"
import { classifySkillPath } from "./skill-origin"
import {
  appendTail,
  asRecord,
  BaseDriver,
  buildProcessEnv,
  DEFAULT_PROBE_TIMEOUT_MS,
  errorMessage as message,
  runCommand,
  shellQuote,
  withTimeout as baseWithTimeout,
} from "./driver-base"
import { clampPercent, finiteNumber, hashIdentity, LimitsCache, parseResetAt } from "./usage-limits"
// The codex version the protocol types were generated from (scripts/codex-protocol.ts).
import protocolVersion from "./codex-protocol/VERSION" with { type: "text" }

/** Codex's own opt-outs, as launch overrides: no analytics. */
const LAUNCH_CONFIG = ["-c", "analytics.enabled=false"]
const CLIENT = { name: "mi", title: "Mi", version: "0.2.3" }
const INTERRUPT_TIMEOUT_MS = 10_000
const INTERRUPT_SETTLE_MS = 5_000
const BG_CLEAN_TIMEOUT_MS = 5_000
const PROBE_TIMEOUT_MS = DEFAULT_PROBE_TIMEOUT_MS
const LIMITS_TIMEOUT_MS = 10_000
const MAX_LIVE_OUTPUT = 64 * 1024
const OUTPUT_THROTTLE_MS = 100

/** How the driver starts Codex: the `codex` on PATH, unless a test says otherwise. */
export interface CodexRuntime {
  readonly executable: () => string | undefined
  /** Starts `codex app-server`; tests script it. */
  readonly connect?: (options: ConstructorParameters<typeof CodexRpc>[0]) => Pick<CodexRpc, "request" | "notify" | "running"> & { close(): Promise<void> | void }
  /** Override for post-interrupt turn completion wait; tests use a short value. */
  readonly interruptSettleMs?: number
  /** Override Codex home directory (~/.codex by default) for auth inspection (tests). */
  readonly codexHome?: () => string
  /** Override clock for cache TTL / window reset checks (tests). */
  readonly now?: () => number
}

const RUNTIME: CodexRuntime = { executable: () => Bun.which("codex") ?? undefined }

export class CodexDriver extends BaseDriver<CodexRuntime> {
  readonly id = "codex"
  readonly name = "Codex"
  readonly binary = "codex"
  private readonly limitsCache = new LimitsCache()

  constructor(runtime: CodexRuntime = RUNTIME) {
    super(runtime)
  }

  protected override async probe(): Promise<HarnessStatus> {
    const [ver, serverStatus] = await Promise.all([
      versionInfo(this.runtime),
      this.withServer(os.homedir(), async (rpc) => {
        const [account, models, limits, skills] = await Promise.all([
          rpc.request<GetAccountResponse>("account/read", {}, PROBE_TIMEOUT_MS),
          listModels(rpc),
          rpc.request<GetAccountRateLimitsResponse>("account/rateLimits/read", undefined, PROBE_TIMEOUT_MS).catch(() => undefined),
          rpc.request<SkillsListResponse>("skills/list", { cwds: [os.homedir()] }, PROBE_TIMEOUT_MS).catch(() => undefined),
        ])
        const visible = models.filter((model) => !model.hidden)
        const chatgpt = account.account?.type === "chatgpt" ? account.account : undefined
        const mappedLimits = limits ? codexLimitWindows(limits) : undefined
        const plan = codexPlanName(chatgpt?.planType ?? rateLimitPlanType(limits))
        if (mappedLimits) {
          const auth = !this.runtime.connect || this.runtime.codexHome ? await inspectCodexAuth(this.runtime) : { kind: "chatgpt" as const, identity: "codex" }
          if (auth.kind === "chatgpt" || auth.kind === "external") {
            this.limitsCache.save(auth.identity, mappedLimits, (this.runtime.now ?? Date.now)())
          }
        }
        return {
          installed: true,
          signedIn: account.account !== null,
          ...(chatgpt?.email ? { account: chatgpt.email } : {}),
          ...(plan ? { plan } : {}),
          models: visible.map(modelInfo),
          ...(visible.find((model) => model.isDefault) ? { defaultModel: visible.find((model) => model.isDefault)!.model } : {}),
          commands: skillCommands(skills),
          ...(mappedLimits ? { limits: mappedLimits } : {}),
          ...(account.account === null && account.requiresOpenaiAuth ? { problem: "Codex is not signed in. Run `codex login`." } : {}),
          checkedAt: Date.now(),
        } satisfies HarnessStatus
      }),
    ])
    return {
      ...serverStatus,
      ...(ver.version ? { version: ver.version } : {}),
      ...(ver.warning ? { warning: ver.warning } : {}),
    }
  }

  async limits(options?: { readonly force?: boolean }): Promise<ReadonlyArray<UsageWindow> | undefined> {
    if (!this.runtime.executable()) return undefined
    const clock = this.runtime.now ?? Date.now
    let identity = "codex"
    const checkLocalAuth = !this.runtime.connect || Boolean(this.runtime.codexHome)
    if (checkLocalAuth) {
      const auth = await inspectCodexAuth(this.runtime)
      // Avoid spawning app-server when there is no file login or when using an API key (no plan limits).
      if (auth.kind === "none" || auth.kind === "apikey") return []
      identity = auth.identity
    }
    return this.limitsCache.run(identity, { force: options?.force, now: clock }, async () => {
      const response = await this.withServer(os.homedir(), (rpc) =>
        rpc.request<GetAccountRateLimitsResponse>("account/rateLimits/read", undefined, LIMITS_TIMEOUT_MS),
      )
      if (!response || (!response.rateLimits && !response.rateLimitsByLimitId)) return { ok: false }
      // Reject result if the signed-in account changed while the probe was running.
      if (checkLocalAuth) {
        const after = await inspectCodexAuth(this.runtime)
        if ((after.kind !== "chatgpt" && after.kind !== "external") || after.identity !== identity) return { ok: false }
      }
      return { ok: true, windows: codexLimitWindows(response) }
    })
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new CodexSession(input, host, this.runtime)
  }

  async fork(input: { directory: string; id: string; upTo?: string }) {
    return this.withServer(input.directory, async (rpc) => {
      const forked = await rpc.request<ThreadForkResponse>(
        "thread/fork",
        {
          threadId: input.id,
          ...(input.upTo ? { lastTurnId: input.upTo } : {}),
          excludeTurns: true,
        },
        PROBE_TIMEOUT_MS,
      )
      return forked.thread.id
    })
  }

  async listNative(input: { directory?: string; limit: number }): Promise<NativeSession[]> {
    if (!this.runtime.executable()) return []
    return this.withServer(input.directory ?? os.homedir(), async (rpc) => {
      const list = await rpc.request<ThreadListResponse>(
        "thread/list",
        {
          limit: input.limit,
          ...(input.directory ? { cwd: input.directory } : {}),
          sourceKinds: ["cli", "vscode", "exec", "appServer"],
        },
        PROBE_TIMEOUT_MS,
      )
      return list.data.map((thread) => ({
        id: thread.id,
        title: thread.name ?? (thread.preview || "Codex session"),
        directory: thread.cwd,
        updated: seconds(thread.updatedAt),
        created: seconds(thread.createdAt),
      }))
    })
  }

  async readNative(input: { directory: string; id: string }): Promise<NativeMessage[]> {
    return this.withServer(input.directory, async (rpc) => {
      const read = await rpc.request<ThreadReadResponse>("thread/read", { threadId: input.id, includeTurns: true }, PROBE_TIMEOUT_MS)
      return nativeMessages(read.thread)
    })
  }

  /** A short-lived app-server for reads that need no session. */
  private async withServer<T>(directory: string, run: (rpc: Pick<CodexRpc, "request" | "notify">) => Promise<T>): Promise<T> {
    const rpc = connect(this.runtime, directory, {
      onNotification: () => {},
      onRequest: async () => {
        throw new Error("Mi answers nothing here")
      },
      onExit: () => {},
    })
    try {
      await initialize(rpc)
      return await run(rpc)
    } finally {
      await rpc.close()
    }
  }
}

// ── Session ──────────────────────────────────────────────────────────────────────────────────

class CodexSession implements DriverSession {
  nativeId: string | undefined
  private rpc: (Pick<CodexRpc, "request" | "notify" | "running"> & { close(): Promise<void> | void }) | undefined
  private ready: Promise<void> | undefined
  private running = false
  private interrupting = false
  /** The running turn, once Codex named it. */
  private turnId: string | undefined
  /** Prompts steered into the running turn that it hasn't read yet (Mi's IDs). */
  private readonly steered = new Set<string>()
  /** Tool items by ID: approvals name the item they are about. */
  private readonly items = new Map<string, ThreadItem>()
  private readonly reasoning = new Map<string, string>()
  /** Command approvals already seen in this turn: a repeat for the same item is an unsandboxed escalation retry. */
  private readonly seenCommandApprovals = new Set<string>()
  /** Harness-native subagent threads spawned by Codex, keyed by receiver thread ID. */
  private readonly subagents = new Map<string, CodexSubagent>()
  private readonly approvals = new Set<AbortController>()
  private readonly outputUpdates = new Map<string, { last: number; timer?: ReturnType<typeof setTimeout> }>()
  private interruptTimer: ReturnType<typeof setTimeout> | undefined
  private plan: { id: string; steps: TurnPlanStep[] } | undefined
  private model: string
  private resolvedModel: string | undefined
  private resumeAt: string | undefined
  private variant: string | undefined
  private agent: Agent
  private access: Access
  private sandbox: ResolvedSandbox | undefined
  private skills: Array<{ name: string; path: string }> = []
  private turnError: { type: string; message: string } | undefined
  private closed = false

  constructor(
    private readonly input: StartInput,
    private readonly host: DriverHost,
    private readonly runtime: CodexRuntime,
  ) {
    this.nativeId = input.resume
    this.resumeAt = input.resumeAt
    this.model = input.model
    this.variant = input.variant
    this.agent = input.agent
    this.access = input.access
    this.sandbox = input.sandbox
  }

  async prompt(prompt: Prompt) {
    if (this.closed) throw new Error("Session is closed")
    await this.ensure()
    if (this.closed) throw new Error("Session is closed")
    const input = this.userInput(prompt)
    if (this.running) {
      if (!this.turnId) {
        this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
        return
      }
      this.steered.add(prompt.id)
      try {
        await this.rpc!.request("turn/steer", { threadId: this.nativeId, input, expectedTurnId: this.turnId, clientUserMessageId: prompt.id })
        return
      } catch (error) {
        this.steered.delete(prompt.id)
        // The turn ended before the steer reached it: the prompt starts the next one.
        if (this.running) {
          this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
          throw error
        }
      }
    }
    if (this.closed) throw new Error("Session is closed")
    this.running = true
    this.turnError = undefined
    this.host.emit({ type: "turn.started", promptId: prompt.id })
    try {
      const started = await this.rpc!.request<TurnStartResponse>("turn/start", {
        threadId: this.nativeId,
        input,
        clientUserMessageId: prompt.id,
        ...this.turnSettings(),
      })
      if (this.running) this.turnId ??= started.turn.id
    } catch (error) {
      this.finishTurn({ outcome: "failed", error: { type: "harness", message: message(error) } })
    }
  }

  async compact(id: string) {
    if (this.closed) throw new Error("Session is closed")
    await this.ensure()
    if (this.closed) throw new Error("Session is closed")
    this.running = true
    this.host.emit({ type: "turn.started", promptId: id })
    this.host.emit({ type: "compaction", status: "started" })
    try {
      await this.rpc!.request("thread/compact/start", { threadId: this.nativeId })
    } catch (error) {
      this.host.emit({ type: "compaction", status: "failed", summary: message(error) })
      this.finishTurn({ outcome: "failed", error: { type: "harness", message: message(error) } })
    }
  }

  async interrupt() {
    const rpc = this.rpc
    if (!this.running || !rpc) return
    this.interrupting = true
    this.abortApprovals()
    const turnId = this.turnId
    if (!turnId) {
      await this.stop()
      this.finishTurn({ outcome: "interrupted" })
      return
    }
    const stillInterrupting = () => this.rpc === rpc && this.turnId === turnId && this.interrupting
    try {
      await withTimeout(rpc.request("turn/interrupt", { threadId: this.nativeId, turnId }), INTERRUPT_TIMEOUT_MS)
      if (this.rpc !== rpc || (this.running && this.turnId !== turnId)) return
      // Codex keeps commands it started running after an interrupt; stopping means stopping those too.
      await withTimeout(rpc.request("thread/backgroundTerminals/clean", { threadId: this.nativeId }), BG_CLEAN_TIMEOUT_MS).catch((error: unknown) =>
        this.host.log("codex could not stop its background commands", { error: message(error) }),
      )
      if (!stillInterrupting()) return
      clearTimeout(this.interruptTimer)
      this.interruptTimer = setTimeout(() => {
        if (!stillInterrupting()) return
        this.host.log("codex did not finish turn after interrupt, closing the app-server")
        void this.stop().finally(() => this.finishTurn({ outcome: "interrupted" }))
      }, this.runtime.interruptSettleMs ?? INTERRUPT_SETTLE_MS)
    } catch (error) {
      if (!stillInterrupting()) return
      this.host.log("codex interrupt failed, closing the app-server", { error: message(error) })
      await this.stop()
      this.finishTurn({ outcome: "interrupted" })
    }
  }

  async stopSubagent(id: string) {
    const child = this.subagents.get(id)
    if (!child?.turnId || !this.rpc) return
    await this.rpc.request("turn/interrupt", { threadId: id, turnId: child.turnId }).catch(() => {})
  }

  async configure(input: { model?: string; variant?: string; agent?: Agent; access?: Access; sandbox?: ResolvedSandbox }) {
    // Codex takes these with each turn.
    if (input.model !== undefined) this.model = input.model
    if (input.variant !== undefined) this.variant = input.variant || undefined
    if (input.agent !== undefined) this.agent = input.agent
    if (input.access !== undefined) this.access = input.access
    if (input.sandbox !== undefined) this.sandbox = input.sandbox
  }

  async close() {
    this.closed = true
    await this.stop()
  }

  private abortApprovals() {
    for (const approval of this.approvals) approval.abort()
    this.approvals.clear()
  }

  private clearOutputTimers() {
    for (const entry of this.outputUpdates.values()) if (entry.timer) clearTimeout(entry.timer)
    this.outputUpdates.clear()
  }

  private async stop() {
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    this.abortApprovals()
    this.clearOutputTimers()
    this.seenCommandApprovals.clear()
    const rpc = this.rpc
    this.rpc = undefined
    this.ready = undefined
    this.finishAllSubagents()
    await rpc?.close()
  }

  /** Starts the app-server and opens the thread: a new one, or the resumed one (rewound after an undo). */
  private ensure(): Promise<void> {
    if (this.rpc?.running && this.ready) return this.ready
    this.ready = this.open().catch(async (error) => {
      await this.stop()
      throw error
    })
    return this.ready
  }

  private async open() {
    if (!this.runtime.executable()) throw new Error("Codex is not installed: `codex` was not found on PATH")
    const rpc = connect(this.runtime, this.input.directory, {
      onNotification: (method, params) => {
        if (this.rpc === rpc) this.notification(method, asRecord(params))
      },
      onRequest: (method, params) => {
        if (this.rpc !== rpc) return Promise.reject(new Error("Codex session stopped"))
        return this.request(method, asRecord(params))
      },
      onExit: (code, stderr) => {
        if (this.rpc !== rpc) return
        clearTimeout(this.interruptTimer)
        this.interruptTimer = undefined
        this.abortApprovals()
        this.clearOutputTimers()
        this.rpc = undefined
        this.ready = undefined
        if (this.closed) return
        this.host.log("codex app-server exited", { code, stderr: stderr.slice(-1000) })
        this.finishAllSubagents()
        if (this.running) {
          const outcome = this.interrupting ? "interrupted" : "failed"
          this.finishTurn(outcome === "interrupted" ? { outcome } : { outcome, error: { type: "harness", message: "Codex exited" } })
        }
      },
      log: (text, extra) => this.host.log(text, extra),
    }, this.input.env, this.input.baseEnv)
    this.rpc = rpc
    await initialize(rpc)
    if (this.closed || this.rpc !== rpc) return
    const resolvedSandbox = this.effectiveSandbox()
    const settings = {
      cwd: this.input.directory,
      approvalPolicy: "untrusted",
      sandbox: codexSandboxMode(resolvedSandbox),
      config: {
        "features.default_mode_request_user_input": true,
        ...(this.input.webSearchDenied ? { web_search: "disabled" } : {}),
        ...codexMcp(this.input.mcpServers ?? [], this.input.baseEnv?.HOME || undefined, this.input.directory),
      },
      // Codex takes subagent instructions as the thread's developer instructions (on top of Codex's own;
      // the per-turn collaborationMode keeps null, the mode's built-in ones).
      ...(this.input.customAgent ? { developerInstructions: this.input.customAgent.prompt } : {}),
    }
    if (this.nativeId) {
      const resumed = await rpc.request<ThreadResumeResponse>("thread/resume", { threadId: this.nativeId, model: this.model === "default" ? null : this.model, ...settings, excludeTurns: true })
      if (this.closed || this.rpc !== rpc) return
      if (resumed.model) this.resolvedModel = resumed.model
      if (this.resumeAt) {
        await this.rewind(this.resumeAt)
        if (this.closed || this.rpc !== rpc) return
        this.resumeAt = undefined
      }
    } else {
      const started = await rpc.request<ThreadStartResponse>("thread/start", { model: this.model === "default" ? null : this.model, ...settings })
      if (this.closed || this.rpc !== rpc) return
      if (started.model) this.resolvedModel = started.model
      this.nativeId = started.thread.id
      this.host.emit({ type: "native", id: started.thread.id })
    }
    const skills = await rpc.request<SkillsListResponse>("skills/list", { cwds: [this.input.directory] }).catch(() => undefined)
    if (this.closed || this.rpc !== rpc) return
    this.skills = (skills?.data ?? []).flatMap((entry) => entry.skills.filter((skill) => skill.enabled).map((skill) => ({ name: skill.name, path: skill.path })))
    this.host.emit({ type: "commands", commands: skillCommands(skills, this.input.directory) })
  }

  /** Drops the turns after `turnId`, as an undo left the conversation. */
  private async rewind(turnId: string) {
    const cursors = new Set<string>()
    let cursor: string | undefined
    let found = false
    for (;;) {
      const page = await this.rpc!.request<ThreadTurnsListResponse>("thread/turns/list", {
        threadId: this.nativeId,
        sortDirection: "asc",
        itemsView: "notLoaded",
        ...(cursor ? { cursor } : {}),
      })
      for (const turn of page.data) {
        if (found) {
          await this.rpc!.request("thread/revert", { threadId: this.nativeId, beforeTurnId: turn.id })
          return
        }
        found = turn.id === turnId
      }
      if (!page.nextCursor) break
      if (cursors.has(page.nextCursor)) throw new Error("Cannot rewind Codex thread: repeated turns cursor")
      cursors.add(page.nextCursor)
      cursor = page.nextCursor
    }
    if (!found) throw new Error(`Cannot rewind Codex thread: checkpoint ${turnId} was not found`)
  }

  private effectiveSandbox(): ResolvedSandbox {
    return (
      this.sandbox ?? {
        mode: this.access === "full" ? "off" : "workspace-write",
        network: this.access === "full",
        writable: [],
      }
    )
  }

  private turnSettings() {
    const resolved = this.effectiveSandbox()
    const writableRoots = resolved.writable.map((entry) => expandHome(entry.trim()))
    const normalizedWritable = writableRoots.map((entry) => path.resolve(entry))
    const allowsSlashTmp = normalizedWritable.some((entry) => entry === "/tmp")
    const tmpdir = (this.input.env?.TMPDIR ?? (this.input.baseEnv ? this.input.baseEnv.TMPDIR : process.env.TMPDIR))?.trim()
    const normalizedTmpdir = tmpdir ? path.resolve(tmpdir) : undefined
    const allowsTmpdir = normalizedTmpdir !== undefined && normalizedWritable.some((entry) => entry === normalizedTmpdir)
    const sandboxPolicy: SandboxPolicy =
      resolved.mode === "off"
        ? { type: "dangerFullAccess" }
        : resolved.mode === "read-only"
          ? { type: "readOnly", networkAccess: resolved.network }
          : {
              type: "workspaceWrite",
              writableRoots,
              networkAccess: resolved.network,
              excludeTmpdirEnvVar: !allowsTmpdir,
              excludeSlashTmp: !allowsSlashTmp,
            }
    const model = this.model === "default" ? undefined : this.model
    const collabModel = model ?? this.resolvedModel
    return {
      approvalPolicy: "untrusted",
      sandboxPolicy,
      ...(model ? { model } : {}),
      ...(this.variant ? { effort: this.variant as ReasoningEffort } : {}),
      // An explicit summary: some providers reject Codex's default.
      summary: "auto",
      // Sent with every turn, so leaving plan mode takes effect.
      ...(collabModel
        ? { collaborationMode: { mode: this.agent === "plan" ? "plan" : "default", settings: { model: collabModel, reasoning_effort: (this.variant ?? null) as ReasoningEffort | null, developer_instructions: null } } }
        : {}),
    }
  }

  /** Text and images; a `/skill` at the start becomes Codex's skill input. */
  private userInput(prompt: Prompt): UserInput[] {
    const skill = /^\/([\w.-]+)(?:\s+([\s\S]*))?$/.exec(prompt.text.trim())
    const known = skill && this.skills.find((item) => item.name === skill[1])
    const text = known ? (skill![2] ?? "") : prompt.text
    const others = prompt.files.filter((file) => !file.mime.startsWith("image/"))
    const body = others.length ? `${text}\n\n${others.map((file) => file.path).join("\n")}` : text
    return [
      ...(known ? [{ type: "skill", name: known.name, path: known.path } as UserInput] : []),
      ...prompt.files.filter((file) => file.mime.startsWith("image/")).map((file) => ({ type: "localImage", path: file.path }) as UserInput),
      ...(body ? [{ type: "text", text: body, text_elements: [] } as UserInput] : []),
    ]
  }

  // ── Notifications ──────────────────────────────────────────────────────────────────────

  private notification(method: string, params: Record<string, unknown>) {
    if (params.threadId !== undefined && params.threadId !== this.nativeId) {
      const child = this.subagents.get(String(params.threadId))
      if (child) this.subagentNotification(child, method, params)
      return
    }
    if (this.handleItemEvent(method, params)) return
    switch (method) {
      case "turn/started": {
        const turn = params.turn as Turn
        this.turnId = turn.id
        // A turn Codex started on its own.
        if (!this.running) {
          this.running = true
          this.turnError = undefined
          this.host.emit({ type: "turn.started" })
        }
        return
      }
      case "turn/plan/updated":
        return this.updatePlan(params.turnId as string, params.plan as TurnPlanStep[])
      case "thread/tokenUsage/updated": {
        const usage = params.tokenUsage as ThreadTokenUsage
        return this.host.emit({ type: "usage", context: tokens(usage.last), ...(usage.modelContextWindow ? { contextWindow: usage.modelContextWindow } : {}) })
      }
      case "account/rateLimits/updated": {
        const windows = params.rateLimitsByLimitId
          ? codexLimitWindows(params as unknown as GetAccountRateLimitsResponse)
          : snapshotLimitWindows(params.rateLimits as RateLimitSnapshot)
        return windows.length ? this.host.emit({ type: "limits", windows }) : undefined
      }
      case "thread/compacted":
        return this.host.emit({ type: "compaction", status: "completed" })
      case "thread/name/updated":
        return params.threadName ? this.host.emit({ type: "title", title: String(params.threadName) }) : undefined
      case "error": {
        const error = params.error as { message: string; codexErrorInfo?: unknown }
        if (params.willRetry) return this.host.emit({ type: "notice", level: "warning", text: `Retrying: ${error.message}` })
        this.turnError = { type: errorType(error.codexErrorInfo), message: error.message }
        return
      }
      case "turn/completed":
        return this.turnCompleted(params.turn as Turn)
      case "thread/closed":
        if (this.running) this.finishTurn({ outcome: "failed", error: { type: "harness", message: "Codex closed the thread" } })
        return
    }
  }

  /** Shared item lifecycle & streaming delta handler for both the root thread and subagent threads. */
  private handleItemEvent(method: string, params: Record<string, unknown>, child?: CodexSubagent): boolean {
    const emit = child
      ? (event: DriverEvent) => this.host.emit({ type: "subagent.event", id: child.threadId, event })
      : (event: DriverEvent) => this.host.emit(event)
    const items = child ? child.items : this.items
    const reasoning = child ? child.reasoning : this.reasoning
    const outputKey = (id: string) => (child ? `${child.threadId}:${id}` : id)

    switch (method) {
      case "item/started": {
        const item = params.item as ThreadItem
        if (!child) {
          if (item.type === "userMessage") {
            const id = item.clientId ?? undefined
            if (id && this.steered.delete(id)) this.host.emit({ type: "prompt.delivered", promptId: id })
            return true
          }
          if (item.type === "contextCompaction") {
            this.host.emit({ type: "compaction", status: "started", auto: true })
            return true
          }
          if (item.type === "subAgentActivity") {
            this.handleSubAgentActivity(item)
            return true
          }
        }
        if (!TOOL_ITEMS.has(item.type)) return true
        items.set(item.id, item)
        const call = codexTool(item)
        if (!call) return true
        emit({ type: "tool.started", call })
        // A patch's diff shows while it waits for approval.
        if (item.type === "fileChange") emit({ type: "tool.updated", id: item.id, metadata: { files: editedFiles(item) } })
        if (!child && item.type === "collabAgentToolCall") this.handleCollabCall(item)
        return true
      }
      case "item/completed": {
        const item = params.item as ThreadItem
        switch (item.type) {
          case "agentMessage":
            if (!child && item.questions?.length) {
              void this.askAsync(item.questions).catch((error) => this.host.log("Codex question failed", { error }))
            }
            if (item.text) emit({ type: "text.done", id: item.id, text: item.text })
            return true
          case "plan":
            if (item.text) emit({ type: "text.done", id: item.id, text: item.text })
            return true
          case "reasoning": {
            const kind = reasoning.get(item.id)
            const text = kind === "content" ? item.content.join("\n") : item.summary.join("\n\n") || item.content.join("\n")
            reasoning.delete(item.id)
            if (text) emit({ type: "reasoning.done", id: item.id, text })
            return true
          }
          case "contextCompaction":
            if (!child) this.host.emit({ type: "compaction", status: "completed" })
            return true
          case "subAgentActivity":
            if (!child) this.handleSubAgentActivity(item)
            return true
        }
        // A tool that ends after its turn (an interrupted command) ended with it already.
        if (!TOOL_ITEMS.has(item.type) || (!child && !this.running)) return true
        if (!items.has(item.id)) {
          const call = codexTool(item)
          if (call) emit({ type: "tool.started", call })
        }
        this.cancelOutputUpdate(outputKey(item.id))
        items.delete(item.id)
        emit({ type: "tool.done", id: item.id, ...codexToolResult(item) })
        if (!child && item.type === "collabAgentToolCall") this.handleCollabCall(item)
        return true
      }
      case "item/agentMessage/delta":
      case "item/plan/delta": {
        const delta = typeof params.delta === "string" ? params.delta : ""
        if (delta) emit({ type: "text.delta", id: String(params.itemId), delta })
        return true
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const delta = typeof params.delta === "string" ? params.delta : ""
        if (!delta) return true
        const id = String(params.itemId)
        // Summaries when Codex sends them, else the raw reasoning; not both.
        const kind = method.endsWith("summaryTextDelta") ? "summary" : "content"
        if ((reasoning.get(id) ?? kind) !== kind) return true
        reasoning.set(id, kind)
        emit({ type: "reasoning.delta", id, delta })
        return true
      }
      case "item/commandExecution/outputDelta": {
        const delta = typeof params.delta === "string" ? params.delta : ""
        if (!delta) return true
        const item = items.get(String(params.itemId))
        if (item?.type !== "commandExecution") return true
        item.aggregatedOutput = appendTail(item.aggregatedOutput ?? "", delta, MAX_LIVE_OUTPUT)
        this.emitOutputUpdate(outputKey(item.id), item, emit)
        return true
      }
      default:
        return false
    }
  }

  private handleCollabCall(item: Extract<ThreadItem, { type: "collabAgentToolCall" }>) {
    const prompt = item.prompt?.trim() || undefined
    const title = prompt ? prompt.split("\n")[0]!.slice(0, 100) : undefined
    const ids = new Set([...item.receiverThreadIds, ...Object.keys(item.agentsStates ?? {})])
    const linkTool = ids.size === 1 ? item.id : undefined
    for (const threadId of ids) {
      const state = item.agentsStates?.[threadId]
      const status = state?.status
      const active = status === "pendingInit" || status === "running" || (!status && (item.tool === "spawnAgent" || item.tool === "sendInput" || item.tool === "resumeAgent" || item.tool === "followupTask"))
      const child = this.ensureSubagent(threadId, {
        ...(linkTool ? { toolCallId: linkTool } : {}),
        ...(title ? { title } : {}),
        ...(prompt ? { prompt } : {}),
        ...(item.model ? { model: item.model } : {}),
        active,
      })
      if (status === "completed") {
        this.finishSubagent(child, { outcome: "succeeded", ...(state?.message ? { summary: state.message } : {}) })
      } else if (status === "errored") {
        this.finishSubagent(child, { outcome: "failed", error: state?.message ?? "Subagent failed" })
      } else if (status === "interrupted" || status === "shutdown" || item.tool === "closeAgent" || item.tool === "interruptAgent") {
        this.finishSubagent(child, { outcome: "interrupted", ...(state?.message ? { summary: state.message } : {}) })
      }
    }
  }

  private handleSubAgentActivity(item: Extract<ThreadItem, { type: "subAgentActivity" }>) {
    const agent = agentNameFromPath(item.agentPath)
    const active = item.kind === "started" || item.kind === "interacted"
    const child = this.ensureSubagent(item.agentThreadId, {
      ...(agent ? { agent, title: agent } : {}),
      ...(item.model ? { model: item.model } : {}),
      active,
    })
    if (item.kind === "completed") this.finishSubagent(child, { outcome: "succeeded" })
    else if (item.kind === "interrupted") this.finishSubagent(child, { outcome: "interrupted" })
  }

  private ensureSubagent(
    threadId: string,
    info: { toolCallId?: string; title?: string; agent?: string; prompt?: string; model?: string; active: boolean },
  ): CodexSubagent {
    const existing = this.subagents.get(threadId)
    if (existing) {
      if (info.active && !existing.running) existing.running = true
      this.host.emit({
        type: "subagent.updated",
        id: threadId,
        ...(info.toolCallId ? { toolCallId: info.toolCallId } : {}),
        ...(info.title ? { title: info.title } : {}),
        ...(info.agent ? { agent: info.agent } : {}),
        ...(info.model ? { model: info.model } : {}),
        ...(info.active ? { status: "running" } : {}),
      })
      return existing
    }
    // New subagent emits `subagent.started`, so mark it running even if the same event also finishes it.
    const child: CodexSubagent = { threadId, running: true, items: new Map(), reasoning: new Map() }
    this.subagents.set(threadId, child)
    this.host.emit({
      type: "subagent.started",
      id: threadId,
      ...(info.toolCallId ? { toolCallId: info.toolCallId } : {}),
      ...(info.title ? { title: info.title } : {}),
      agent: info.agent ?? "Codex",
      ...(info.prompt ? { prompt: info.prompt } : {}),
      ...(info.model ? { model: info.model } : {}),
    })
    return child
  }

  private finishSubagent(child: CodexSubagent, input: { outcome: "succeeded" | "failed" | "interrupted"; summary?: string; error?: string }) {
    if (!child.running) return
    child.running = false
    child.turnId = undefined
    for (const id of child.items.keys()) this.cancelOutputUpdate(`${child.threadId}:${id}`)
    child.items.clear()
    child.reasoning.clear()
    this.host.emit({ type: "subagent.done", id: child.threadId, ...input })
  }

  private finishAllSubagents() {
    for (const child of this.subagents.values()) {
      if (child.running) this.finishSubagent(child, { outcome: "interrupted" })
    }
    this.subagents.clear()
  }

  private subagentNotification(child: CodexSubagent, method: string, params: Record<string, unknown>) {
    if (this.handleItemEvent(method, params, child)) return
    switch (method) {
      case "turn/started": {
        const turn = params.turn as Turn
        child.turnId = turn.id
        if (!child.running) {
          child.running = true
          this.host.emit({ type: "subagent.updated", id: child.threadId, status: "running" })
        }
        return
      }
      case "turn/completed": {
        const turn = params.turn as Turn
        const outcome = turn.status === "interrupted" ? "interrupted" : turn.status === "failed" ? "failed" : "succeeded"
        this.finishSubagent(child, {
          outcome,
          ...(outcome === "failed" && turn.error?.message ? { error: turn.error.message } : {}),
        })
        return
      }
    }
  }

  /** Codex's plan as the todo list. */
  private updatePlan(turnId: string, steps: TurnPlanStep[]) {
    const id = `plan-${turnId}`
    const todos = steps.map((step) => ({ content: step.step, status: step.status === "inProgress" ? "in_progress" : step.status }))
    if (this.plan?.id !== id) {
      this.plan = { id, steps }
      this.host.emit({ type: "tool.started", call: { id, name: "todowrite", input: { todos }, native: { name: "todowrite", input: { todos } } } })
    } else this.host.emit({ type: "tool.updated", id, input: { todos } })
    this.plan.steps = steps
  }

  private turnCompleted(turn: Turn) {
    if (turn.id !== this.turnId && this.turnId !== undefined) return
    const error = turn.error ? { type: errorType(turn.error.codexErrorInfo), message: turn.error.message } : this.turnError
    const outcome = this.interrupting || turn.status === "interrupted" ? "interrupted" : turn.status === "failed" ? "failed" : "succeeded"
    this.finishTurn({ outcome, ...(outcome === "failed" && error ? { error } : {}), checkpoint: turn.id })
  }

  private emitOutputUpdate(key: string, item: Extract<ThreadItem, { type: "commandExecution" }>, emit: (event: DriverEvent) => void) {
    const now = Date.now()
    const state = this.outputUpdates.get(key)
    if (!state || now - state.last >= OUTPUT_THROTTLE_MS) {
      if (state?.timer) clearTimeout(state.timer)
      this.outputUpdates.set(key, { last: now })
      emit({ type: "tool.updated", id: item.id, metadata: { output: item.aggregatedOutput ?? "" } })
      return
    }
    if (state.timer) return
    state.timer = setTimeout(() => {
      const current = this.outputUpdates.get(key)
      if (!current) return
      current.timer = undefined
      current.last = Date.now()
      emit({ type: "tool.updated", id: item.id, metadata: { output: item.aggregatedOutput ?? "" } })
    }, OUTPUT_THROTTLE_MS - (now - state.last))
  }

  private cancelOutputUpdate(key: string) {
    const state = this.outputUpdates.get(key)
    if (!state) return
    if (state.timer) clearTimeout(state.timer)
    this.outputUpdates.delete(key)
  }

  private finishTurn(input: { outcome: "succeeded" | "failed" | "interrupted"; error?: { type: string; message: string }; checkpoint?: string }) {
    if (!this.running) return
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    this.clearOutputTimers()
    for (const item of this.items.values()) this.host.emit({ type: "tool.done", id: item.id, output: "", error: "Interrupted" })
    this.items.clear()
    this.reasoning.clear()
    this.seenCommandApprovals.clear()
    if (this.plan) {
      const todos = this.plan.steps.map((step) => ({ content: step.step, status: step.status === "inProgress" ? "in_progress" : step.status }))
      this.host.emit({ type: "tool.done", id: this.plan.id, output: `${todos.length} todos`, input: { todos } })
      this.plan = undefined
    }
    // Steered prompts the turn never read go back to Mi.
    for (const id of this.steered) this.host.emit({ type: "prompt.dropped", promptId: id })
    this.steered.clear()
    this.running = false
    this.interrupting = false
    this.turnId = undefined
    this.host.emit({ type: "turn.completed", ...input })
  }

  // ── Requests from Codex ────────────────────────────────────────────────────────────────

  private async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const item = this.findItem(params.threadId, params.itemId)
        const itemCmd = item?.type === "commandExecution" ? item.command : ""
        const rawCommand = typeof params.command === "string" && params.command.trim() ? params.command : itemCmd
        const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd : item?.type === "commandExecution" ? item.cwd : undefined
        const nativeCommand = withCwd(rawCommand, cwd, this.input.directory)
        const extraCwd = cwd && !sameDir(cwd, this.input.directory) ? { cwd } : {}
        const key = `cmd:${String(params.threadId ?? this.nativeId ?? "")}:${String(params.itemId ?? "")}`
        const escalated = this.isSandboxEscalation("item/commandExecution/requestApproval", params, key)
        if (escalated && this.access === "full") {
          const sandboxMode = this.effectiveSandbox().mode
          this.host.log("permission", {
            action: "shell",
            resources: [unwrapCommand(rawCommand)],
            effect: "deny",
            rule: `sandbox "${sandboxMode}"`,
            ...(typeof params.reason === "string" && params.reason.trim() ? { reason: params.reason.trim() } : {}),
            message: `Blocked unsandboxed escalation outside Codex ${sandboxMode} sandbox`,
          })
          return { decision: "decline" }
        }
        const unsandboxed = escalated ? this.escalationWarning(this.effectiveSandbox().mode, params) : undefined
        const call: ToolCall = {
          id: String(params.itemId),
          name: "bash",
          input: { command: unwrapCommand(rawCommand), ...extraCwd },
          native: { name: "bash", input: { command: nativeCommand, ...extraCwd, ...(unsandboxed ? { unsandboxed } : {}) } },
        }
        const answer = await this.approveOrInterrupt(call)
        return { decision: answer.allow ? "accept" : "decline" }
      }
      case "item/fileChange/requestApproval": {
        const item = this.findItem(params.threadId, params.itemId)
        const call = (item && codexTool(item)) ?? { id: String(params.itemId), name: "edit", input: {}, native: { name: "edit", input: {} } }
        const answer = await this.approveOrInterrupt(call)
        return { decision: answer.allow ? "accept" : "decline" }
      }
      case "execCommandApproval": {
        const rawCommand = Array.isArray(params.command) ? argvToShell(params.command) : typeof params.command === "string" ? params.command : ""
        const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd : undefined
        const nativeCommand = withCwd(rawCommand, cwd, this.input.directory)
        const extraCwd = cwd && !sameDir(cwd, this.input.directory) ? { cwd } : {}
        const key = `exec:${String(params.conversationId ?? params.threadId ?? this.nativeId ?? "")}:${String(params.callId ?? "")}`
        const escalated = this.isSandboxEscalation("execCommandApproval", params, key)
        if (escalated && this.access === "full") {
          const sandboxMode = this.effectiveSandbox().mode
          const rejection = `Blocked unsandboxed escalation outside Codex ${sandboxMode} sandbox`
          this.host.log("permission", {
            action: "shell",
            resources: [unwrapCommand(rawCommand)],
            effect: "deny",
            rule: `sandbox "${sandboxMode}"`,
            ...(typeof params.reason === "string" && params.reason.trim() ? { reason: params.reason.trim() } : {}),
            message: rejection,
          })
          return { decision: { denied: { rejection } } }
        }
        const unsandboxed = escalated ? this.escalationWarning(this.effectiveSandbox().mode, params) : undefined
        const call: ToolCall = {
          id: String(params.callId ?? params.approvalId ?? crypto.randomUUID()),
          name: "bash",
          input: { command: unwrapCommand(rawCommand), ...extraCwd },
          native: { name: "bash", input: { command: nativeCommand, ...extraCwd, ...(unsandboxed ? { unsandboxed } : {}) } },
        }
        const answer = await this.approveOrInterrupt(call)
        return { decision: answer.allow ? "approved" : { denied: { rejection: answer.message || "Declined in Mi" } } }
      }
      case "applyPatchApproval": {
        const paths = Object.keys((params.fileChanges as Record<string, unknown>) ?? {})
        const call: ToolCall = { id: String(params.callId ?? crypto.randomUUID()), name: "edit", input: { path: paths[0] ?? "" }, native: { name: "edit", input: { path: paths[0] ?? "", paths: paths.slice(1) } } }
        const answer = await this.approveOrInterrupt(call)
        return { decision: answer.allow ? "approved" : { denied: { rejection: answer.message || "Declined in Mi" } } }
      }
      case "item/tool/requestUserInput":
        return this.ask(params as unknown as ToolRequestUserInputParams)
      case "item/permissions/requestApproval": {
        const call: ToolCall = { id: String(params.itemId), name: "permission", input: { reason: params.reason }, native: { name: "permission", input: params } }
        const answer = await this.approveOrInterrupt(call)
        return answer.allow ? { permissions: (params as { permissions?: unknown }).permissions ?? {}, scope: "turn" } : { permissions: {}, scope: "turn" }
      }
      case "mcpServer/elicitation/request": {
        const request = params as {
          threadId?: string
          serverName?: string
          message?: string
          mode?: string
          requestedSchema?: unknown
          url?: string
          _meta?: unknown
        }
        const approval = mcpToolApproval(request)
        if (approval) {
          const item = this.findMcpToolItem(request.threadId, approval.server, approval.tool, approval.input)
          const input = Object.keys(approval.input).length ? approval.input : item ? asRecord(item.arguments) : {}
          const call: ToolCall = {
            id: item?.id ?? crypto.randomUUID(),
            name: `${approval.server}_${approval.tool}`,
            input,
            native: { name: `mcp__${approval.server}__${approval.tool}`, input },
          }
          const answer = await this.approveOrInterrupt(call)
          return answer.allow ? { action: "accept", content: {}, _meta: null } : { action: "decline", content: null, _meta: null }
        }
        const result = await this.elicit({
          server: String(request.serverName ?? ""),
          message: String(request.message ?? ""),
          ...(request.mode === "url" ? { url: request.url ?? "" } : { schema: request.requestedSchema }),
        })
        return { action: result.action, content: result.content ?? null, _meta: null }
      }
      default:
        throw new Error(`Mi doesn't handle ${method}`)
    }
  }

  /** Detects when Codex requests an unsandboxed escalation retry while an OS sandbox is active. */
  private isSandboxEscalation(
    method: "item/commandExecution/requestApproval" | "execCommandApproval",
    params: Record<string, unknown>,
    key: string,
  ): boolean {
    if (this.effectiveSandbox().mode === "off") return false
    if (method === "item/commandExecution/requestApproval" && params.kind === "writeStdin") return false
    const repeated = this.seenCommandApprovals.has(key)
    this.seenCommandApprovals.add(key)
    if (repeated) return true
    if (typeof params.approvalId === "string" && params.approvalId.trim() !== "") return true
    if (typeof params.reason === "string" && params.reason.trim() !== "") return true
    if (params.additionalPermissions != null) return true
    if (params.networkApprovalContext != null) return true
    if (Array.isArray(params.proposedNetworkPolicyAmendments) && params.proposedNetworkPolicyAmendments.length > 0) return true
    return false
  }

  private escalationWarning(sandboxMode: ResolvedSandbox["mode"], params: Record<string, unknown>): string {
    const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim() : undefined
    return reason
      ? `Unsandboxed escalation outside Codex ${sandboxMode} sandbox: ${reason}`
      : `Unsandboxed escalation outside Codex ${sandboxMode} sandbox`
  }

  private async approveOrInterrupt(call: ToolCall): Promise<PermissionAnswer> {
    const controller = new AbortController()
    this.approvals.add(controller)
    let answer: PermissionAnswer
    try {
      answer = await this.host.permission(call, controller.signal)
    } finally {
      this.approvals.delete(controller)
    }
    if (!answer.allow && answer.interrupt) void this.interrupt()
    return answer
  }

  private itemsFor(threadId: unknown): Map<string, ThreadItem> | undefined {
    return threadId !== undefined && threadId !== this.nativeId ? this.subagents.get(String(threadId))?.items : this.items
  }

  private findItem(threadId: unknown, itemId: unknown): ThreadItem | undefined {
    return this.itemsFor(threadId)?.get(String(itemId))
  }

  private findMcpToolItem(
    threadId: unknown,
    server: string,
    tool: string,
    input: Record<string, unknown>,
  ): Extract<ThreadItem, { type: "mcpToolCall" }> | undefined {
    const items = this.itemsFor(threadId)
    if (!items) return undefined
    const matches = [...items.values()].filter(
      (item): item is Extract<ThreadItem, { type: "mcpToolCall" }> => item.type === "mcpToolCall" && item.server === server && item.tool === tool,
    )
    if (matches.length <= 1) return matches[0]
    const target = JSON.stringify(input)
    return matches.find((item) => JSON.stringify(asRecord(item.arguments)) === target) ?? matches[0]
  }

  /** An MCP server's question, as a form. */
  private async elicit(request: Elicitation) {
    const form = elicitationForm(request)
    // Codex tool confirmations can have an empty object schema. Never infer
    // consent from a missing field or accept a schema we cannot render.
    const confirm = !form.fields.length && isEmptyObjectSchema(request.schema)
    if (!form.fields.length && !confirm) return { action: "decline" as const }
    const controller = new AbortController()
    this.approvals.add(controller)
    try {
      if (confirm) {
        const answer = await this.host.question({
          title: form.title,
          fields: [{ type: "boolean", key: "allow", title: "Allow", description: request.message, required: true }],
        }, controller.signal)
        return answer?.allow === true ? { action: "accept" as const, content: {} } : { action: "decline" as const }
      }
      return elicitationResult(request, await this.host.question(form, controller.signal))
    } finally {
      this.approvals.delete(controller)
    }
  }

  // Async messages have no pending RPC to answer. Use the same form as blocking
  // questions, then steer the active turn or start a new one through Mi.
  private async askAsync(questions: NonNullable<Extract<ThreadItem, { type: "agentMessage" }>["questions"]>) {
    const fields = questions.map(({ title, options }, index) => ({
      id: `q${index + 1}`,
      header: questions.length === 1 ? "Question" : `Question ${index + 1}`,
      question: title,
      isOther: true,
      isSecret: false,
      options: options?.map((label) => ({ label, description: "" })) ?? null,
    }))
    const { answers } = await this.ask({ questions: fields }, true)
    const lines = fields.flatMap(({ id, question }) => {
      const values = answers[id]?.answers
      return values?.length ? [`${question}\n${values.join(", ")}`] : []
    })
    if (lines.length && !this.closed) this.host.emit({ type: "question.answered", text: lines.join("\n\n") })
  }

  private async ask(params: Pick<ToolRequestUserInputParams, "questions">, asyncChoices = false) {
    const fields = params.questions.map((question) => ({
      type: "string",
      key: question.id,
      title: question.header,
      description: question.question,
      ...(question.options?.length ? { options: question.options.map((option, index) => ({
        value: option.label,
        // Async questions encode the recommendation by position, blocking ones in the label.
        label: asyncChoices && index === 0 && !question.options?.some(({ label }) => /\(recommended\)$/i.test(label))
          ? `${option.label} (Recommended)`
          : option.label,
        description: option.description,
      })) } : {}),
      custom: question.isOther || !question.options?.length,
      required: true,
    }))
    const controller = new AbortController()
    this.approvals.add(controller)
    try {
      const answers = await this.host.question({ title: params.questions[0]?.header ?? "Question", fields: fields as never }, controller.signal)
      return {
        answers: Object.fromEntries(
          params.questions.map((question) => [question.id, { answers: answers ? [answers[question.id]].flat().filter((value) => value !== undefined).map(String) : [] }]),
        ),
      }
    } finally {
      this.approvals.delete(controller)
    }
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────

function connect(
  runtime: CodexRuntime,
  directory: string,
  handlers: Pick<ConstructorParameters<typeof CodexRpc>[0], "onNotification" | "onRequest" | "onExit" | "log">,
  extraEnv?: Readonly<Record<string, string>>,
  baseEnv?: Readonly<Record<string, string>>,
) {
  const options = {
    command: [runtime.executable() ?? "codex", "app-server", ...LAUNCH_CONFIG],
    cwd: directory,
    env: { ...buildProcessEnv(directory, baseEnv), DO_NOT_TRACK: "1", ...(extraEnv ?? {}) },
    ...handlers,
  }
  return runtime.connect ? runtime.connect(options) : new CodexRpc(options)
}

/** Mi's MCP servers as thread config overrides, one key per server so Codex keeps its own `mcp_servers`. */
const codexMcp = (servers: ReadonlyArray<McpServer>, home?: string, directory?: string) =>
  Object.fromEntries(
    servers.map((server) => {
      if (server.type === "local") {
        return [
          `mcp_servers.${server.name}`,
          {
            command: server.command,
            args: server.args,
            env: server.env,
            ...(server.cwd ? { cwd: resolveMcpCwd(server.cwd, home, directory) } : {}),
            ...(server.timeout ? { tool_timeout_sec: Math.ceil(server.timeout / 1000) } : {}),
          },
        ]
      }
      const timeoutSec = server.timeout !== undefined ? Math.ceil(server.timeout / 1000) : server.toolTimeout
      return [
        `mcp_servers.${server.name}`,
        {
          url: server.url,
          http_headers: server.headers,
          ...(timeoutSec ? { tool_timeout_sec: timeoutSec } : {}),
          ...(server.builtInMi ? { tools: { session_read: { approval_mode: "writes" } } } : {}),
        },
      ]
    }),
  )

async function initialize(rpc: Pick<CodexRpc, "request" | "notify">) {
  await rpc.request<InitializeResponse>("initialize", { clientInfo: CLIENT, capabilities: { experimentalApi: true, requestAttestation: false } }, PROBE_TIMEOUT_MS)
  rpc.notify("initialized")
}

async function listModels(rpc: Pick<CodexRpc, "request">) {
  const all: ModelListResponse["data"] = []
  let cursor: string | undefined
  for (;;) {
    const page = await rpc.request<ModelListResponse>("model/list", cursor ? { cursor } : {}, PROBE_TIMEOUT_MS)
    all.push(...page.data)
    if (!page.nextCursor || page.nextCursor === cursor) break
    cursor = page.nextCursor
  }
  return all
}

function modelInfo(model: ModelListResponse["data"][number]): ModelInfo {
  return {
    id: model.model,
    name: model.displayName,
    ...(model.supportedReasoningEfforts.length ? { variants: model.supportedReasoningEfforts.map((option) => option.reasoningEffort) } : {}),
    defaultVariant: model.defaultReasoningEffort,
  }
}

function skillCommands(skills: SkillsListResponse | undefined, directory?: string): CommandInfo[] {
  const seen = new Set<string>()
  return (skills?.data ?? []).flatMap((entry) =>
    entry.skills
      .filter((skill) => skill.enabled && !seen.has(skill.name) && seen.add(skill.name))
      .map((skill) => {
        const skillOrigin =
          classifySkillPath(skill.path, { directory: directory ?? entry.cwd }) ??
          (skill.scope === "repo" ? "project" : skill.scope === "system" || skill.scope === "admin" ? "harness" : undefined)
        return {
          name: skill.name,
          description: skill.shortDescription ?? skill.description,
          skill: true,
          ...(skillOrigin ? { skillOrigin } : {}),
        }
      }),
  )
}

function tokens(usage: ThreadTokenUsage["last"]): TokenUsageInfo {
  return {
    input: Math.max(0, usage.inputTokens - usage.cachedInputTokens),
    output: usage.outputTokens,
    reasoning: usage.reasoningOutputTokens,
    cache: { read: usage.cachedInputTokens, write: usage.cacheWriteInputTokens },
  }
}

const CODEX_PLAN_NAMES: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro 200",
  prolite: "Pro 100",
  promax: "Pro 500",
  team: "Business",
  self_serve_business_usage_based: "Business",
  self_serve_business_prolite: "Business Premium",
  business: "Enterprise",
  enterprise_cbp_automation: "Enterprise (Automation)",
  enterprise_cbp_usage_based: "Enterprise",
  ent26: "Enterprise",
  enterprise: "Enterprise",
  edu: "Edu",
  edu_plus: "Edu Plus",
  edu_pro: "Edu Pro",
}

function codexPlanName(plan: unknown): string | undefined {
  const raw = typeof plan === "string" ? plan.trim() : ""
  if (!raw) return undefined
  return CODEX_PLAN_NAMES[raw] ?? raw.replaceAll("_", " ")
}

type CodexAuthState =
  | { readonly kind: "none" }
  | { readonly kind: "apikey" }
  | { readonly kind: "chatgpt"; readonly identity: string }
  | { readonly kind: "external"; readonly identity: string }

function codexHomeDir(runtime: CodexRuntime): string {
  if (runtime.codexHome) return path.resolve(runtime.codexHome())
  const configured = process.env.CODEX_HOME?.trim()
  if (!configured) return path.join(os.homedir(), ".codex")
  if (configured === "~") return os.homedir()
  if (configured.startsWith("~/") || configured.startsWith("~\\")) return path.join(os.homedir(), configured.slice(2))
  return path.resolve(configured)
}

function decodeJwtPayload(token: unknown): Record<string, unknown> {
  if (typeof token !== "string") return {}
  const parts = token.split(".")
  if (parts.length < 2 || !parts[1]) return {}
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function inspectCodexAuth(runtime: CodexRuntime): Promise<CodexAuthState> {
  const home = codexHomeDir(runtime)
  const envToken = runtime.codexHome ? "" : (process.env.CODEX_ACCESS_TOKEN?.trim() ?? "")
  if (envToken) return { kind: "chatgpt", identity: `token:${hashIdentity(envToken)}` }

  let store = "file"
  try {
    const toml = await readFile(path.join(home, "config.toml"), "utf8")
    const config = Bun.TOML.parse(toml) as Record<string, unknown>
    if (typeof config.cli_auth_credentials_store === "string" && config.cli_auth_credentials_store) {
      store = config.cli_auth_credentials_store
    }
  } catch (error) {
    // Missing config.toml defaults to file store; an unreadable config may name another store, so let Codex answer.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { kind: "external", identity: `external:${home}` }
    }
  }

  if (store !== "file") return { kind: "external", identity: `external:${home}` }

  let auth: Record<string, unknown>
  try {
    const parsed = JSON.parse(await readFile(path.join(home, "auth.json"), "utf8"))
    auth = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "none" }
    return { kind: "external", identity: `external:${home}` }
  }

  if (auth.auth_mode !== undefined && auth.auth_mode !== null) {
    if (auth.auth_mode === "apikey") return { kind: "apikey" }
  } else if (auth.OPENAI_API_KEY) {
    return { kind: "apikey" }
  }

  const tokens = asRecord(auth.tokens)
  const claims = asRecord(decodeJwtPayload(tokens.id_token)["https://api.openai.com/auth"])
  const workspace = typeof tokens.account_id === "string" ? tokens.account_id.trim() : ""
  const user = String(claims.chatgpt_user_id || claims.user_id || "").trim()
  const identity = workspace && user ? hashIdentity(home, workspace, user) : `home:${hashIdentity(home)}`
  return { kind: "chatgpt", identity }
}

function generalWindowLabel(mins: number | null | undefined): string {
  if (mins === 300) return "5-hour limit"
  if (mins === 10080) return "Weekly limit"
  if (mins && mins > 0 && mins % 60 === 0) return `${mins / 60}h window`
  if (mins && mins > 0) return `${mins}m window`
  return "Limit"
}

function scopedSpan(mins: number | null | undefined): string {
  if (!mins || mins <= 0) return ""
  if (mins >= 28 * 24 * 60) return "Monthly"
  if (mins >= 24 * 60) return "Weekly"
  return "Session"
}

function mapRateWindow(
  id: string,
  value: RateLimitSnapshot["primary"],
  labelOf: (mins: number | null | undefined) => string,
): UsageWindow | undefined {
  if (!value || typeof value !== "object") return undefined
  const used = finiteNumber(value.usedPercent)
  if (used === undefined) return undefined
  const resetsAt = parseResetAt(value.resetsAt)
  return {
    id,
    label: labelOf(value.windowDurationMins),
    usedPercent: clampPercent(used),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  }
}

function mapSpendLimit(snapshot: RateLimitSnapshot["individualLimit"]): UsageWindow | undefined {
  if (!snapshot || typeof snapshot !== "object") return undefined
  if (typeof snapshot.limit === "string" && snapshot.limit.trim().toLowerCase() === "unlimited") return undefined
  const cap = finiteNumber(snapshot.limit)
  const used = finiteNumber(snapshot.used)
  let usedPercent: number | undefined
  if (cap !== undefined && cap > 0 && used !== undefined) {
    usedPercent = clampPercent((used / cap) * 100)
  } else {
    const remaining = finiteNumber(snapshot.remainingPercent)
    if (remaining === undefined) return undefined
    usedPercent = clampPercent(100 - remaining)
  }
  const resetsAt = parseResetAt(snapshot.resetsAt)
  return {
    id: "spend_limit",
    label: "Spend limit",
    usedPercent,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  }
}

function rateLimitBuckets(response: GetAccountRateLimitsResponse | null | undefined): Array<[string, RateLimitSnapshot]> {
  if (!response) return []
  const byId = response.rateLimitsByLimitId
  if (byId && typeof byId === "object" && !Array.isArray(byId)) {
    const entries = Object.entries(byId).filter((entry): entry is [string, RateLimitSnapshot] => Boolean(entry[1] && typeof entry[1] === "object"))
    if (entries.length > 0) {
      return entries.toSorted(([a], [b]) => Number(a !== "codex") - Number(b !== "codex"))
    }
  }
  return response.rateLimits && typeof response.rateLimits === "object" ? [["codex", response.rateLimits]] : []
}

function rateLimitPlanType(response: GetAccountRateLimitsResponse | null | undefined): string | undefined {
  for (const [, bucket] of rateLimitBuckets(response)) {
    if (bucket.planType) return String(bucket.planType)
  }
  return response?.rateLimits?.planType ? String(response.rateLimits.planType) : undefined
}

/**
 * Parses Codex's `account/rateLimits/read` response: prefers the multi-bucket `rateLimitsByLimitId` view
 * (general bucket ahead of model-scoped buckets), falls back to legacy `rateLimits`, and appends any `individualLimit` spend cap.
 */
export function codexLimitWindows(response: GetAccountRateLimitsResponse | null | undefined): UsageWindow[] {
  const buckets = rateLimitBuckets(response)
  if (buckets.length === 0) return []
  const windows: UsageWindow[] = []
  for (const [limitId, bucket] of buckets) {
    const general = limitId === "codex" || (buckets.length === 1 && !bucket.limitName)
    const name = String(bucket.limitName || limitId).trim()
    for (const [slot, value] of [
      ["primary", bucket.primary],
      ["secondary", bucket.secondary],
    ] as const) {
      const id = general ? slot : `${limitId}:${slot}`
      const window = mapRateWindow(id, value, (mins) => {
        if (general) return generalWindowLabel(mins)
        const span = scopedSpan(mins)
        return span ? `${name} ${span}` : name
      })
      if (window) windows.push(window)
    }
  }
  const spendSource = [...buckets.map(([, bucket]) => bucket), ...(response?.rateLimits ? [response.rateLimits] : [])]
  for (const bucket of spendSource) {
    const spend = mapSpendLimit(bucket.individualLimit)
    if (spend) {
      windows.push(spend)
      break
    }
  }
  return windows
}

function snapshotLimitWindows(snapshot: RateLimitSnapshot | null | undefined): UsageWindow[] {
  if (!snapshot || typeof snapshot !== "object") return []
  const limitId = snapshot.limitId?.trim() || "codex"
  const general = limitId === "codex" || !snapshot.limitName
  const name = String(snapshot.limitName || limitId).trim()
  const windows: UsageWindow[] = []
  for (const [slot, value] of [
    ["primary", snapshot.primary],
    ["secondary", snapshot.secondary],
  ] as const) {
    const id = general ? slot : `${limitId}:${slot}`
    const window = mapRateWindow(id, value, (mins) => {
      if (general) return generalWindowLabel(mins)
      const span = scopedSpan(mins)
      return span ? `${name} ${span}` : name
    })
    if (window) windows.push(window)
  }
  const spend = mapSpendLimit(snapshot.individualLimit)
  if (spend) windows.push(spend)
  return windows
}

/**
 * Reads the installed codex version asynchronously and warns when it differs from the protocol types' version:
 * new fields still pass through, but a changed method could fail.
 */
async function versionInfo(runtime: CodexRuntime): Promise<{ version?: string; warning?: string }> {
  const executable = runtime.executable()
  if (!executable || runtime.connect) return {}
  try {
    const result = await runCommand([executable, "--version"], { timeoutMs: 5_000 })
    if (result.code !== 0) return {}
    const installed = result.stdout.trim()
    if (!installed) return {}
    const built = protocolVersion.trim()
    const warning =
      installed === built ? undefined : `Mi speaks the protocol of ${built}; you have ${installed}. If Codex misbehaves in Mi, update Mi.`
    return { version: installed, ...(warning ? { warning } : {}) }
  } catch {
    return {}
  }
}

const SHELL_BASENAMES = new Set(["bash", "sh", "zsh", "dash"])

function argvToShell(argv: ReadonlyArray<unknown>): string {
  const args = argv.map((arg) => String(arg))
  if (args.length === 0) return ""
  const base = args[0]!.split("/").at(-1) ?? ""
  if (args.length === 3 && SHELL_BASENAMES.has(base) && /^-[a-z]*c[a-z]*$/.test(args[1]!)) return args[2]!
  if (args.length === 4 && SHELL_BASENAMES.has(base) && /^-[a-z]*c[a-z]*$/.test(args[1]!) && args[2] === "--") return args[3]!
  return args.map(shellQuote).join(" ")
}

const sameDir = (a: string, b: string) => path.resolve(b, a) === path.resolve(b)
const expandHome = (file: string) => (file === "~" ? os.homedir() : file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file)

function withCwd(command: string, cwd: string | undefined, sessionDir: string): string {
  if (!command.trim() || !cwd || sameDir(cwd, sessionDir)) return command
  return `cd ${shellQuote(cwd)} && ${command}`
}

function isEmptyObjectSchema(value: unknown): boolean {
  const schema = asRecord(value)
  const required = Array.isArray(schema.required) ? schema.required : []
  return schema.type === "object" && required.length === 0 && Object.keys(asRecord(schema.properties)).length === 0
}

/**
 * Recognizes Codex's own MCP tool-call approval elicitations (`_meta.codex_approval_kind === "mcp_tool_call"`)
 * so they flow through Mi's permission rules instead of prompting unconditionally as a form. Genuine MCP server
 * elicitations (fields, URL flows, or requests marked sensitive/requiring user input) stay in `elicit`.
 */
function mcpToolApproval(params: {
  serverName?: unknown
  mode?: unknown
  requestedSchema?: unknown
  _meta?: unknown
}): { server: string; tool: string; input: Record<string, unknown> } | undefined {
  if (params.mode !== "form" || !isEmptyObjectSchema(params.requestedSchema)) return undefined
  const server = typeof params.serverName === "string" ? params.serverName.trim() : ""
  if (!server) return undefined
  const meta = asRecord(params._meta)
  if (meta.codex_approval_kind !== "mcp_tool_call") return undefined
  if (meta.codex_requires_user_input === true || Boolean(meta.codex_sensitive_action)) return undefined
  const tool = typeof meta.tool_name === "string" ? meta.tool_name.trim() : ""
  if (!tool) return undefined
  return { server, tool, input: asRecord(meta.tool_params) }
}

function codexSandboxMode(sandbox: ResolvedSandbox): "read-only" | "workspace-write" | "danger-full-access" {
  if (sandbox.mode === "off") return "danger-full-access"
  if (sandbox.mode === "read-only") return "read-only"
  return "workspace-write"
}

/** Codex's error kind, for the step's error type. */
function errorType(info: unknown) {
  if (typeof info === "string") return info
  if (info && typeof info === "object") return Object.keys(info)[0] ?? "harness"
  return "harness"
}

/** Codex times are in seconds. */
const seconds = (value: number) => (value < 1e12 ? value * 1000 : value)

/** A stored thread as Mi messages. */
function nativeMessages(thread: Thread): NativeMessage[] {
  const out: NativeMessage[] = []
  for (const turn of thread.turns ?? []) {
    let assistant: { id: string; time: number; text: string[]; reasoning: string[]; tools: NonNullable<NativeMessage["tools"]>[number][] } | undefined
    const flush = () => {
      if (!assistant) return
      out.push({
        id: assistant.id,
        role: "assistant",
        time: assistant.time,
        ...(assistant.text.length ? { text: assistant.text.join("\n\n") } : {}),
        ...(assistant.reasoning.length ? { reasoning: assistant.reasoning.join("\n\n") } : {}),
        ...(assistant.tools.length ? { tools: assistant.tools } : {}),
        ...(thread.model ? { model: thread.model } : {}),
      })
      assistant = undefined
    }
    for (const item of turn.items) {
      const time = item.startedAtMs ?? seconds(turn.startedAt ?? 0)
      if (item.type === "userMessage") {
        flush()
        const text = item.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        if (text) out.push({ id: item.id, role: "user", time, text })
        continue
      }
      assistant ??= { id: turn.id, time, text: [], reasoning: [], tools: [] }
      if ((item.type === "agentMessage" || item.type === "plan") && item.text) assistant.text.push(item.text)
      else if (item.type === "reasoning") {
        const text = item.summary.join("\n\n") || item.content.join("\n")
        if (text) assistant.reasoning.push(text)
      }
      else if (TOOL_ITEMS.has(item.type)) {
        const call = codexTool(item)
        if (call) assistant.tools.push({ ...call, ...codexToolResult(item) })
      }
    }
    // A turn's checkpoint is its ID, as Mi rewinds and forks by turn.
    if (assistant) assistant.id = turn.id
    flush()
  }
  return out
}

interface CodexSubagent {
  readonly threadId: string
  turnId?: string
  running: boolean
  readonly items: Map<string, ThreadItem>
  readonly reasoning: Map<string, string>
}

function agentNameFromPath(agentPath: string | undefined): string | undefined {
  if (!agentPath) return undefined
  const segment = agentPath.split("/").filter(Boolean).at(-1)
  return segment && segment !== "root" ? segment : undefined
}

const withTimeout = <T>(promise: Promise<T>, ms: number, why = "Codex did not stop") => baseWithTimeout(promise, ms, why)
