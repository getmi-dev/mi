// GitHub Copilot CLI through its native headless JSON-RPC server (`copilot --headless --stdio`): one unmodified
// copilot process per Mi session, using the user's own `copilot login`. Copilot keeps its own instructions,
// custom agents, skills, and MCP servers via `enableConfigDiscovery: true`; Mi never injects `systemMessage` on
// main sessions and only adds Mi's MCP servers when configured. Permissions run in manual mode with single-use
// interactive approvals (`approve-once` / `reject`), and `ask_user` uses the legacy `userInput.request` flow.
import os from "node:os"
import path from "node:path"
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
  Prompt,
  SkillOrigin,
  StartInput,
  ToolCall,
} from "../driver"
import { elicitationForm, elicitationResult, type Elicitation } from "../elicitation"
import type { ResolvedSandbox } from "../permissions"
import type { FormField, TokenUsageInfo } from "../types"
import {
  copilotMcpServers,
  copilotPermissionToolCall,
  copilotResultFilePaths,
  copilotToolCall,
  copilotToolResult,
  copilotWritePermissionPatches,
  isAskUserTool,
  isReportIntentTool,
} from "./copilot-tools"
import {
  appendTail,
  asRecord,
  BaseDriver,
  buildProcessEnv,
  DEFAULT_PROBE_TIMEOUT_MS,
  defined,
  errorMessage,
  isRecord,
  pickString,
  withTimeout,
  type FilePatchMeta,
} from "./driver-base"
import { classifySkillPath, discoverSkillOrigins, standardSkillSources } from "./skill-origin"
import { StdioRpc, StdioRpcError, type StdioRpcOptions } from "./stdio-rpc"
import { finiteNumber } from "./usage-limits"

const SIGN_IN = "GitHub Copilot is not signed in. Run `copilot login`, then try again."
const NOT_ENABLED =
  "GitHub Copilot CLI isn't enabled for this account (a plan or organization policy). See https://github.com/settings/copilot."
const CLIENT_INFO = { editorName: "mi", editorVersion: "0.2.3" } as const
const PROBE_TIMEOUT_MS = DEFAULT_PROBE_TIMEOUT_MS
const COMMANDS_TIMEOUT_MS = 5_000
const SHUTDOWN_TIMEOUT_MS = 2_000
const INTERRUPT_TIMEOUT_MS = 10_000
const INTERRUPT_SETTLE_MS = 5_000
const MAX_LIVE_OUTPUT = 64 * 1024
const OUTPUT_THROTTLE_MS = 100
const PROJECT_SKILL_DIRS = [".agents/skills", ".github/skills", ".claude/skills"] as const
const HARNESS_SKILL_DIRS = [".copilot/skills", ".claude/skills"] as const
const LOST_SESSION_MARKERS = [
  "session event delivery failed: session not found: ",
  "session lock unavailable during is_session_generation_current",
  "session not found",
] as const

export type CopilotRpcOptions = Omit<StdioRpcOptions, "framing" | "jsonrpcVersion">

export interface CopilotRpcClient {
  readonly running: boolean
  request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
  close(): Promise<void> | void
}

/** How the driver launches Copilot headless: the `copilot` on PATH, unless tests override it. */
export interface CopilotRuntime {
  readonly executable: () => string | undefined
  /** Starts `copilot --headless --stdio`; tests script it. */
  readonly connect?: (options: CopilotRpcOptions) => CopilotRpcClient
  /** Override post-interrupt settle wait (tests). */
  readonly interruptSettleMs?: number
  /** Override grace period before SIGKILL on close (tests). */
  readonly killTimeoutMs?: number
  /** Override home directory (tests). */
  readonly home?: () => string
}

const RUNTIME: CopilotRuntime = { executable: () => Bun.which("copilot") ?? undefined }

function copilotCommand(executable: string): string[] {
  return [executable, "--headless", "--no-auto-update", "--disable-client-telemetry", "--stdio"]
}

function copilotPlanName(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined
  const key = raw.trim().toLowerCase().replace(/^(?:copilot|individual)[_-]/, "")
  if (key === "pro_plus") return "Pro+"
  if (key === "free_limited_user") return "Free"
  return key
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ")
}

function copilotEnv(
  directory: string,
  baseEnv?: Readonly<Record<string, string>>,
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = { ...buildProcessEnv(directory, baseEnv), ...(extraEnv ?? {}) }
  delete env.NODE_DEBUG
  return env
}

function connectRpc(
  runtime: CopilotRuntime,
  input: {
    readonly directory: string
    readonly baseEnv?: Readonly<Record<string, string>>
    readonly env?: Readonly<Record<string, string>>
    readonly onNotification: (method: string, params: unknown) => void
    readonly onRequest: (method: string, params: unknown) => Promise<unknown>
    readonly onExit: (code: number | null, stderr: string) => void
    readonly log?: (message: string, extra?: unknown) => void
  },
): CopilotRpcClient {
  const executable = runtime.executable()
  if (!executable) throw new Error("Copilot is not installed: `copilot` was not found on PATH")
  const options: CopilotRpcOptions = {
    label: "Copilot",
    command: copilotCommand(executable),
    cwd: input.directory,
    env: copilotEnv(input.directory, input.baseEnv, input.env),
    onNotification: input.onNotification,
    onRequest: input.onRequest,
    onExit: input.onExit,
    ...(input.log ? { log: input.log } : {}),
    ...(runtime.killTimeoutMs !== undefined ? { killTimeoutMs: runtime.killTimeoutMs } : {}),
  }
  return runtime.connect
    ? runtime.connect(options)
    : new StdioRpc({ ...options, framing: "content-length", jsonrpcVersion: true })
}

function rpcErrorCode(error: unknown): number | undefined {
  return error instanceof StdioRpcError ? error.error.code : undefined
}

async function handshake(rpc: CopilotRpcClient, timeoutMs?: number): Promise<Record<string, unknown>> {
  try {
    return asRecord(await rpc.request("connect", { clientInfo: CLIENT_INFO }, timeoutMs))
  } catch (error) {
    if (rpcErrorCode(error) === -32601) return asRecord(await rpc.request("ping", {}, timeoutMs))
    throw error
  }
}

function isNotEnabled(error: unknown): boolean {
  const rpcData = error instanceof StdioRpcError ? asRecord(error.error.data) : {}
  const text = errorMessage(error)
  return (
    rpcData.category === "permission_denied" ||
    rpcData.status === 403 ||
    /\b403\b/.test(text) ||
    /not authorized to use this Copilot feature/i.test(text)
  )
}

function isSignInError(error: unknown): boolean {
  return !isNotEnabled(error) && /not (?:logged|signed) in|copilot login|authenticat|unauthenticated|\b401\b/i.test(errorMessage(error))
}

function isLostSessionError(error: unknown): boolean {
  const text = errorMessage(error).toLowerCase()
  return LOST_SESSION_MARKERS.some((marker) => text.includes(marker))
}

function parseTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? Math.round(value * 1000) : value
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function positiveNumber(value: unknown): number | undefined {
  const n = finiteNumber(value)
  return n !== undefined && n > 0 ? n : undefined
}

function firstText(...values: unknown[]): string {
  for (const value of values) if (typeof value === "string" && value.length > 0) return value
  return ""
}

function listOf(raw: unknown, ...keys: string[]): unknown[] {
  if (Array.isArray(raw)) return raw
  const record = asRecord(raw)
  for (const key of keys) if (Array.isArray(record[key])) return record[key] as unknown[]
  return []
}

function toolCallFromEvent(toolCallId: string, data: Record<string, unknown>): ToolCall {
  return copilotToolCall({
    toolCallId,
    toolName: pickString(data, ["toolName"]),
    toolTitle: pickString(data, ["toolTitle"]),
    arguments: data.arguments,
    mcpServerName: pickString(data, ["mcpServerName"]),
    mcpToolName: pickString(data, ["mcpToolName"]),
  })
}

function sandboxChanged(prev: ResolvedSandbox | undefined, next: ResolvedSandbox | undefined): boolean {
  const prevMode = prev?.mode ?? "off"
  const nextMode = next?.mode ?? "off"
  if (prevMode !== nextMode) return true
  if (nextMode === "off" || nextMode === "read-only") return false
  const a = prev?.writable ?? []
  const b = next?.writable ?? []
  return a.length !== b.length || a.some((value, index) => value !== b[index])
}

// ── Driver ───────────────────────────────────────────────────────────────────────────────────

export class CopilotDriver extends BaseDriver<CopilotRuntime> {
  readonly id = "copilot"
  readonly name = "Copilot"
  readonly binary = "copilot"
  override readonly capabilities = { rewind: false, forkAt: false }

  constructor(runtime: CopilotRuntime = RUNTIME) {
    super(runtime)
  }

  protected override problemOf(error: unknown): string {
    if (isNotEnabled(error)) return NOT_ENABLED
    if (isSignInError(error)) return SIGN_IN
    return super.problemOf(error)
  }

  protected override async probe(): Promise<HarnessStatus> {
    return this.withServer(this.runtime.home?.() ?? os.homedir(), async (rpc, handshakeInfo) => {
      const version = pickString(handshakeInfo, ["version"])
      const buildStatus = (fields: Partial<HarnessStatus>): HarnessStatus => ({
        installed: true,
        ...(version ? { version } : {}),
        models: [],
        checkedAt: Date.now(),
        ...fields,
      })

      let auth: Record<string, unknown>
      let acct: Record<string, unknown> | undefined
      try {
        const [authRaw, acctRaw] = await Promise.all([
          rpc.request<unknown>("auth.getStatus", {}, PROBE_TIMEOUT_MS),
          rpc.request<unknown>("account.getCurrentAuth", null, PROBE_TIMEOUT_MS).catch(() => undefined),
        ])
        auth = asRecord(authRaw)
        acct = acctRaw !== undefined ? asRecord(acctRaw) : undefined
      } catch (error) {
        if (isSignInError(error)) return buildStatus({ signedIn: false, problem: SIGN_IN })
        throw error
      }

      if (auth.isAuthenticated !== true) return buildStatus({ signedIn: false, problem: SIGN_IN })

      const authInfo = asRecord(acct?.authInfo)
      const copilotUser = asRecord(authInfo.copilotUser)
      const account = pickString(auth, ["login"]) ?? pickString(authInfo, ["login"])
      const plan = copilotPlanName(copilotUser.copilot_plan)
      const userFields = { ...(account ? { account } : {}), ...(plan ? { plan } : {}) }

      if (copilotUser.chat_enabled === false) {
        return buildStatus({ signedIn: true, ...userFields, problem: NOT_ENABLED })
      }

      let modelsRaw: unknown
      try {
        modelsRaw = await rpc.request<unknown>("models.list", {}, PROBE_TIMEOUT_MS)
      } catch (error) {
        if (isNotEnabled(error)) return buildStatus({ signedIn: true, ...userFields, problem: NOT_ENABLED })
        if (isSignInError(error)) return buildStatus({ signedIn: false, problem: SIGN_IN })
        throw error
      }

      const enabled = listOf(modelsRaw, "models")
        .map(asRecord)
        .filter((m) => typeof m.id === "string" && m.id.trim() !== "" && asRecord(m.policy).state !== "disabled" && m.utility !== true)
      const models: ModelInfo[] = enabled.map((m) => {
        const variants = Array.isArray(m.supportedReasoningEfforts)
          ? m.supportedReasoningEfforts.filter((v): v is string => typeof v === "string" && v.trim() !== "")
          : undefined
        const defaultVariant = pickString(m, ["defaultReasoningEffort"])?.trim()
        const contextWindow = positiveNumber(asRecord(asRecord(m.capabilities).limits).max_context_window_tokens)
        return {
          id: m.id as string,
          name: pickString(m, ["name"]) ?? (m.id as string),
          ...(variants && variants.length > 0 ? { variants } : {}),
          ...(defaultVariant ? { defaultVariant } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        }
      })

      if (models.length === 0) {
        const autoTiers = listOf(asRecord(modelsRaw).auto, "tiers")
        if (autoTiers.some((tier) => asRecord(asRecord(tier).status).enabled === true)) {
          models.push({ id: "auto", name: "Auto" })
        }
      }

      const defaultModel =
        pickString(modelsRaw, ["defaultModel"]) ??
        (enabled.find((m) => m.isDefault === true || m.default === true)?.id as string | undefined) ??
        models[0]?.id

      return buildStatus({
        signedIn: true,
        ...userFields,
        models,
        ...(defaultModel ? { defaultModel } : {}),
      })
    })
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new CopilotSession(input, host, this.runtime)
  }

  async listNative(input: { readonly directory?: string; readonly limit: number }): Promise<NativeSession[]> {
    if (!this.runtime.executable()) return []
    return this.withServer(input.directory ?? this.runtime.home?.() ?? os.homedir(), async (rpc) => {
      let res: unknown
      try {
        res = await rpc.request<unknown>(
          "session.list",
          input.directory ? { filter: { cwd: input.directory } } : {},
          PROBE_TIMEOUT_MS,
        )
      } catch (error) {
        if (isSignInError(error)) return []
        throw error
      }
      const mapped: NativeSession[] = []
      for (const entry of listOf(res, "sessions")) {
        const s = asRecord(entry)
        const id = pickString(s, ["sessionId", "id"])
        if (!id) continue
        const directory = pickString(asRecord(s.context), ["cwd"]) ?? pickString(s, ["cwd", "directory"]) ?? input.directory ?? ""
        const title = pickString(s, ["summary", "title", "name"]) ?? "Copilot session"
        const updated = parseTimestamp(s.modifiedTime ?? s.updatedAt ?? s.updated ?? s.startTime ?? s.createdAt)
        const created = parseTimestamp(s.startTime ?? s.createdAt ?? s.created)
        mapped.push({ id, title, directory, updated, ...(created > 0 ? { created } : {}) })
      }
      mapped.sort((a, b) => b.updated - a.updated)
      return input.limit > 0 ? mapped.slice(0, input.limit) : mapped
    })
  }

  async readNative(input: { readonly directory: string; readonly id: string }): Promise<NativeMessage[]> {
    return this.withServer(input.directory, async (rpc) => {
      await rpc.request(
        "session.resume",
        { sessionId: input.id, workingDirectory: input.directory, suppressResumeEvent: true },
        PROBE_TIMEOUT_MS,
      )
      try {
        const res = await rpc.request<unknown>("session.getMessages", { sessionId: input.id }, PROBE_TIMEOUT_MS)
        return reconstructNativeMessages(listOf(res, "events", "messages"))
      } finally {
        await rpc.request("session.detach", { sessionId: input.id }, SHUTDOWN_TIMEOUT_MS).catch(() => {})
      }
    })
  }

  /** A short-lived headless server for probes and native session reads. */
  private async withServer<T>(
    directory: string,
    run: (rpc: CopilotRpcClient, handshakeInfo: Record<string, unknown>) => Promise<T>,
  ): Promise<T> {
    const rpc = connectRpc(this.runtime, {
      directory,
      onNotification: () => {},
      onRequest: async () => {
        throw new Error("Mi answers nothing here")
      },
      onExit: () => {},
    })
    try {
      const info = await handshake(rpc, PROBE_TIMEOUT_MS)
      return await run(rpc, info)
    } finally {
      if (rpc.running) {
        await rpc.request("runtime.shutdown", null, SHUTDOWN_TIMEOUT_MS).catch(() => {})
      }
      await rpc.close()
    }
  }
}

// ── Native transcript reconstruction ─────────────────────────────────────────────────────────

interface NativeToolRecord extends ToolCall {
  output?: string
  error?: string
  metadata?: Record<string, unknown>
}

interface PendingAssistantMessage {
  readonly id: string
  readonly time: number
  readonly textParts: string[]
  readonly reasoningParts: string[]
  readonly tools: Map<string, NativeToolRecord>
  readonly toolOrder: string[]
  model?: string
}

function reconstructNativeMessages(rawEvents: ReadonlyArray<unknown>): NativeMessage[] {
  const messages: NativeMessage[] = []
  const ignoredTools = new Set<string>()
  const openTools = new Map<string, NativeToolRecord>()
  let assistant: PendingAssistantMessage | undefined
  let seq = 0

  const flushAssistant = () => {
    if (!assistant) return
    const text = assistant.textParts.join("\n").trim()
    const reasoning = assistant.reasoningParts.join("\n").trim()
    const tools = assistant.toolOrder.map((id) => assistant!.tools.get(id)!).filter(Boolean)
    if (text || reasoning || tools.length > 0) {
      messages.push({
        id: assistant.id,
        role: "assistant",
        time: assistant.time,
        ...(text ? { text } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        ...(assistant.model ? { model: assistant.model } : {}),
      })
    }
    assistant = undefined
  }

  const ensureAssistant = (id: string, time: number): PendingAssistantMessage =>
    (assistant ??= { id, time, textParts: [], reasoningParts: [], tools: new Map(), toolOrder: [] })

  for (const raw of rawEvents) {
    const event = asRecord(raw)
    const type = pickString(event, ["type"])
    if (!type) continue
    const data = asRecord(event.data)
    if (pickString(event, ["agentId"]) || pickString(data, ["agentId"]) || pickString(data, ["parentToolCallId"])) continue

    const eventId = pickString(event, ["id"]) ?? `ev_${++seq}`
    const time = parseTimestamp(event.timestamp ?? data.timestamp)

    switch (type) {
      case "user.message": {
        flushAssistant()
        const text = pickString(data, ["content", "transformedContent", "text"])
        messages.push({ id: eventId, role: "user", time, ...(text ? { text } : {}) })
        break
      }
      case "assistant.reasoning": {
        const content = pickString(data, ["content", "text"])
        if (content) ensureAssistant(pickString(data, ["messageId", "reasoningId"]) ?? eventId, time).reasoningParts.push(content)
        break
      }
      case "assistant.message": {
        if (assistant && assistant.textParts.length > 0 && assistant.toolOrder.length > 0) flushAssistant()
        const target = ensureAssistant(pickString(data, ["messageId"]) ?? eventId, time)
        const reasoningText = pickString(data, ["reasoningText"])
        if (reasoningText && target.reasoningParts.at(-1) !== reasoningText) target.reasoningParts.push(reasoningText)
        const content = pickString(data, ["content"])
        if (content) target.textParts.push(content)
        const model = pickString(data, ["model"])
        if (model) target.model = model
        break
      }
      case "tool.execution_start": {
        const toolCallId = pickString(data, ["toolCallId"])
        if (!toolCallId) break
        if (isReportIntentTool(pickString(data, ["toolName"]))) {
          ignoredTools.add(toolCallId)
          break
        }
        const target = ensureAssistant(eventId, time)
        const entry: NativeToolRecord = { ...toolCallFromEvent(toolCallId, data) }
        if (!target.tools.has(toolCallId)) target.toolOrder.push(toolCallId)
        target.tools.set(toolCallId, entry)
        openTools.set(toolCallId, entry)
        break
      }
      case "tool.execution_complete": {
        const toolCallId = pickString(data, ["toolCallId"])
        if (!toolCallId || ignoredTools.has(toolCallId)) break
        if (isReportIntentTool(pickString(data, ["toolName"]))) {
          ignoredTools.add(toolCallId)
          break
        }
        let entry = openTools.get(toolCallId)
        if (entry) {
          openTools.delete(toolCallId)
        } else {
          const target = ensureAssistant(eventId, time)
          entry = target.tools.get(toolCallId)
          if (!entry) {
            entry = { ...toolCallFromEvent(toolCallId, data) }
            target.toolOrder.push(toolCallId)
            target.tools.set(toolCallId, entry)
          }
        }
        const result = copilotToolResult(data)
        entry.output = result.output
        if (result.error !== undefined) entry.error = result.error
        if (result.metadata !== undefined) entry.metadata = result.metadata
        break
      }
    }
  }

  flushAssistant()
  return messages
}

// ── Session ──────────────────────────────────────────────────────────────────────────────────

interface TrackedTool {
  readonly call: ToolCall
  liveOutput: string
  readonly background: boolean
}

interface StreamState {
  textId?: string
  text: string
  reasoningId?: string
  reasoning: string
  lastReasoningId?: string
  lastReasoning?: string
  lastText: string
  readonly tools: Map<string, TrackedTool>
}

interface SubagentStream extends StreamState {
  readonly id: string
  running: boolean
  background: boolean
  agentId?: string
}

const createStream = (): StreamState => ({ text: "", reasoning: "", lastText: "", tools: new Map() })

class CopilotSession implements DriverSession {
  nativeId: string | undefined
  private pendingSessionId: string | undefined
  private emittedNativeId: string | undefined
  private rpc: CopilotRpcClient | undefined
  private ready: Promise<void> | undefined
  private running = false
  private interrupting = false
  private aborted = false
  private manualCompacting = false
  private autoCompacting = false
  private restartAfterError = false
  private sentAgentInstructions = false
  private closed = false
  private sequence = 0
  private contextWindow: number | undefined
  private turnError: { type: string; message: string } | undefined
  private interruptTimer: ReturnType<typeof setTimeout> | undefined
  private plan: { id: string; todos: Array<{ content: string; status: string }> } | undefined

  private model: string
  private variant: string | undefined
  private agent: Agent
  private sandbox: ResolvedSandbox | undefined

  private readonly root: StreamState = createStream()
  private readonly subagents = new Map<string, SubagentStream>()
  /** Copilot's subagent `agentId` -> task toolCallId (Mi's subagent ID). */
  private readonly taskByAgent = new Map<string, string>()
  private readonly hiddenTools = new Set<string>()
  private readonly writePatchesByToolId = new Map<string, FilePatchMeta[]>()
  private readonly writePatchesByPath = new Map<string, FilePatchMeta[]>()
  private readonly questionAnswers = new Map<string, string[][]>()
  private readonly pendingSignals = new Set<AbortController>()
  private readonly outputUpdates = new Map<string, { last: number; timer?: ReturnType<typeof setTimeout> }>()

  constructor(
    private readonly input: StartInput,
    private readonly host: DriverHost,
    private readonly runtime: CopilotRuntime,
  ) {
    this.nativeId = input.resume
    this.model = input.model
    this.variant = input.variant
    this.agent = input.agent
    this.sandbox = input.sandbox
    this.sentAgentInstructions = Boolean(input.resume)
  }

  async prompt(prompt: Prompt): Promise<void> {
    let { rpc, sessionId } = await this.ensureReady()
    const attachments =
      prompt.files.length > 0
        ? prompt.files.map((file) => ({ type: "file", path: file.path, ...(file.name ? { displayName: file.name } : {}) }))
        : undefined

    if (this.running) {
      if (this.manualCompacting) {
        this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
        return
      }
      try {
        await rpc.request("session.send", {
          sessionId,
          prompt: prompt.text,
          ...(attachments ? { attachments } : {}),
          mode: "immediate",
        })
        this.host.emit({ type: "prompt.delivered", promptId: prompt.id })
        return
      } catch (error) {
        if (this.running) {
          this.host.log("copilot steering send failed; re-queuing prompt", { error: errorMessage(error) })
          this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
          return
        }
        ;({ rpc, sessionId } = await this.ensureReady())
      }
    }

    let text = prompt.text
    const instructions = !this.sentAgentInstructions ? this.input.customAgent?.prompt.trim() : undefined
    if (instructions) text = text ? `${instructions}\n\n${text}` : instructions

    this.beginTurn(prompt.id)
    try {
      await rpc.request("session.send", {
        sessionId,
        prompt: text,
        ...(attachments ? { attachments } : {}),
        mode: "enqueue",
      })
      this.sentAgentInstructions = true
    } catch (error) {
      if (isLostSessionError(error)) this.restartAfterError = true
      this.finishTurn({ outcome: "failed", error: { type: "harness", message: errorMessage(error) } })
    }
  }

  async compact(id: string): Promise<void> {
    const { rpc, sessionId } = await this.ensureReady()
    this.manualCompacting = true
    this.beginTurn(id)
    this.host.emit({ type: "compaction", status: "started", auto: false })

    try {
      const res = asRecord(await rpc.request("session.history.compact", { sessionId, trigger: "manual" }))
      if (!this.running) return
      const summary = pickString(res, ["summaryContent", "summary"])
      if (res.success === false) {
        const msg = pickString(res, ["error"]) ?? "Compaction failed"
        this.host.emit({ type: "compaction", status: "failed", summary: msg })
        this.finishTurn({ outcome: "failed", error: { type: "harness", message: msg } })
      } else {
        this.host.emit({ type: "compaction", status: "completed", ...(summary ? { summary } : {}) })
        this.finishTurn({ outcome: "succeeded" })
      }
    } catch (error) {
      if (!this.running) return
      const msg = errorMessage(error)
      this.host.emit({ type: "compaction", status: "failed", summary: msg })
      this.finishTurn({ outcome: "failed", error: { type: "harness", message: msg } })
    } finally {
      this.manualCompacting = false
    }
  }

  async configure(input: {
    readonly model?: string
    readonly variant?: string
    readonly agent?: Agent
    readonly access?: Access
    readonly sandbox?: ResolvedSandbox
  }): Promise<void> {
    const prevModel = this.model
    const prevVariant = this.variant
    const prevAgent = this.agent
    const prevSandbox = this.sandbox

    if (input.model !== undefined) this.model = input.model
    const modelChanged = input.model !== undefined && this.model !== prevModel
    if (input.variant !== undefined) this.variant = input.variant || undefined
    else if (modelChanged) this.variant = undefined
    if (input.agent !== undefined) this.agent = input.agent
    if (input.sandbox !== undefined) this.sandbox = input.sandbox

    if (input.sandbox !== undefined && sandboxChanged(prevSandbox, this.sandbox)) {
      this.finishAllSubagents()
      if (this.running) this.finishTurn({ outcome: "interrupted" })
      if (this.rpc) await this.stop()
      return
    }

    if (!this.rpc?.running || !this.nativeId) return

    const variantChanged = input.variant !== undefined && this.variant !== prevVariant
    const switchModel = () =>
      this.rpc!.request("session.model.switchTo", {
        sessionId: this.nativeId,
        modelId: this.model,
        ...(this.variant && this.model !== "auto" ? { reasoningEffort: this.variant } : {}),
      })

    if (modelChanged) {
      if (this.model !== "default") await switchModel()
    } else if (variantChanged) {
      try {
        await this.rpc.request("session.model.setReasoningEffort", {
          sessionId: this.nativeId,
          reasoningEffort: this.variant ?? null,
        })
      } catch (error) {
        if (rpcErrorCode(error) === -32601 && this.model !== "default") await switchModel()
        else throw error
      }
    }

    if (input.agent !== undefined && this.agent !== prevAgent) {
      await this.rpc.request("session.mode.set", {
        sessionId: this.nativeId,
        mode: this.agent === "plan" ? "plan" : "interactive",
      })
    }
  }

  async interrupt(): Promise<void> {
    const rpc = this.rpc
    this.abortPendingSignals()
    this.finishAllSubagents()
    if (!this.running || !rpc || !this.nativeId) return
    this.interrupting = true
    try {
      await withTimeout(
        rpc.request("session.abort", { sessionId: this.nativeId, reason: "user_initiated" }),
        INTERRUPT_TIMEOUT_MS,
        "Copilot abort timed out",
      )
      if (this.rpc !== rpc || !this.running || !this.interrupting) return
      clearTimeout(this.interruptTimer)
      this.interruptTimer = setTimeout(() => {
        if (this.rpc !== rpc || !this.running || !this.interrupting) return
        this.host.log("copilot did not go idle after abort, stopping session")
        this.finishTurn({ outcome: "interrupted" })
        void this.stop()
      }, this.runtime.interruptSettleMs ?? INTERRUPT_SETTLE_MS)
    } catch (error) {
      if (this.rpc !== rpc || !this.running || !this.interrupting) return
      this.host.log("copilot abort failed, stopping session", { error: errorMessage(error) })
      this.finishTurn({ outcome: "interrupted" })
      await this.stop()
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await this.stop()
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────────────────

  private async ensureReady(): Promise<{ rpc: CopilotRpcClient; sessionId: string }> {
    if (this.closed) throw new Error("Session is closed")
    await this.ensure()
    if (this.closed || !this.rpc || !this.nativeId) throw new Error("Session is closed")
    return { rpc: this.rpc, sessionId: this.nativeId }
  }

  private ensure(): Promise<void> {
    if (this.rpc?.running && this.ready) return this.ready
    const opening = this.open().catch(async (error) => {
      if (this.ready === opening) await this.stop()
      throw error
    })
    this.ready = opening
    return opening
  }

  private async open(): Promise<void> {
    const rpc = connectRpc(this.runtime, {
      directory: this.input.directory,
      ...(this.input.baseEnv ? { baseEnv: this.input.baseEnv } : {}),
      ...(this.input.env ? { env: this.input.env } : {}),
      onNotification: (method, params) => {
        if (this.rpc === rpc) this.onNotification(method, asRecord(params))
      },
      onRequest: (method, params) =>
        this.rpc === rpc ? this.onRequest(method, asRecord(params)) : Promise.reject(new Error("Copilot session stopped")),
      onExit: (code, stderr) => {
        if (this.rpc !== rpc) return
        clearTimeout(this.interruptTimer)
        this.interruptTimer = undefined
        this.abortPendingSignals()
        this.clearOutputTimers()
        this.rpc = undefined
        this.ready = undefined
        if (this.closed) return
        this.host.log("copilot headless server exited", { code, stderr: stderr.slice(-1000) })
        this.finishAllSubagents()
        if (this.running) {
          const outcome = this.interrupting || this.aborted ? "interrupted" : "failed"
          if (this.manualCompacting) {
            this.manualCompacting = false
            this.host.emit({ type: "compaction", status: "failed", summary: "Copilot exited" })
          }
          this.finishTurn(
            outcome === "interrupted" ? { outcome } : { outcome, error: { type: "harness", message: "Copilot exited" } },
          )
        }
      },
      log: (text, extra) => this.host.log(text, extra),
    })
    this.rpc = rpc
    await handshake(rpc)
    if (this.closed || this.rpc !== rpc) return

    const sandboxActive = Boolean(this.sandbox && this.sandbox.mode !== "off")
    const sandboxWritable = sandboxActive && this.sandbox?.mode !== "read-only"
    const mcpServers = copilotMcpServers(this.input.mcpServers, this.input.baseEnv?.HOME || undefined, this.input.directory)
    const sessionConfig = defined({
      workingDirectory: this.input.directory,
      enableConfigDiscovery: true,
      events: { streaming: true, includeSubAgentStreamingEvents: true },
      github: { telemetryEnabled: false, interactiveUser: true },
      interaction: { requestUserInput: true, askUserVariant: "legacy", requestElicitation: true },
      permissions: {
        request: true,
        mode: "manual",
        ...(sandboxActive ? { sandbox: { enabled: true, addCurrentWorkingDirectory: sandboxWritable, allowBypass: false } } : {}),
      },
      filesystem:
        sandboxWritable && this.sandbox?.writable?.length ? { additionalDirectories: [...this.sandbox.writable] } : undefined,
      mcp: mcpServers ? { servers: mcpServers, envValueMode: "direct" } : undefined,
      model: this.model && this.model !== "default" ? this.model : undefined,
      inference: this.variant && this.model !== "auto" ? { reasoningEffort: this.variant } : undefined,
    })

    const resuming = Boolean(this.nativeId)
    const targetId = this.nativeId ?? crypto.randomUUID()
    this.pendingSessionId = targetId
    let sessionId: string
    try {
      const res = asRecord(
        await rpc.request(
          resuming ? "session.resume" : "session.create",
          resuming
            ? { sessionId: targetId, suppressResumeEvent: true, ...sessionConfig }
            : { sessionId: targetId, ...sessionConfig },
        ),
      )
      if (this.closed || this.rpc !== rpc) return
      sessionId = pickString(res, ["sessionId"]) ?? targetId
    } catch (error) {
      if (resuming && isLostSessionError(error)) this.nativeId = undefined
      throw error
    } finally {
      this.pendingSessionId = undefined
    }

    this.nativeId = sessionId
    if (this.emittedNativeId !== sessionId) {
      this.emittedNativeId = sessionId
      this.host.emit({ type: "native", id: sessionId })
    }

    if (resuming || this.agent === "plan") {
      await rpc.request("session.mode.set", { sessionId, mode: this.agent === "plan" ? "plan" : "interactive" })
      if (this.closed || this.rpc !== rpc) return
    }

    await this.discoverCommands(rpc, sessionId)
  }

  private async discoverCommands(rpc: CopilotRpcClient, sessionId: string): Promise<void> {
    const [commandsRaw, skillsRaw] = await Promise.all([
      rpc.request<unknown>("session.commands.list", { sessionId }, COMMANDS_TIMEOUT_MS).catch(() => undefined),
      rpc.request<unknown>("session.skills.list", { sessionId }, COMMANDS_TIMEOUT_MS).catch(() => undefined),
    ])
    if (this.closed || this.rpc !== rpc) return
    const commands = collectCommands(commandsRaw, skillsRaw, this.input.directory, this.runtime.home?.())
    if (commands.length > 0) this.host.emit({ type: "commands", commands })
  }

  private async stop(): Promise<void> {
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    this.abortPendingSignals()
    this.clearOutputTimers()
    const rpc = this.rpc
    const sid = this.nativeId
    this.rpc = undefined
    this.ready = undefined
    this.finishAllSubagents()
    this.resetStreamState()
    if (rpc) {
      if (rpc.running) {
        if (sid) await rpc.request("session.detach", { sessionId: sid }, SHUTDOWN_TIMEOUT_MS).catch(() => {})
        await rpc.request("runtime.shutdown", null, SHUTDOWN_TIMEOUT_MS).catch(() => {})
      }
      await rpc.close()
    }
  }

  private async withPendingSignal<T>(run: (signal: AbortSignal) => Promise<T>): Promise<{ value: T; aborted: boolean }> {
    const controller = new AbortController()
    this.pendingSignals.add(controller)
    try {
      return { value: await run(controller.signal), aborted: controller.signal.aborted }
    } finally {
      this.pendingSignals.delete(controller)
    }
  }

  private abortPendingSignals(): void {
    for (const controller of this.pendingSignals) controller.abort()
    this.pendingSignals.clear()
  }

  private clearOutputTimers(): void {
    for (const entry of this.outputUpdates.values()) if (entry.timer) clearTimeout(entry.timer)
    this.outputUpdates.clear()
  }

  private resetStreamState(): void {
    Object.assign(this.root, {
      textId: undefined,
      text: "",
      reasoningId: undefined,
      reasoning: "",
      lastReasoningId: undefined,
      lastReasoning: undefined,
      lastText: "",
    })
    this.root.tools.clear()
    this.subagents.clear()
    this.taskByAgent.clear()
    this.hiddenTools.clear()
    this.writePatchesByToolId.clear()
    this.writePatchesByPath.clear()
    this.questionAnswers.clear()
    this.plan = undefined
    this.autoCompacting = false
  }

  // ── Server -> Client Requests ────────────────────────────────────────────────────────────

  private async onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "userInput.request") return this.handleUserInputRequest(params)
    throw new Error(`Unsupported Copilot request: ${method}`)
  }

  private async handleUserInputRequest(params: Record<string, unknown>): Promise<{ answer: string; wasFreeform: boolean }> {
    const reqSessionId = pickString(params, ["sessionId"])
    const expectedSessionId = this.nativeId ?? this.pendingSessionId
    if (reqSessionId && expectedSessionId && reqSessionId !== expectedSessionId) {
      throw new Error("Session mismatch for userInput.request")
    }

    const question = pickString(params, ["question"]) ?? "Copilot asks"
    const choices = Array.isArray(params.choices)
      ? params.choices.filter((choice): choice is string => typeof choice === "string" && choice.trim() !== "")
      : undefined
    const field: FormField = {
      key: "answer",
      title: question,
      type: "string",
      required: true,
      ...(choices && choices.length > 0
        ? { options: choices.map((choice) => ({ value: choice, label: choice })), custom: params.allowFreeform !== false }
        : {}),
    }

    const { value: answers, aborted } = await this.withPendingSignal((signal) =>
      this.host.question({ title: "Copilot asks", fields: [field] }, signal),
    )
    if (!answers || aborted || answers.answer === undefined || answers.answer === null) {
      throw new Error("User declined the request")
    }

    const answer = typeof answers.answer === "string" ? answers.answer : String(answers.answer)
    const wasFreeform = !(Array.isArray(choices) && choices.includes(answer))
    const reqToolId = pickString(params, ["toolCallId"])
    if (reqToolId) {
      this.questionAnswers.set(reqToolId, [[answer]])
    } else {
      for (const [id, tracked] of this.root.tools) {
        if (!this.questionAnswers.has(id) && (tracked.call.name === "question" || isAskUserTool(tracked.call.native.name))) {
          this.questionAnswers.set(id, [[answer]])
          break
        }
      }
    }
    return { answer, wasFreeform }
  }

  // ── Notifications (`session.event`) ──────────────────────────────────────────────────────

  private onNotification(method: string, params: Record<string, unknown>): void {
    if (method !== "session.event") return
    const sessionId = pickString(params, ["sessionId"])
    const expectedSessionId = this.nativeId ?? this.pendingSessionId
    if (sessionId && expectedSessionId && sessionId !== expectedSessionId) return

    const event = isRecord(params.event) ? params.event : params
    const type = pickString(event, ["type"])
    if (!type) return
    const data = asRecord(event.data)
    const agentId = pickString(event, ["agentId"]) ?? pickString(data, ["agentId"])
    const parentToolCallId = pickString(data, ["parentToolCallId"])

    switch (type) {
      case "permission.requested":
        this.handlePermissionRequested(data)
        return
      case "elicitation.requested":
        this.handleElicitationRequested(data)
        return
      case "subagent.started":
        this.handleSubagentStarted(data, agentId)
        return
      case "subagent.completed":
      case "subagent.failed":
        this.handleSubagentEnded(type === "subagent.failed", data, agentId)
        return
    }

    const subagent = this.resolveSubagent(agentId, parentToolCallId)
    if ((agentId || parentToolCallId) && !subagent) return
    const stream = subagent ?? this.root

    switch (type) {
      case "assistant.turn_start":
        stream.lastReasoningId = undefined
        stream.lastReasoning = undefined
        if (!subagent && !this.running) this.beginTurn()
        return
      case "assistant.reasoning_delta": {
        const delta = firstText(data.deltaContent, data.delta)
        if (!delta) return
        if (!subagent && !this.running) this.beginTurn()
        this.flushText(stream, subagent)
        const id = pickString(data, ["reasoningId", "messageId"]) ?? stream.reasoningId ?? this.nextId("r")
        if (stream.reasoningId && stream.reasoningId !== id) this.flushReasoning(stream, subagent)
        if (stream.lastReasoningId && stream.lastReasoningId !== id) {
          stream.lastReasoningId = undefined
          stream.lastReasoning = undefined
        }
        stream.reasoningId = id
        stream.reasoning += delta
        this.emitFor(subagent, { type: "reasoning.delta", id, delta })
        return
      }
      case "assistant.reasoning": {
        const id = pickString(data, ["reasoningId", "messageId"]) ?? stream.reasoningId ?? this.nextId("r")
        const finalText = firstText(data.content, data.text) || stream.reasoning
        const wasStreaming = Boolean(stream.reasoningId)
        stream.reasoningId = undefined
        stream.reasoning = ""
        if (!finalText) return
        // Copilot emits `assistant.message` before `assistant.reasoning`; skip if already finalized.
        if (!wasStreaming && ((stream.lastReasoningId && stream.lastReasoningId === id) || stream.lastReasoning === finalText)) {
          return
        }
        if (!subagent && !this.running) this.beginTurn()
        stream.lastReasoningId = id
        stream.lastReasoning = finalText
        this.emitFor(subagent, { type: "reasoning.done", id, text: finalText })
        return
      }
      case "assistant.message_delta": {
        const delta = firstText(data.deltaContent, data.delta)
        if (!delta) return
        if (!subagent && !this.running) this.beginTurn()
        this.flushReasoning(stream, subagent)
        const id = pickString(data, ["messageId"]) ?? stream.textId ?? this.nextId("m")
        if (stream.textId && stream.textId !== id) this.flushText(stream, subagent)
        stream.textId = id
        stream.text += delta
        this.emitFor(subagent, { type: "text.delta", id, delta })
        return
      }
      case "assistant.message": {
        const reasoningText = typeof data.reasoningText === "string" ? data.reasoningText : ""
        const content = typeof data.content === "string" ? data.content : ""
        if (!subagent && !this.running && (content || reasoningText)) this.beginTurn()

        if (reasoningText) {
          if (stream.reasoningId) {
            const rid = stream.reasoningId
            stream.reasoningId = undefined
            stream.reasoning = ""
            stream.lastReasoningId = rid
            stream.lastReasoning = reasoningText
            this.emitFor(subagent, { type: "reasoning.done", id: rid, text: reasoningText })
          } else if (stream.lastReasoning !== reasoningText) {
            const rid = this.nextId("r")
            stream.lastReasoningId = rid
            stream.lastReasoning = reasoningText
            this.emitFor(subagent, { type: "reasoning.done", id: rid, text: reasoningText })
          }
        } else {
          this.flushReasoning(stream, subagent)
        }

        const id = pickString(data, ["messageId"]) ?? stream.textId ?? this.nextId("m")
        const finalText = content || stream.text
        stream.textId = undefined
        stream.text = ""
        if (finalText) {
          stream.lastText = finalText
          this.emitFor(subagent, { type: "text.done", id, text: finalText })
        }
        return
      }
      case "assistant.usage": {
        if (subagent) return
        const totalInput = finiteNumber(data.inputTokens) ?? 0
        const cacheRead = finiteNumber(data.cacheReadTokens) ?? 0
        const cacheWrite = finiteNumber(data.cacheWriteTokens) ?? 0
        const context: TokenUsageInfo = {
          input: Math.max(0, totalInput - cacheRead - cacheWrite),
          output: finiteNumber(data.outputTokens) ?? 0,
          reasoning: finiteNumber(data.reasoningTokens) ?? 0,
          cache: { read: cacheRead, write: cacheWrite },
        }
        const limit = positiveNumber(data.maxPromptTokens) ?? positiveNumber(data.tokenLimit) ?? this.contextWindow
        this.host.emit({
          type: "usage",
          context,
          ...(limit !== undefined ? { contextWindow: limit } : {}),
        })
        return
      }
      case "session.usage_info": {
        if (subagent) return
        const limit = positiveNumber(data.tokenLimit)
        if (limit !== undefined) {
          this.contextWindow = limit
          this.host.emit({ type: "usage", contextWindow: limit })
        }
        return
      }
      case "tool.execution_start":
        this.handleToolStart(data, subagent)
        return
      case "tool.shell_output":
      case "tool.execution_partial_result":
        this.handleToolOutput(data, subagent)
        return
      case "tool.execution_complete":
        this.handleToolComplete(data, subagent)
        return
      case "session.compaction_start":
        if (subagent || this.manualCompacting) return
        this.autoCompacting = true
        this.host.emit({ type: "compaction", status: "started", auto: true })
        return
      case "session.compaction_complete": {
        if (subagent || this.manualCompacting) return
        const wasAuto = this.autoCompacting
        this.autoCompacting = false
        const failed = data.success === false
        const applied = data.success === true && (data.outcome === undefined || data.outcome === "applied")
        if (!failed && !applied && !wasAuto) return
        if (!wasAuto) this.host.emit({ type: "compaction", status: "started", auto: true })
        const summary = failed ? pickString(data, ["error", "summary"]) : pickString(data, ["summaryContent", "summary"])
        this.host.emit({ type: "compaction", status: failed ? "failed" : "completed", ...(summary ? { summary } : {}) })
        return
      }
      case "session.title_changed": {
        if (subagent) return
        const title = pickString(data, ["title"])
        if (title) this.host.emit({ type: "title", title })
        return
      }
      case "session.todos_changed":
        if (!subagent) void this.refreshTodos()
        return
      case "session.error": {
        if (subagent) return
        const msg = pickString(data, ["message"]) ?? pickString(asRecord(data.error), ["message"]) ?? "Copilot error"
        const errorType = pickString(data, ["errorType", "type"]) ?? "harness"
        if (data.willRetry === true) {
          this.host.emit({ type: "notice", level: "warning", text: `Retrying: ${msg}` })
          return
        }
        if (errorType === "hook") {
          this.host.emit({ type: "notice", level: "warning", text: msg })
          return
        }
        this.turnError = { type: errorType, message: msg }
        if (isLostSessionError(msg)) this.restartAfterError = true
        return
      }
      case "abort":
        if (!subagent) this.aborted = true
        return
      case "session.idle": {
        if (subagent || data.mode === "autopilot" || this.manualCompacting || !this.running) return
        if (this.interrupting || this.aborted || data.aborted === true) {
          this.finishTurn({ outcome: "interrupted" })
        } else if (this.turnError) {
          this.finishTurn({ outcome: "failed", error: this.turnError })
        } else {
          this.finishTurn({ outcome: "succeeded" })
        }
        return
      }
    }
  }

  // ── Permissions & Elicitations ───────────────────────────────────────────────────────────

  private handlePermissionRequested(data: Record<string, unknown>): void {
    if (data.resolvedByHook === true) return
    const requestId = pickString(data, ["requestId"])
    const rpc = this.rpc
    const sessionId = this.nativeId ?? this.pendingSessionId
    if (!requestId || !rpc || !sessionId) return

    const permissionRequest = isRecord(data.permissionRequest) ? data.permissionRequest : data
    const toolCallId = pickString(permissionRequest, ["toolCallId"]) ?? pickString(data, ["toolCallId"])
    const call = copilotPermissionToolCall(toolCallId ?? requestId, permissionRequest)
    const patches = copilotWritePermissionPatches(permissionRequest)

    void (async () => {
      try {
        const { value: answer, aborted } = await this.withPendingSignal((signal) => this.host.permission(call, signal))
        if (this.closed || this.rpc !== rpc || !rpc.running) return
        if (answer.allow) {
          if (patches.length > 0) {
            if (toolCallId) {
              this.writePatchesByToolId.set(toolCallId, patches)
            } else {
              this.writePatchesByPath.set(path.resolve(this.input.directory, patches[0]!.filePath), patches)
            }
          }
          await rpc.request("session.permissions.handlePendingPermissionRequest", {
            sessionId,
            requestId,
            result: { kind: "approve-once", approvedInteractively: true },
          })
        } else {
          await rpc.request("session.permissions.handlePendingPermissionRequest", {
            sessionId,
            requestId,
            result: { kind: "reject", feedback: answer.message },
          })
          if (answer.interrupt && !aborted) void this.interrupt()
        }
      } catch (error) {
        if (!this.closed) this.host.log("copilot permission handling failed", { error: errorMessage(error) })
      }
    })()
  }

  private handleElicitationRequested(data: Record<string, unknown>): void {
    const requestId = pickString(data, ["requestId"])
    const rpc = this.rpc
    const sessionId = this.nativeId ?? this.pendingSessionId
    if (!requestId || !rpc || !sessionId) return

    const url = pickString(data, ["url"])
    const elicitation: Elicitation = {
      server: pickString(data, ["elicitationSource", "serverName"]) ?? "Copilot",
      message: pickString(data, ["message"]) ?? "Input requested",
      ...(url ? { url } : {}),
      ...(data.requestedSchema !== undefined ? { schema: data.requestedSchema } : {}),
    }
    const form = elicitationForm(elicitation)

    void (async () => {
      try {
        let result: ReturnType<typeof elicitationResult> = { action: "decline" }
        if (form.fields.length > 0) {
          const { value: answers, aborted } = await this.withPendingSignal((signal) => this.host.question(form, signal))
          if (this.closed || this.rpc !== rpc || !rpc.running) return
          result = elicitationResult(elicitation, aborted ? undefined : answers)
        }
        await rpc.request("session.ui.handlePendingElicitation", { sessionId, requestId, result })
      } catch (error) {
        if (!this.closed) this.host.log("copilot elicitation handling failed", { error: errorMessage(error) })
      }
    })()
  }

  // ── Tool & Subagent Helpers ──────────────────────────────────────────────────────────────

  private handleToolStart(data: Record<string, unknown>, subagent?: SubagentStream): void {
    const toolCallId = pickString(data, ["toolCallId"])
    if (!toolCallId) return
    if (isReportIntentTool(pickString(data, ["toolName"]))) {
      this.hiddenTools.add(toolCallId)
      return
    }
    if (!subagent && !this.running) this.beginTurn()
    const stream = subagent ?? this.root
    this.flushReasoning(stream, subagent)
    this.flushText(stream, subagent)

    const call = toolCallFromEvent(toolCallId, data)
    const background = asRecord(data.arguments).mode === "background"
    stream.tools.set(toolCallId, { call, liveOutput: "", background })
    this.emitFor(subagent, { type: "tool.started", call })

    if (!subagent && call.name === "task" && !this.subagents.has(toolCallId)) {
      this.subagents.set(toolCallId, { ...createStream(), id: toolCallId, running: true, background })
      const title = pickString(call.input, ["description"])
      const prompt = pickString(call.input, ["prompt"])
      const model = pickString(call.input, ["model"])
      this.host.emit({
        type: "subagent.started",
        id: toolCallId,
        toolCallId,
        agent: pickString(call.input, ["subagent_type"]) ?? "Copilot",
        ...(title ? { title } : {}),
        ...(prompt ? { prompt } : {}),
        ...(model ? { model } : {}),
      })
    }
  }

  private handleToolOutput(data: Record<string, unknown>, subagent?: SubagentStream): void {
    const toolCallId = pickString(data, ["toolCallId"])
    if (!toolCallId || this.hiddenTools.has(toolCallId)) return
    const chunk = firstText(data.text, data.output, data.delta, data.partialOutput)
    if (!chunk) return

    const owner = this.findToolOwner(toolCallId, subagent)
    if (!owner) return
    owner.tracked.liveOutput = appendTail(owner.tracked.liveOutput, chunk, MAX_LIVE_OUTPUT)
    this.scheduleOutputUpdate(toolCallId, owner.tracked, owner.subagent)
  }

  private handleToolComplete(data: Record<string, unknown>, subagent?: SubagentStream): void {
    const toolCallId = pickString(data, ["toolCallId"])
    if (!toolCallId || this.hiddenTools.delete(toolCallId)) return

    const owner = this.findToolOwner(toolCallId, subagent)
    const targetSub = owner?.subagent ?? subagent
    const stream = targetSub ?? this.root
    let tracked = owner?.tracked

    if (!tracked) {
      if (isReportIntentTool(pickString(data, ["toolName"]))) return
      const call = toolCallFromEvent(toolCallId, data)
      tracked = { call, liveOutput: "", background: false }
      this.emitFor(targetSub, { type: "tool.started", call })
    }

    this.cancelOutputUpdate(toolCallId, targetSub)
    stream.tools.delete(toolCallId)

    let patches = this.writePatchesByToolId.get(toolCallId)
    if (patches) {
      this.writePatchesByToolId.delete(toolCallId)
    } else if (tracked.call.name === "edit" || tracked.call.name === "apply_patch" || tracked.call.name === "write") {
      const toolPath = pickString(tracked.call.input, ["path"])
      if (toolPath) {
        const resolved = path.resolve(this.input.directory, toolPath)
        patches = this.writePatchesByPath.get(resolved)
        if (patches) this.writePatchesByPath.delete(resolved)
      }
    }

    const result = copilotToolResult(data, {
      ...(tracked.liveOutput ? { liveOutput: tracked.liveOutput } : {}),
      ...(patches?.length ? { patches } : {}),
    })

    const answers = this.questionAnswers.get(toolCallId)
    if (answers) this.questionAnswers.delete(toolCallId)
    const metadata = result.metadata || answers ? { ...(result.metadata ?? {}), ...(answers ? { answers } : {}) } : undefined
    const backfillPath =
      (tracked.call.name === "edit" || tracked.call.name === "apply_patch" || tracked.call.name === "write") &&
      !pickString(tracked.call.input, ["path"])
        ? (copilotResultFilePaths(data)[0] ?? patches?.[0]?.filePath)
        : undefined

    this.emitFor(targetSub, {
      type: "tool.done",
      id: toolCallId,
      output: result.output,
      ...(result.error !== undefined ? { error: result.error } : {}),
      ...(metadata ? { metadata } : {}),
      ...(backfillPath ? { input: { path: backfillPath } } : {}),
    })

    if (!targetSub && tracked.call.name === "task") {
      const child = this.subagents.get(toolCallId)
      if (child && child.running && (!child.background || data.success === false)) {
        const summary = result.output || child.lastText || undefined
        this.finishSubagent(child, {
          outcome: result.error ? "failed" : "succeeded",
          ...(summary ? { summary } : {}),
          ...(result.error ? { error: result.error } : {}),
        })
      }
    }
  }

  private handleSubagentStarted(data: Record<string, unknown>, agentId?: string): void {
    const toolCallId = pickString(data, ["toolCallId"])
    const subId = toolCallId ?? agentId
    if (!subId) return
    if (agentId) this.taskByAgent.set(agentId, subId)

    const existing = this.subagents.get(subId)
    const title = pickString(data, ["agentDescription", "description"])
    const agent = pickString(data, ["agentDisplayName", "agentName"])
    const model = pickString(data, ["model"])
    if (existing) {
      if (agentId) existing.agentId = agentId
      if (model || title || agent) {
        this.host.emit({
          type: "subagent.updated",
          id: subId,
          ...(title ? { title } : {}),
          ...(agent ? { agent } : {}),
          ...(model ? { model } : {}),
        })
      }
      return
    }

    this.subagents.set(subId, { ...createStream(), id: subId, running: true, background: false, ...(agentId ? { agentId } : {}) })
    this.host.emit({
      type: "subagent.started",
      id: subId,
      ...(toolCallId ? { toolCallId } : {}),
      agent: agent ?? "Copilot",
      ...(title ? { title } : {}),
      ...(model ? { model } : {}),
    })
  }

  private handleSubagentEnded(failed: boolean, data: Record<string, unknown>, agentId?: string): void {
    const byAgent = agentId ? this.taskByAgent.get(agentId) : undefined
    const toolCallId = pickString(data, ["toolCallId"])
    const subId =
      byAgent && this.subagents.has(byAgent) ? byAgent : toolCallId && this.subagents.has(toolCallId) ? toolCallId : undefined
    if (agentId) this.taskByAgent.delete(agentId)
    if (!subId) return
    const child = this.subagents.get(subId)
    if (!child || !child.running) return
    const error = pickString(data, ["error"])
    const summary = pickString(data, ["summary", "result"]) ?? (child.lastText || undefined)
    this.finishSubagent(child, {
      outcome: failed ? "failed" : "succeeded",
      ...(summary ? { summary } : {}),
      ...(error ? { error } : {}),
    })
  }

  private finishSubagent(
    child: SubagentStream,
    result: { readonly outcome: "succeeded" | "failed" | "interrupted"; readonly summary?: string; readonly error?: string },
  ): void {
    if (!child.running) return
    child.running = false
    this.subagents.delete(child.id)
    if (child.agentId) this.taskByAgent.delete(child.agentId)
    this.flushReasoning(child, child)
    this.flushText(child, child)
    for (const [id] of child.tools) {
      this.cancelOutputUpdate(id, child)
      this.emitFor(child, {
        type: "tool.done",
        id,
        output: "",
        ...(result.outcome === "interrupted" ? { error: "Interrupted" } : {}),
      })
    }
    child.tools.clear()
    this.host.emit({
      type: "subagent.done",
      id: child.id,
      outcome: result.outcome,
      ...(result.summary ? { summary: result.summary } : {}),
      ...(result.error ? { error: result.error } : {}),
    })
  }

  private finishAllSubagents(): void {
    for (const child of [...this.subagents.values()]) {
      if (child.running) this.finishSubagent(child, { outcome: "interrupted" })
    }
  }

  private resolveSubagent(agentId?: string, parentToolCallId?: string): SubagentStream | undefined {
    const byAgent = agentId ? this.taskByAgent.get(agentId) : undefined
    if (byAgent) return this.subagents.get(byAgent)
    return parentToolCallId ? this.subagents.get(parentToolCallId) : undefined
  }

  private findToolOwner(
    toolCallId: string,
    hint?: SubagentStream,
  ): { readonly tracked: TrackedTool; readonly subagent?: SubagentStream } | undefined {
    const hinted = hint?.tools.get(toolCallId)
    if (hinted) return { tracked: hinted, subagent: hint }
    const rootTool = this.root.tools.get(toolCallId)
    if (rootTool) return { tracked: rootTool }
    for (const child of this.subagents.values()) {
      const childTool = child.tools.get(toolCallId)
      if (childTool) return { tracked: childTool, subagent: child }
    }
    return undefined
  }

  // ── Streaming & Turn Completion ──────────────────────────────────────────────────────────

  private beginTurn(promptId?: string): void {
    this.running = true
    this.interrupting = false
    this.aborted = false
    this.turnError = undefined
    this.host.emit({ type: "turn.started", ...(promptId ? { promptId } : {}) })
  }

  private emitFor(subagent: SubagentStream | undefined, event: DriverEvent): void {
    this.host.emit(subagent ? { type: "subagent.event", id: subagent.id, event } : event)
  }

  private flushText(stream: StreamState, subagent?: SubagentStream): void {
    if (!stream.textId) return
    const { textId: id, text } = stream
    stream.textId = undefined
    stream.text = ""
    if (text) {
      stream.lastText = text
      this.emitFor(subagent, { type: "text.done", id, text })
    }
  }

  private flushReasoning(stream: StreamState, subagent?: SubagentStream): void {
    if (!stream.reasoningId) return
    const { reasoningId: id, reasoning: text } = stream
    stream.reasoningId = undefined
    stream.reasoning = ""
    if (text) {
      stream.lastReasoningId = id
      stream.lastReasoning = text
      this.emitFor(subagent, { type: "reasoning.done", id, text })
    }
  }

  private outputKey(toolCallId: string, subagent?: SubagentStream): string {
    return subagent ? `${subagent.id}:${toolCallId}` : toolCallId
  }

  private scheduleOutputUpdate(toolCallId: string, tracked: TrackedTool, subagent?: SubagentStream): void {
    const key = this.outputKey(toolCallId, subagent)
    const now = Date.now()
    const entry = this.outputUpdates.get(key)
    const send = () => {
      const current = this.outputUpdates.get(key)
      if (current) {
        current.timer = undefined
        current.last = Date.now()
      }
      this.emitFor(subagent, { type: "tool.updated", id: toolCallId, metadata: { output: tracked.liveOutput } })
    }
    if (!entry || now - entry.last >= OUTPUT_THROTTLE_MS) {
      if (entry?.timer) clearTimeout(entry.timer)
      this.outputUpdates.set(key, { last: now })
      send()
      return
    }
    if (!entry.timer) entry.timer = setTimeout(send, OUTPUT_THROTTLE_MS - (now - entry.last))
  }

  private cancelOutputUpdate(toolCallId: string, subagent?: SubagentStream): void {
    const key = this.outputKey(toolCallId, subagent)
    const entry = this.outputUpdates.get(key)
    if (entry?.timer) clearTimeout(entry.timer)
    this.outputUpdates.delete(key)
  }

  private finishTurn(result: {
    readonly outcome: "succeeded" | "failed" | "interrupted"
    readonly error?: { readonly type: string; readonly message: string }
  }): void {
    if (!this.running) return
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    this.running = false
    this.interrupting = false
    this.aborted = false
    this.turnError = undefined
    this.autoCompacting = false

    this.flushReasoning(this.root)
    this.flushText(this.root)

    for (const [id, tracked] of this.root.tools) {
      this.cancelOutputUpdate(id)
      this.host.emit({
        type: "tool.done",
        id,
        output: tracked.liveOutput,
        ...(result.outcome === "interrupted" ? { error: "Interrupted" } : {}),
      })
    }
    this.root.tools.clear()
    this.hiddenTools.clear()
    this.writePatchesByToolId.clear()
    this.writePatchesByPath.clear()
    this.questionAnswers.clear()
    if (this.plan) {
      const { id, todos } = this.plan
      this.plan = undefined
      this.host.emit({ type: "tool.done", id, output: `${todos.length} todos`, input: { todos } })
    }

    this.host.emit({ type: "turn.completed", outcome: result.outcome, ...(result.error ? { error: result.error } : {}) })

    if (this.restartAfterError) {
      this.restartAfterError = false
      this.nativeId = undefined
      void this.stop()
    }
  }

  private async refreshTodos(): Promise<void> {
    const rpc = this.rpc
    const sessionId = this.nativeId ?? this.pendingSessionId
    if (!rpc?.running || !sessionId || this.closed) return
    const res = await rpc.request<unknown>("session.plan.readSqlTodos", { sessionId }, COMMANDS_TIMEOUT_MS).catch(() => undefined)
    if (!res || this.closed || this.rpc !== rpc || !this.running) return
    const todos = listOf(res, "rows")
      .map(asRecord)
      .map((row) => ({
        content: pickString(row, ["title", "description", "id"]) ?? "",
        status: normalizeTodoStatus(pickString(row, ["status"])),
      }))
      .filter((todo) => todo.content.length > 0)
    if (todos.length === 0 && !this.plan) return
    if (!this.plan) {
      const id = this.nextId("plan")
      this.plan = { id, todos }
      this.host.emit({
        type: "tool.started",
        call: { id, name: "todowrite", input: { todos }, native: { name: "todowrite", input: { todos } } },
      })
    } else {
      this.plan.todos = todos
      this.host.emit({ type: "tool.updated", id: this.plan.id, input: { todos } })
    }
  }

  private nextId(prefix: string): string {
    return `${prefix}_${++this.sequence}`
  }
}

function normalizeTodoStatus(raw: string | undefined): string {
  switch (raw?.toLowerCase()) {
    case "done":
    case "completed":
      return "completed"
    case "in_progress":
    case "in-progress":
    case "inprogress":
      return "in_progress"
    case "cancelled":
    case "canceled":
    case "blocked":
      return "cancelled"
    default:
      return "pending"
  }
}

// ── Commands & Skills ────────────────────────────────────────────────────────────────────────

function collectCommands(commandsRaw: unknown, skillsRaw: unknown, directory: string, home?: string): CommandInfo[] {
  const sources = standardSkillSources({
    directory,
    projectDirs: PROJECT_SKILL_DIRS,
    harnessDirs: HARNESS_SKILL_DIRS,
    ...(home ? { home } : {}),
  })
  const diskOrigins = discoverSkillOrigins(sources)
  const byName = new Map<string, CommandInfo>()

  for (const item of listOf(skillsRaw, "skills")) {
    const s = asRecord(item)
    if (s.enabled === false || s.userInvocable === false) continue
    const name = pickString(s, ["name"])
    if (!name) continue
    const description = pickString(s, ["description"])
    const skillPath = pickString(s, ["path"])
    const origin: SkillOrigin | undefined =
      (skillPath ? classifySkillPath(skillPath, { directory, ...(home ? { home } : {}) }) : undefined) ??
      diskOrigins.get(name) ??
      (s.source === "builtin" ? "harness" : undefined)
    byName.set(name, {
      name,
      ...(description ? { description } : {}),
      skill: true,
      source: "skill",
      ...(origin ? { skillOrigin: origin } : {}),
    })
  }

  for (const item of listOf(commandsRaw, "commands")) {
    const c = asRecord(item)
    const name = pickString(c, ["name", "command"])?.replace(/^\//, "")
    if (!name || name === "autopilot" || byName.has(name)) continue
    const description = pickString(c, ["description"])
    const hint = pickString(asRecord(c.input), ["hint"]) ?? pickString(c, ["hint", "argumentHint"])
    const origin = diskOrigins.get(name)
    const isSkill = origin !== undefined || c.source === "skill" || c.skill === true
    const source = isSkill ? "skill" : c.source === "mcp" ? "mcp" : "harness"
    byName.set(name, {
      name,
      ...(description ? { description } : {}),
      ...(hint ? { hint } : {}),
      ...(isSkill ? { skill: true } : {}),
      source,
      ...(origin ? { skillOrigin: origin } : {}),
    })
  }

  return [...byName.values()]
}
