// OpenCode through `opencode serve`, its native v2 HTTP + SSE server: one private server process per Mi session,
// authenticated with an ephemeral in-memory `OPENCODE_PASSWORD`. OpenCode keeps its own config, AGENTS.md, skills,
// commands and MCP servers; Mi passes its own MCP servers inline via `OPENCODE_CONFIG_CONTENT` without touching disk.
// Session-scoped rules set `*` to `ask` (leaving internal UI tools `todowrite`/`question` alone) so every tool call
// reaches Mi's rules; Mi replies strictly with `once` or `reject` so OpenCode never stores grants that bypass Mi.
import { randomBytes } from "node:crypto"
import os from "node:os"
import { fileURLToPath } from "node:url"
import {
  createOpenCodeClient,
  isAgentNotFoundError,
  isFormAlreadySettledError,
  isFormNotFoundError,
  isPermissionNotFoundError,
  isUnauthorizedError,
  type CredentialEntry,
  type IntegrationInfo,
  type OpenCodeClient,
  type OpenCodeEvent,
  type OpenCodeModelInfo,
  type OpenCodeProviderInfo as ProviderInfo,
  type OpenCodeSessionInfo as SessionInfo,
  type OpenCodeUsageLimitsInfo as UsageLimitsInfo,
  type PermissionRule,
} from "./opencode-client"
import type {
  CatalogCommandInfo as OpenCodeCommandInfo,
  FormInfo,
  PermissionRequest,
  SessionFormReplyInput,
  SessionMessageInfo,
  SkillInfo,
  TokenUsageInfo,
  ToolContent as ToolContent1,
} from "../types"
import type {
  Access,
  Agent,
  Attachment,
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
import type { McpServer } from "../mcp"
import { BaseDriver, DEFAULT_PROBE_TIMEOUT_MS, asRecord, clampPercent, errorMessage, isRecord, pickString, toolCall, withTimeout } from "./driver-base"
import { classifySkillPath } from "./skill-origin"

export const OPENCODE_SIGN_IN = "OpenCode has no connected providers or models. Run `opencode auth login` to connect a provider."

const OPENCODE_USERNAME = "opencode"
const SERVER_START_TIMEOUT_MS = 15_000
const SERVER_INFO_TIMEOUT_MS = 5_000
const SSE_READY_TIMEOUT_MS = 2_000
const CATALOG_POLL_MS = 250
const CATALOG_SETTLE_TIMEOUT_MS = 5_000
const INTERRUPT_TIMEOUT_MS = 10_000
const INTERRUPT_SETTLE_MS = 5_000
const CLOSE_GRACE_MS = 2_000
const MAX_STDERR_BYTES = 64 * 1024
const INSTRUCTIONS_KEY = "mi-agent"
const DECLINED = "The user declined this request."

export interface OpenCodeConnection {
  readonly url: string
  readonly password: string
  readonly client: OpenCodeClient
  readonly running: boolean
  readonly exited: Promise<{ readonly code: number | null; readonly stderr: string }>
  close(): Promise<void>
}

export interface OpenCodeConnectOptions {
  readonly executable: string
  readonly directory: string
  readonly mcpServers?: ReadonlyArray<McpServer>
  readonly env?: Record<string, string | undefined>
}

/** How the driver starts OpenCode: the `opencode` on PATH, unless a test says otherwise. */
export interface OpenCodeRuntime {
  readonly executable: () => string | undefined
  /** Starts or connects to an OpenCode v2 server; tests override this. */
  readonly connect?: (options: OpenCodeConnectOptions) => Promise<OpenCodeConnection>
  /** Override catalog settle poll interval (ms); tests use a small value. */
  readonly catalogPollMs?: number
  /** Override catalog settle timeout (ms); tests use a small value. */
  readonly catalogTimeoutMs?: number
  /** Override post-interrupt settle wait (ms); tests use a small value. */
  readonly interruptSettleMs?: number
  /** Override SSE initial connection wait (ms); tests use a small value. */
  readonly sseReadyMs?: number
}

const RUNTIME: OpenCodeRuntime = { executable: () => Bun.which("opencode") ?? undefined }

export class OpenCodeDriver extends BaseDriver<OpenCodeRuntime> {
  readonly id = "opencode"
  readonly name = "OpenCode"
  readonly binary = "opencode"
  override readonly capabilities = { rewind: true, forkAt: true } as const

  constructor(runtime: OpenCodeRuntime = RUNTIME) {
    super(runtime)
  }

  protected override async probe(executable: string): Promise<HarnessStatus> {
    const directory = os.homedir()
    return this.withServer(executable, directory, async (conn) => {
      const info = await withTimeout(conn.client.server.info(), SERVER_INFO_TIMEOUT_MS, "Timed out waiting for OpenCode server")
      const rawModels = await loadSettledModels(conn.client, directory, {
        pollMs: this.runtime.catalogPollMs ?? CATALOG_POLL_MS,
        timeoutMs: this.runtime.catalogTimeoutMs ?? CATALOG_SETTLE_TIMEOUT_MS,
      })
      const [providersRes, integrationsRes, credentialsRes, defaultRes, commandsRes, skillsRes, limitsRes] = await Promise.all([
        withTimeout(conn.client.provider.list({ location: { directory } }), DEFAULT_PROBE_TIMEOUT_MS, "Timed out listing providers").catch(() => undefined),
        withTimeout(conn.client.integration.list({ location: { directory } }), DEFAULT_PROBE_TIMEOUT_MS, "Timed out listing integrations").catch(() => undefined),
        withTimeout(conn.client.credential.list(), DEFAULT_PROBE_TIMEOUT_MS, "Timed out listing credentials").catch(() => undefined),
        withTimeout(conn.client.model.default({ location: { directory } }), DEFAULT_PROBE_TIMEOUT_MS, "Timed out reading default model").catch(() => undefined),
        withTimeout(conn.client.command.list({ location: { directory } }), DEFAULT_PROBE_TIMEOUT_MS, "Timed out listing commands").catch(() => undefined),
        withTimeout(conn.client.skill.list({ location: { directory } }), DEFAULT_PROBE_TIMEOUT_MS, "Timed out listing skills").catch(() => undefined),
        withTimeout(conn.client.usage.limits({ location: { directory } }), 5_000, "Timed out reading usage limits").catch(() => undefined),
      ])
      const providers = providersRes?.data ?? []
      const models = mapModels(rawModels, providers)
      const commands = mapCommands(commandsRes?.data ?? [], skillsRes?.data ?? [], directory)
      const limits = mapUsageLimits(limitsRes?.data ?? null)
      const now = Date.now()
      const unhealthy = findUnhealthyProviders(providers, integrationsRes?.data ?? [], credentialsRes ?? [], now)
      const defaultRef = defaultRes?.data ? `${defaultRes.data.providerID}/${defaultRes.data.id}` : undefined
      const defaultRefAvailable = defaultRef && models.some((item) => item.id === defaultRef) ? defaultRef : undefined
      const defaultProviderId = defaultRefAvailable ? parseOpenCodeModel(defaultRefAvailable)?.providerID : undefined
      const defaultIssue = defaultProviderId ? unhealthy.get(defaultProviderId) : undefined
      const healthyModel = models.find((item) => {
        const providerID = parseOpenCodeModel(item.id)?.providerID
        return !providerID || !unhealthy.has(providerID)
      })
      const allNonRefreshable =
        models.length > 0 &&
        !healthyModel &&
        models.every((item) => {
          const providerID = parseOpenCodeModel(item.id)?.providerID
          const issue = providerID ? unhealthy.get(providerID) : undefined
          return Boolean(issue && !issue.refreshable)
        })
      if (models.length === 0 || allNonRefreshable) {
        return {
          installed: true,
          ...(info.version ? { version: info.version } : {}),
          signedIn: false,
          models: [],
          ...(commands.length ? { commands } : {}),
          ...(limits.length ? { limits } : {}),
          problem:
            models.length === 0
              ? OPENCODE_SIGN_IN
              : "OpenCode's connected provider credentials have expired or need re-authentication. Run `opencode auth login`.",
          checkedAt: now,
        } satisfies HarnessStatus
      }
      const defaultModel =
        defaultRefAvailable && !defaultIssue ? defaultRefAvailable : (healthyModel?.id ?? defaultRefAvailable ?? models[0]?.id)
      const warning = defaultIssue
        ? `OpenCode's default provider (${defaultIssue.name}) ${defaultIssue.reason === "needs_auth" ? "needs re-authentication" : "has expired credentials"}${defaultIssue.message ? ` (${defaultIssue.message})` : ""}. ${healthyModel ? "Using a model from another provider, or run" : "Run"} \`opencode auth login\`.`
        : !healthyModel
          ? "OpenCode's active provider credentials have expired and may need re-authentication. Run `opencode auth login` if requests fail."
          : undefined
      return {
        installed: true,
        ...(info.version ? { version: info.version } : {}),
        signedIn: true,
        models,
        ...(defaultModel ? { defaultModel } : {}),
        ...(commands.length ? { commands } : {}),
        ...(limits.length ? { limits } : {}),
        ...(warning ? { warning } : {}),
        checkedAt: now,
      } satisfies HarnessStatus
    })
  }

  protected override problemOf(error: unknown): string {
    if (isUnauthorizedError(error) || /\bunauthorized\b/i.test(errorMessage(error))) {
      return "OpenCode server rejected authentication."
    }
    return super.problemOf(error)
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new OpenCodeSession(input, host, this.runtime)
  }

  async fork(input: { readonly directory: string; readonly id: string; readonly upTo?: string }): Promise<string> {
    const executable = this.requireExecutable()
    return this.withServer(executable, input.directory, async (conn) => {
      const before = input.upTo ? await messageAfter(conn.client, input.id, input.upTo, "fork") : undefined
      const forked = await withTimeout(
        conn.client.session.fork({ sessionID: input.id, ...(before ? { before } : {}) }),
        DEFAULT_PROBE_TIMEOUT_MS,
        "Timed out forking OpenCode session",
      )
      return forked.id
    })
  }

  async listNative(input: { readonly directory?: string; readonly limit: number }): Promise<NativeSession[]> {
    const executable = this.runtime.executable()
    if (!executable) return []
    return this.withServer(executable, input.directory ?? os.homedir(), async (conn) => {
      const page = await withTimeout(
        conn.client.session.list({
          limit: input.limit,
          order: "desc",
          parentID: null,
          ...(input.directory ? { directory: input.directory } : {}),
        }),
        DEFAULT_PROBE_TIMEOUT_MS,
        "Timed out listing OpenCode sessions",
      )
      return page.data.map(nativeSession)
    })
  }

  async readNative(input: { readonly directory: string; readonly id: string }): Promise<NativeMessage[]> {
    const executable = this.requireExecutable()
    return this.withServer(executable, input.directory, async (conn) => {
      const messages = await listAllMessages(conn.client, input.id)
      return nativeMessages(messages)
    })
  }

  private requireExecutable(): string {
    const executable = this.runtime.executable()
    if (!executable) throw new Error("OpenCode is not installed: `opencode` was not found on PATH")
    return executable
  }

  private async withServer<T>(executable: string, directory: string, run: (conn: OpenCodeConnection) => Promise<T>): Promise<T> {
    const conn = await connectServer(this.runtime, { executable, directory })
    try {
      return await run(conn)
    } finally {
      await conn.close()
    }
  }
}

// ── Session ──────────────────────────────────────────────────────────────────────────────────

interface ActiveTool {
  readonly id: string
  readonly name: string
  input: Record<string, unknown>
  started: boolean
}

interface SubagentState {
  readonly id: string
  running: boolean
  toolCallId?: string
  readonly tools: Map<string, ActiveTool>
}

class OpenCodeSession implements DriverSession {
  nativeId: string | undefined
  private conn: OpenCodeConnection | undefined
  private ready: Promise<void> | undefined
  private sseAbort: AbortController | undefined
  private running = false
  private interrupting = false
  private compacting = false
  private closed = false
  private model: string
  private variant: string | undefined
  private agent: Agent
  private resumeAt: string | undefined
  private lastMessageId: string | undefined
  private activeStepModel: string | undefined
  private interruptTimer: ReturnType<typeof setTimeout> | undefined
  private readonly steered = new Set<string>()
  private readonly tools = new Map<string, ActiveTool>()
  private readonly subagents = new Map<string, SubagentState>()
  private readonly contextWindows = new Map<string, number>()
  private readonly pendingPermissions = new Map<string, AbortController>()
  private readonly pendingForms = new Map<string, AbortController>()
  private syncedModelKey: string | undefined
  private syncedAgent: Agent | undefined
  /** True when OpenCode's `plan` agent is disabled/missing; Mi enforces read-only rules on `build`. */
  private planDisabled = false
  private planNoticeEmitted = false
  private planAvailable: boolean | undefined
  private lastPrompt: { readonly prompt: Prompt; readonly files: ReturnType<typeof promptFiles>; retriedPlanFallback?: boolean } | undefined

  constructor(
    private readonly input: StartInput,
    private readonly host: DriverHost,
    private readonly runtime: OpenCodeRuntime,
  ) {
    this.nativeId = input.resume
    this.resumeAt = input.resumeAt
    this.model = input.model
    this.variant = input.variant
    this.agent = input.agent
  }

  get planFallback(): boolean {
    return this.agent === "plan" && this.planDisabled
  }

  async prompt(prompt: Prompt) {
    if (this.closed) throw new Error("Session is closed")
    await this.ensure()
    if (this.closed || !this.conn || !this.nativeId) throw new Error("Session is closed")
    const files = promptFiles(prompt.files)
    if (this.running && (await this.steer(prompt, files))) return
    if (this.closed || !this.conn || !this.nativeId) throw new Error("Session is closed")
    await this.syncSessionSettings()
    if (this.closed || !this.conn || !this.nativeId) throw new Error("Session is closed")
    if (this.running && (await this.steer(prompt, files))) return
    if (this.closed || !this.conn || !this.nativeId) throw new Error("Session is closed")
    this.running = true
    this.interrupting = false
    this.compacting = false
    this.lastMessageId = undefined
    this.lastPrompt = { prompt, files }
    this.host.emit({ type: "turn.started", promptId: prompt.id })
    try {
      await this.conn.client.session.prompt({
        sessionID: this.nativeId,
        id: prompt.id,
        text: prompt.text,
        ...(files.length ? { files } : {}),
      })
    } catch (error) {
      if (this.agent === "plan" && this.lastPrompt && !this.lastPrompt.retriedPlanFallback && isPlanAgentMissing(error)) {
        await this.recoverDisabledPlanPrompt()
        return
      }
      this.finishTurn({ outcome: "failed", error: { type: "harness", message: errorMessage(error) } })
    }
  }

  private async steer(prompt: Prompt, files: ReturnType<typeof promptFiles>): Promise<boolean> {
    if (!this.conn || !this.nativeId) return false
    this.steered.add(prompt.id)
    try {
      await this.conn.client.session.prompt({
        sessionID: this.nativeId,
        id: prompt.id,
        text: prompt.text,
        ...(files.length ? { files } : {}),
        delivery: "steer",
      })
      return true
    } catch (error) {
      this.steered.delete(prompt.id)
      if (this.running) {
        this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
        throw error
      }
      return false
    }
  }

  async compact(id: string) {
    if (this.closed) throw new Error("Session is closed")
    await this.ensure()
    if (this.closed || !this.conn || !this.nativeId) throw new Error("Session is closed")
    await this.syncSessionSettings()
    if (this.closed || !this.conn || !this.nativeId) throw new Error("Session is closed")
    this.running = true
    this.interrupting = false
    this.compacting = true
    this.lastMessageId = undefined
    this.host.emit({ type: "turn.started", promptId: id })
    this.host.emit({ type: "compaction", status: "started" })
    try {
      await this.conn.client.session.compact({ sessionID: this.nativeId, id })
    } catch (error) {
      this.compacting = false
      this.host.emit({ type: "compaction", status: "failed", summary: errorMessage(error) })
      this.finishTurn({ outcome: "failed", error: { type: "harness", message: errorMessage(error) } })
    }
  }

  async interrupt() {
    const conn = this.conn
    const sessionID = this.nativeId
    if (!this.running || !conn || !sessionID) return
    this.interrupting = true
    this.abortPending()
    const stillInterrupting = () => this.conn === conn && this.running && this.interrupting
    try {
      await withTimeout(conn.client.session.interrupt({ sessionID }), INTERRUPT_TIMEOUT_MS, "Timed out interrupting OpenCode")
      if (!stillInterrupting()) return
      clearTimeout(this.interruptTimer)
      this.interruptTimer = setTimeout(() => {
        if (!stillInterrupting()) return
        this.host.log("opencode did not finish turn after interrupt")
        this.finishTurn({ outcome: "interrupted" })
      }, this.runtime.interruptSettleMs ?? INTERRUPT_SETTLE_MS)
    } catch (error) {
      if (!stillInterrupting()) return
      this.host.log("opencode interrupt failed", { error: errorMessage(error) })
      this.finishTurn({ outcome: "interrupted" })
    }
  }

  async stopSubagent(id: string) {
    const child = this.subagents.get(id)
    if (!child?.running || !this.conn) return
    await this.conn.client.session.interrupt({ sessionID: id }).catch(() => {})
  }

  async configure(input: { readonly model?: string; readonly variant?: string; readonly agent?: Agent; readonly access?: Access }) {
    if (input.model !== undefined) this.model = input.model
    if (input.variant !== undefined) this.variant = input.variant || undefined
    if (input.agent !== undefined) this.agent = input.agent
    if (this.conn && this.nativeId) await this.syncSessionSettings()
  }

  async close() {
    this.closed = true
    await this.stop()
  }

  // ── Connection & Setup ───────────────────────────────────────────────────────────────────

  private ensure(): Promise<void> {
    if (this.conn?.running && this.ready) return this.ready
    this.ready = this.open().catch(async (error) => {
      await this.stop()
      throw error
    })
    return this.ready
  }

  private async open() {
    const executable = this.runtime.executable()
    if (!executable) throw new Error("OpenCode is not installed: `opencode` was not found on PATH")
    const conn = await connectServer(this.runtime, {
      executable,
      directory: this.input.directory,
      mcpServers: this.input.mcpServers,
      ...(this.input.env ? { env: { ...process.env, ...this.input.env } } : {}),
    })
    if (this.closed) {
      await conn.close()
      return
    }
    this.conn = conn
    this.watchExit(conn)

    const sseReady = this.startEventStream(conn)
    await withTimeout(sseReady, this.runtime.sseReadyMs ?? SSE_READY_TIMEOUT_MS, "SSE ready").catch(() => {})
    if (this.closed || this.conn !== conn) return

    const permissions = this.sessionPermissions()
    const modelRef = this.modelRef()
    if (this.nativeId) {
      const existing = await conn.client.session.get({ sessionID: this.nativeId })
      await conn.client.session.update({ sessionID: this.nativeId, permissions })
      if (this.resumeAt) {
        await this.rewind(conn.client, this.nativeId, this.resumeAt)
        this.resumeAt = undefined
      }
      this.syncedAgent = (existing.agent as Agent | undefined) ?? undefined
      this.syncedModelKey = existing.model ? modelRefKey(existing.model) : undefined
      await this.syncSessionSettings()
    } else {
      let created: SessionInfo
      if (this.agent === "plan" && !(await this.isPlanAgentAvailable(conn))) {
        this.emitPlanFallbackNotice()
        created = await conn.client.session.create({
          location: { directory: this.input.directory },
          agent: "build",
          ...(modelRef ? { model: modelRef } : {}),
          permissions,
        })
        this.syncedAgent = "plan"
      } else {
        try {
          created = await conn.client.session.create({
            location: { directory: this.input.directory },
            agent: this.agent,
            ...(modelRef ? { model: modelRef } : {}),
            permissions,
          })
          this.syncedAgent = this.agent
        } catch (error) {
          if (this.agent !== "plan" || !isAgentNotFoundError(error)) throw error
          this.planAvailable = false
          this.emitPlanFallbackNotice()
          created = await conn.client.session.create({
            location: { directory: this.input.directory },
            agent: "build",
            ...(modelRef ? { model: modelRef } : {}),
            permissions,
          })
          this.syncedAgent = "plan"
        }
      }
      this.nativeId = created.id
      this.syncedModelKey = modelRef ? modelRefKey(modelRef) : created.model ? modelRefKey(created.model) : undefined
      this.host.emit({ type: "native", id: created.id })
      const initialTitle = created.title?.trim()
      if (initialTitle && !/^New session\b/i.test(initialTitle)) this.host.emit({ type: "title", title: initialTitle })
    }

    if (this.input.customAgent?.prompt && this.nativeId) {
      await conn.client.experimental.session.instructions.entry
        .put({ sessionID: this.nativeId, key: INSTRUCTIONS_KEY, value: this.input.customAgent.prompt })
        .catch((error) => {
          this.host.emit({
            type: "notice",
            level: "warning",
            text: `Could not apply custom agent instructions in OpenCode: ${errorMessage(error)}`,
          })
        })
    }

    await withTimeout(this.loadDirectoryMetadata(conn), 2_000, "Timed out loading directory metadata").catch(() => {})
  }

  private async loadDirectoryMetadata(conn: OpenCodeConnection) {
    const location = { directory: this.input.directory }
    const [modelsRes, commandsRes, skillsRes] = await Promise.all([
      conn.client.model.list({ location }).catch(() => undefined),
      conn.client.command.list({ location }).catch(() => undefined),
      conn.client.skill.list({ location }).catch(() => undefined),
    ])
    if (this.conn !== conn || this.closed) return
    for (const model of modelsRes?.data ?? []) {
      if (model.limit?.context) this.contextWindows.set(`${model.providerID}/${model.id}`, model.limit.context)
    }
    const commands = mapCommands(commandsRes?.data ?? [], skillsRes?.data ?? [], this.input.directory)
    if (commands.length) this.host.emit({ type: "commands", commands })
  }

  private async rewind(client: OpenCodeClient, sessionID: string, upTo: string) {
    const boundary = await messageAfter(client, sessionID, upTo, "rewind")
    if (!boundary) return
    await client.session.revert.stage({ sessionID, messageID: boundary, files: false })
    await client.session.revert.commit({ sessionID })
  }

  private async isPlanAgentAvailable(conn: OpenCodeConnection): Promise<boolean> {
    if (this.planAvailable !== undefined) return this.planAvailable
    try {
      const res = await withTimeout(
        conn.client.agent.list({ location: { directory: this.input.directory } }),
        2_000,
        "Timed out listing OpenCode agents",
      )
      if (res.data.length > 0) {
        this.planAvailable = res.data.some((entry) => entry.id === "plan")
        return this.planAvailable
      }
    } catch {
      // Endpoint unavailable or older server; let create/switchAgent/prompt fallback handle it.
    }
    return true
  }

  private emitPlanFallbackNotice() {
    this.planDisabled = true
    if (this.planNoticeEmitted) return
    this.planNoticeEmitted = true
    this.host.emit({ type: "notice", level: "warning", text: "OpenCode `plan` agent is disabled; enforcing read-only permissions on `build`." })
  }

  private async recoverDisabledPlanPrompt() {
    const conn = this.conn
    const sessionID = this.nativeId
    const pending = this.lastPrompt
    if (!conn || !sessionID || !pending || pending.retriedPlanFallback || this.closed) return
    pending.retriedPlanFallback = true
    this.planAvailable = false
    this.emitPlanFallbackNotice()
    try {
      await conn.client.session.switchAgent({ sessionID, agent: "build" })
      await conn.client.session.update({ sessionID, permissions: this.sessionPermissions() })
      this.syncedAgent = "plan"
      if (this.closed || this.conn !== conn) return
      await conn.client.session.prompt({
        sessionID,
        id: pending.prompt.id,
        text: pending.prompt.text,
        ...(pending.files.length ? { files: pending.files } : {}),
      })
    } catch (error) {
      this.finishTurn({ outcome: "failed", error: { type: "harness", message: errorMessage(error) } })
    }
  }

  private async syncSessionSettings() {
    const conn = this.conn
    const sessionID = this.nativeId
    if (!conn || !sessionID) return
    if (this.syncedAgent !== this.agent) {
      if (this.agent === "plan") {
        if (!(await this.isPlanAgentAvailable(conn))) {
          this.emitPlanFallbackNotice()
          await conn.client.session.switchAgent({ sessionID, agent: "build" }).catch(() => {})
        } else {
          try {
            await conn.client.session.switchAgent({ sessionID, agent: "plan" })
          } catch (error) {
            if (isAgentNotFoundError(error)) {
              this.planAvailable = false
              this.emitPlanFallbackNotice()
              await conn.client.session.switchAgent({ sessionID, agent: "build" }).catch(() => {})
            } else {
              throw error
            }
          }
        }
      } else {
        this.planDisabled = false
        await conn.client.session.switchAgent({ sessionID, agent: "build" })
      }
      await conn.client.session.update({ sessionID, permissions: this.sessionPermissions() })
      this.syncedAgent = this.agent
    }
    const modelRef = this.modelRef()
    const key = modelRef ? modelRefKey(modelRef) : undefined
    if (modelRef && key !== this.syncedModelKey) {
      await conn.client.session.switchModel({ sessionID, model: modelRef })
      this.syncedModelKey = key
    }
  }

  private sessionPermissions(): PermissionRule[] {
    return [
      { action: "*", resource: "*", effect: "ask" },
      { action: "todowrite", resource: "*", effect: "allow" },
      { action: "question", resource: "*", effect: "allow" },
      ...(this.agent === "plan" ? [{ action: "edit", resource: "*", effect: "deny" as const }] : []),
    ]
  }

  private modelRef(): { readonly providerID: string; readonly id: string; readonly variant?: string } | undefined {
    if (!this.model || this.model === "default") return undefined
    const parsed = parseOpenCodeModel(this.model)
    if (!parsed) return undefined
    return { ...parsed, ...(this.variant ? { variant: this.variant } : {}) }
  }

  private watchExit(conn: OpenCodeConnection) {
    void conn.exited.then(({ code, stderr }) => {
      if (this.conn !== conn) return
      clearTimeout(this.interruptTimer)
      this.interruptTimer = undefined
      this.abortPending()
      this.sseAbort?.abort()
      this.sseAbort = undefined
      this.conn = undefined
      this.ready = undefined
      if (this.closed) return
      this.host.log("opencode server exited", { code, stderr: stderr.slice(-1000) })
      this.finishAllSubagents()
      if (this.running) {
        const outcome = this.interrupting ? "interrupted" : "failed"
        this.finishTurn(outcome === "interrupted" ? { outcome } : { outcome, error: { type: "harness", message: "OpenCode server exited" } })
      }
    })
  }

  private async stop() {
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    this.abortPending()
    this.sseAbort?.abort()
    this.sseAbort = undefined
    const conn = this.conn
    this.conn = undefined
    this.ready = undefined
    this.tools.clear()
    this.steered.clear()
    this.finishAllSubagents()
    await conn?.close()
  }

  private abortPending() {
    for (const controller of this.pendingPermissions.values()) controller.abort()
    this.pendingPermissions.clear()
    for (const controller of this.pendingForms.values()) controller.abort()
    this.pendingForms.clear()
  }

  // ── SSE Stream ───────────────────────────────────────────────────────────────────────────

  private startEventStream(conn: OpenCodeConnection): Promise<void> {
    this.sseAbort?.abort()
    const abort = new AbortController()
    this.sseAbort = abort
    let resolveReady: () => void = () => {}
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    void (async () => {
      try {
        for await (const event of conn.client.event.subscribe({ signal: abort.signal })) {
          if (abort.signal.aborted || this.conn !== conn) break
          if (event.type === "server.connected") {
            resolveReady()
            continue
          }
          resolveReady()
          this.handleEvent(event)
        }
        if (!abort.signal.aborted && !this.closed && this.conn === conn && this.running) {
          this.host.log("opencode event stream closed")
          this.finishTurn({
            outcome: this.interrupting ? "interrupted" : "failed",
            ...(this.interrupting ? {} : { error: { type: "harness", message: "OpenCode event stream closed" } }),
          })
        }
      } catch (error) {
        if (abort.signal.aborted || this.closed || this.conn !== conn) return
        this.host.log("opencode event stream ended", { error: errorMessage(error) })
        if (this.running) {
          this.finishTurn({
            outcome: this.interrupting ? "interrupted" : "failed",
            ...(this.interrupting ? {} : { error: { type: "harness", message: `OpenCode event stream failed: ${errorMessage(error)}` } }),
          })
        }
      } finally {
        resolveReady()
      }
    })()
    return ready
  }

  private handleEvent(event: OpenCodeEvent) {
    if (event.type === "session.created") {
      const parentID = event.data.parentID
      if (this.nativeId && parentID && (parentID === this.nativeId || this.subagents.has(parentID))) {
        this.ensureSubagent(event.data.sessionID, {
          ...(parentID !== this.nativeId ? { parentId: parentID } : {}),
          ...(event.data.title ? { title: event.data.title } : {}),
          ...(event.data.agent ? { agent: event.data.agent } : {}),
          ...(event.data.model ? { model: `${event.data.model.providerID}/${event.data.model.id}` } : {}),
        })
      }
      return
    }

    const sessionID = eventSessionId(event)
    if (!sessionID) return

    if (event.type === "permission.asked") {
      if (sessionID === this.nativeId || this.subagents.has(sessionID)) {
        void this.handlePermission(event.data)
      }
      return
    }
    if (event.type === "permission.replied") {
      this.pendingPermissions.get(event.data.requestID)?.abort()
      this.pendingPermissions.delete(event.data.requestID)
      return
    }
    if (event.type === "form.created") {
      if (sessionID === this.nativeId || this.subagents.has(sessionID)) {
        void this.handleForm(event.data.form as FormInfo)
      }
      return
    }
    if (event.type === "form.replied" || event.type === "form.cancelled") {
      this.pendingForms.get(event.data.id)?.abort()
      this.pendingForms.delete(event.data.id)
      return
    }

    if (sessionID !== this.nativeId) {
      const child = this.subagents.get(sessionID)
      if (child) this.handleSubagentEvent(child, event)
      return
    }

    this.handleRootEvent(event)
  }

  private handleStreamEvent(
    event: OpenCodeEvent,
    tools: Map<string, ActiveTool>,
    emit: (inner: DriverEvent) => void,
    options: { readonly trackLastMessage?: boolean; readonly parentId?: string } = {},
  ): boolean {
    switch (event.type) {
      case "session.text.delta":
        if (event.data.delta) {
          emit({ type: "text.delta", id: partId("text", event.data), delta: event.data.delta })
        }
        return true
      case "session.text.ended":
        if (options.trackLastMessage) this.lastMessageId = event.data.assistantMessageID
        emit({ type: "text.done", id: partId("text", event.data), text: event.data.text })
        return true
      case "session.reasoning.delta":
        if (event.data.delta) {
          emit({ type: "reasoning.delta", id: partId("reasoning", event.data), delta: event.data.delta })
        }
        return true
      case "session.reasoning.ended":
        if (options.trackLastMessage) this.lastMessageId = event.data.assistantMessageID
        emit({ type: "reasoning.done", id: partId("reasoning", event.data), text: event.data.text })
        return true
      case "session.tool.input.started": {
        if (options.trackLastMessage) this.lastMessageId = event.data.assistantMessageID
        const tool: ActiveTool = { id: event.data.id, name: event.data.name, input: {}, started: false }
        tools.set(event.data.id, tool)
        if (event.data.name === "question") return true
        tool.started = true
        emit({ type: "tool.started", call: openCodeToolCall(event.data.id, event.data.name, {}) })
        return true
      }
      case "session.tool.called": {
        if (options.trackLastMessage) this.lastMessageId = event.data.assistantMessageID
        const input = asRecord(event.data.input)
        let tool = tools.get(event.data.id)
        if (!tool) {
          tool = { id: event.data.id, name: "tool", input, started: false }
          tools.set(event.data.id, tool)
        } else {
          tool.input = input
        }
        if (tool.name === "question") return true
        const call = openCodeToolCall(tool.id, tool.name, input)
        if (!tool.started) {
          tool.started = true
          emit({ type: "tool.started", call })
        } else {
          emit({ type: "tool.updated", id: tool.id, input: call.input })
        }
        return true
      }
      case "session.tool.progress": {
        const metadata = asRecord(event.data.metadata)
        const tool = tools.get(event.data.id)
        if (tool?.name === "subagent" && typeof metadata.sessionID === "string") {
          this.linkSubagentTool(metadata.sessionID, tool, options.parentId)
        }
        if (tool?.name === "question") return true
        emit({ type: "tool.updated", id: event.data.id, metadata })
        return true
      }
      case "session.tool.success": {
        const tool = tools.get(event.data.id)
        tools.delete(event.data.id)
        if (tool?.name === "question") return true
        const metadata = event.data.metadata ? asRecord(event.data.metadata) : undefined
        if (tool?.name === "subagent" && typeof metadata?.sessionID === "string") {
          this.linkSubagentTool(metadata.sessionID, tool, options.parentId)
        }
        const output = toolContentText(event.data.content)
        const files = toolContentFiles(event.data.content)
        const derivedInput = derivedEditInput(tool, metadata)
        emit({
          type: "tool.done",
          id: event.data.id,
          output,
          ...(metadata ? { metadata } : {}),
          ...(files.length ? { files } : {}),
          ...(derivedInput ? { input: derivedInput } : {}),
        })
        return true
      }
      case "session.tool.failed": {
        const tool = tools.get(event.data.id)
        tools.delete(event.data.id)
        if (tool?.name === "question") return true
        const metadata = event.data.metadata ? asRecord(event.data.metadata) : undefined
        const output = event.data.content ? toolContentText(event.data.content) : ""
        emit({
          type: "tool.done",
          id: event.data.id,
          output,
          error: event.data.error.message || "Tool failed",
          ...(metadata ? { metadata } : {}),
        })
        return true
      }
      default:
        return false
    }
  }

  private handleRootEvent(event: OpenCodeEvent) {
    if (this.handleStreamEvent(event, this.tools, (inner) => this.host.emit(inner), { trackLastMessage: true })) return
    switch (event.type) {
      case "session.execution.started":
        if (!this.running) {
          this.running = true
          this.interrupting = false
          this.host.emit({ type: "turn.started" })
        }
        return
      case "session.inbox.delivered":
        if (this.steered.delete(event.data.inboxID)) {
          this.host.emit({ type: "prompt.delivered", promptId: event.data.inboxID })
        }
        return
      case "session.inbox.cancelled":
        if (this.steered.delete(event.data.inboxID)) {
          this.host.emit({ type: "prompt.dropped", promptId: event.data.inboxID })
        }
        return
      case "session.step.started":
        this.lastMessageId = event.data.assistantMessageID
        this.activeStepModel = `${event.data.model.providerID}/${event.data.model.id}`
        return
      case "session.step.ended":
      case "session.step.failed": {
        this.lastMessageId = event.data.assistantMessageID
        this.emitUsage(event.data.tokens, event.data.cost)
        return
      }
      case "session.renamed":
        if (event.data.title.trim()) this.host.emit({ type: "title", title: event.data.title })
        return
      case "session.compaction.started":
        if (!this.compacting) {
          this.compacting = true
          this.host.emit({ type: "compaction", status: "started", auto: event.data.reason === "auto" })
        }
        return
      case "session.compaction.ended":
        this.compacting = false
        this.host.emit({
          type: "compaction",
          status: "completed",
          ...(event.data.text ? { summary: event.data.text } : {}),
          auto: event.data.reason === "auto",
        })
        this.emitUsage(event.data.tokens, event.data.cost)
        return
      case "session.compaction.failed":
        this.compacting = false
        this.host.emit({
          type: "compaction",
          status: "failed",
          summary: event.data.error.message || "Compaction failed",
          auto: event.data.reason === "auto",
        })
        return
      case "session.retry.scheduled":
        this.host.emit({
          type: "notice",
          level: "warning",
          text: `Retrying (attempt ${event.data.attempt}): ${event.data.error.message}`,
        })
        return
      case "session.execution.succeeded":
        this.finishTurn({
          outcome: this.interrupting ? "interrupted" : "succeeded",
          ...(this.lastMessageId ? { checkpoint: this.lastMessageId } : {}),
        })
        return
      case "session.execution.interrupted":
        this.finishTurn({
          outcome: "interrupted",
          ...(this.lastMessageId ? { checkpoint: this.lastMessageId } : {}),
        })
        return
      case "session.execution.failed":
        if (this.running && this.agent === "plan" && this.lastPrompt && !this.lastPrompt.retriedPlanFallback && isPlanAgentMissing(event.data.error)) {
          void this.recoverDisabledPlanPrompt()
          return
        }
        this.finishTurn({
          outcome: "failed",
          error: {
            type: event.data.error.type || "harness",
            message: event.data.error.message || "OpenCode turn failed",
          },
          ...(this.lastMessageId ? { checkpoint: this.lastMessageId } : {}),
        })
        return
    }
  }

  private emitUsage(tokens: TokenUsageInfo | undefined, cost: number | undefined) {
    if (!tokens && !cost) return
    const windowKey = this.activeStepModel ?? (this.model !== "default" ? this.model : undefined)
    const contextWindow = windowKey ? this.contextWindows.get(windowKey) : undefined
    this.host.emit({
      type: "usage",
      ...(tokens ? { context: tokens } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(cost ? { cost } : {}),
    })
  }

  private finishTurn(input: Extract<DriverEvent, { readonly type: "turn.completed" }> extends infer E ? Omit<E, "type"> : never) {
    if (!this.running) return
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    this.running = false
    this.interrupting = false
    this.compacting = false
    this.lastPrompt = undefined
    this.abortPending()
    for (const tool of this.tools.values()) {
      if (tool.started && tool.name !== "question") {
        this.host.emit({ type: "tool.done", id: tool.id, output: "", error: "Interrupted" })
      }
    }
    this.tools.clear()
    for (const promptId of this.steered) this.host.emit({ type: "prompt.dropped", promptId })
    this.steered.clear()
    this.host.emit({ type: "turn.completed", ...input })
  }

  // ── Subagents ────────────────────────────────────────────────────────────────────────────

  private ensureSubagent(
    id: string,
    info: { parentId?: string; toolCallId?: string; title?: string; agent?: string; prompt?: string; model?: string },
  ) {
    const existing = this.subagents.get(id)
    if (existing) {
      if (info.toolCallId) existing.toolCallId = info.toolCallId
      this.host.emit({
        type: "subagent.updated",
        id,
        ...(info.toolCallId ? { toolCallId: info.toolCallId } : {}),
        ...(info.title ? { title: info.title } : {}),
        ...(info.agent ? { agent: info.agent } : {}),
        ...(info.model ? { model: info.model } : {}),
      })
      return existing
    }
    const child: SubagentState = { id, running: true, ...(info.toolCallId ? { toolCallId: info.toolCallId } : {}), tools: new Map() }
    this.subagents.set(id, child)
    this.host.emit({
      type: "subagent.started",
      id,
      ...(info.parentId ? { parentId: info.parentId } : {}),
      ...(info.toolCallId ? { toolCallId: info.toolCallId } : {}),
      ...(info.title ? { title: info.title } : {}),
      agent: info.agent ?? "OpenCode",
      ...(info.prompt ? { prompt: info.prompt } : {}),
      ...(info.model ? { model: info.model } : {}),
    })
    return child
  }

  private linkSubagentTool(childId: string, tool: ActiveTool, parentId?: string) {
    const title = pickString(tool.input, ["description"])
    const agent = pickString(tool.input, ["agent"])
    const prompt = pickString(tool.input, ["prompt"])
    const model = pickString(tool.input, ["model"])
    this.ensureSubagent(childId, {
      ...(parentId ? { parentId } : {}),
      toolCallId: tool.id,
      ...(title ? { title } : {}),
      ...(agent ? { agent } : {}),
      ...(prompt ? { prompt } : {}),
      ...(model ? { model } : {}),
    })
  }

  private finishSubagent(child: SubagentState, input: { readonly outcome: "succeeded" | "failed" | "interrupted"; readonly error?: string }) {
    if (!child.running) return
    child.running = false
    child.tools.clear()
    this.host.emit({ type: "subagent.done", id: child.id, ...input })
  }

  private finishAllSubagents() {
    for (const child of this.subagents.values()) {
      if (child.running) this.finishSubagent(child, { outcome: "interrupted" })
    }
    this.subagents.clear()
  }

  private handleSubagentEvent(child: SubagentState, event: OpenCodeEvent) {
    const emit = (inner: DriverEvent) => this.host.emit({ type: "subagent.event", id: child.id, event: inner })
    if (this.handleStreamEvent(event, child.tools, emit, { parentId: child.id })) return
    switch (event.type) {
      case "session.execution.started":
        if (!child.running) {
          child.running = true
          this.host.emit({ type: "subagent.updated", id: child.id, status: "running" })
        }
        return
      case "session.execution.succeeded":
        this.finishSubagent(child, { outcome: "succeeded" })
        return
      case "session.execution.interrupted":
        this.finishSubagent(child, { outcome: "interrupted" })
        return
      case "session.execution.failed":
        this.finishSubagent(child, { outcome: "failed", error: event.data.error.message || "Subagent failed" })
        return
    }
  }

  // ── Permissions & Forms ──────────────────────────────────────────────────────────────────

  private async handlePermission(request: PermissionRequest) {
    if (this.pendingPermissions.has(request.id)) return
    const controller = new AbortController()
    this.pendingPermissions.set(request.id, controller)
    const conn = this.conn
    try {
      const toolMap = request.sessionID === this.nativeId ? this.tools : this.subagents.get(request.sessionID)?.tools
      const activeTool = request.source?.type === "tool" ? toolMap?.get(request.source.id) : undefined
      const call = openCodePermissionToolCall(request, activeTool)
      const answer = await this.host.permission(call, controller.signal)
      if (!conn || this.conn !== conn || this.closed) return
      if (controller.signal.aborted && !this.interrupting) return
      // Never pass `always`: Mi's permission rules are the sole authority.
      await conn.client.permission.reply({
        sessionID: request.sessionID,
        requestID: request.id,
        decision: answer.allow ? "once" : "reject",
        ...(!answer.allow && !answer.interrupt ? { message: answer.message || DECLINED } : {}),
      })
    } catch (error) {
      if (!isPermissionNotFoundError(error) && !this.closed) {
        this.host.log("opencode permission reply failed", { id: request.id, error: errorMessage(error) })
      }
    } finally {
      this.pendingPermissions.delete(request.id)
    }
  }

  private async handleForm(form: FormInfo) {
    if (this.pendingForms.has(form.id)) return
    const controller = new AbortController()
    this.pendingForms.set(form.id, controller)
    const conn = this.conn
    try {
      const answers = await this.host.question({ title: form.title, fields: form.fields }, controller.signal)
      if (!conn || this.conn !== conn || this.closed) return
      if (controller.signal.aborted && !this.interrupting) return
      if (answers === undefined) {
        await conn.client.session.form.cancel({ sessionID: form.sessionID, formID: form.id })
      } else {
        await conn.client.session.form.reply({
          sessionID: form.sessionID,
          formID: form.id,
          answer: sanitizeFormAnswer(answers),
        })
      }
    } catch (error) {
      if (!isFormNotFoundError(error) && !isFormAlreadySettledError(error) && !this.closed) {
        this.host.log("opencode form reply failed", { id: form.id, error: errorMessage(error) })
      }
    } finally {
      this.pendingForms.delete(form.id)
    }
  }
}

// ── Server Spawn & Env Helpers ───────────────────────────────────────────────────────────────

/** Builds the environment for `opencode serve`: ephemeral password in memory, Mi's MCP servers merged inline. */
export function buildOpenCodeEnv(input: {
  readonly password: string
  readonly mcpServers?: ReadonlyArray<McpServer>
  readonly baseEnv?: Record<string, string | undefined>
}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(input.baseEnv ?? process.env)) {
    if (value !== undefined && key !== "OPENCODE_SERVER_PASSWORD") env[key] = value
  }
  env.OPENCODE_PASSWORD = input.password
  if (input.mcpServers?.length) {
    const merged = mergeMcpConfig(env.OPENCODE_CONFIG_CONTENT, input.mcpServers)
    if (merged !== undefined) env.OPENCODE_CONFIG_CONTENT = merged
  }
  return env
}

function mergeMcpConfig(existingRaw: string | undefined, servers: ReadonlyArray<McpServer>): string | undefined {
  let base: Record<string, unknown> = {}
  if (existingRaw?.trim()) {
    try {
      const parsed: unknown = JSON.parse(existingRaw)
      if (!isRecord(parsed)) return undefined
      base = { ...parsed }
    } catch {
      return undefined
    }
  }
  const existingMcp = isRecord(base.mcp) ? { ...base.mcp } : {}
  const existingServers: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(existingMcp)) {
    if (key === "servers" || key === "timeout") continue
    if (isRecord(value)) existingServers[key] = value
  }
  if (isRecord(existingMcp.servers)) {
    Object.assign(existingServers, existingMcp.servers)
  }
  const entries = Object.fromEntries(servers.map((server) => [server.name, openCodeMcpEntry(server)]))
  base.mcp = {
    ...(existingMcp.timeout !== undefined ? { timeout: existingMcp.timeout } : {}),
    servers: { ...existingServers, ...entries },
  }
  return JSON.stringify(base)
}

function openCodeMcpEntry(server: McpServer): Record<string, unknown> {
  if (server.type === "local") {
    return {
      type: "local",
      command: [server.command, ...server.args],
      ...(Object.keys(server.env).length ? { environment: server.env } : {}),
    }
  }
  return {
    type: "remote",
    url: server.url,
    ...(Object.keys(server.headers).length ? { headers: server.headers } : {}),
    oauth: false,
    ...(server.toolTimeout ? { timeout: { execution: server.toolTimeout * 1000 } } : {}),
  }
}

export function basicAuthHeader(password: string): string {
  return `Basic ${Buffer.from(`${OPENCODE_USERNAME}:${password}`, "utf8").toString("base64")}`
}

async function connectServer(runtime: OpenCodeRuntime, options: OpenCodeConnectOptions): Promise<OpenCodeConnection> {
  if (runtime.connect) return runtime.connect(options)
  return spawnOpenCodeServer(options)
}

async function spawnOpenCodeServer(options: OpenCodeConnectOptions): Promise<OpenCodeConnection> {
  const password = randomBytes(32).toString("base64url")
  const env = buildOpenCodeEnv({ password, mcpServers: options.mcpServers, baseEnv: options.env })
  const proc = Bun.spawn([options.executable, "serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: options.directory,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })

  let alive = true
  let stderr = ""
  let resolveUrl: (url: string) => void = () => {}
  let rejectUrl: (error: Error) => void = () => {}
  const urlReady = new Promise<string>((resolve, reject) => {
    resolveUrl = resolve
    rejectUrl = reject
  })
  let foundUrl = false

  const scan = (chunk: string) => {
    if (foundUrl) return
    const match = /server listening on\s+(https?:\/\/[^\s]+)/i.exec(chunk)
    if (match?.[1]) {
      foundUrl = true
      resolveUrl(match[1])
    }
  }

  const drainStream = async (stream: ReadableStream<Uint8Array>, collectStderr: boolean) => {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let tail = ""
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        const text = decoder.decode(value, { stream: true })
        tail = (tail + text).slice(-1024)
        scan(tail)
        if (collectStderr) stderr = (stderr + text).slice(-MAX_STDERR_BYTES)
      }
    } catch {
      // Process closed or stream cancelled.
    } finally {
      reader.releaseLock()
    }
  }

  const stdoutDone = drainStream(proc.stdout, false)
  const stderrDone = drainStream(proc.stderr, true)
  const exited = proc.exited.then(async (code) => {
    alive = false
    await Promise.allSettled([stdoutDone, stderrDone])
    if (!foundUrl) {
      const detail = stderr.trim()
      rejectUrl(new Error(detail ? `OpenCode server exited (${code}): ${detail.slice(-400)}` : `OpenCode server exited before listening (code ${code})`))
    }
    return { code, stderr }
  })

  const close = async () => {
    if (!alive) return
    alive = false
    try {
      proc.kill()
    } catch {
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), CLOSE_GRACE_MS)
      }),
    ])
    clearTimeout(timer)
    if (!done) {
      try {
        proc.kill("SIGKILL")
      } catch {
        // Already gone.
      }
      await exited.catch(() => {})
    }
  }

  let url: string
  try {
    url = await withTimeout(urlReady, SERVER_START_TIMEOUT_MS, "Timed out waiting for OpenCode server to start")
    const client = createOpenCodeClient({ baseUrl: url, headers: { Authorization: basicAuthHeader(password) } })
    await withTimeout(client.server.info(), SERVER_INFO_TIMEOUT_MS, "Timed out verifying OpenCode server")
    return {
      url,
      password,
      client,
      get running() {
        return alive
      },
      exited,
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}

// ── Catalog, Messages, Tools & Permissions ───────────────────────────────────────────────────

/** Splits `<providerID>/<modelID>` at the first slash (OpenRouter/nested IDs keep trailing slashes). */
export function parseOpenCodeModel(model: string): { readonly providerID: string; readonly id: string } | undefined {
  const slash = model.indexOf("/")
  if (slash <= 0 || slash >= model.length - 1) return undefined
  return { providerID: model.slice(0, slash), id: model.slice(slash + 1) }
}

const modelRefKey = (ref: { readonly providerID: string; readonly id: string; readonly variant?: string }) =>
  `${ref.providerID}/${ref.id}#${ref.variant ?? ""}`

/** Cold `opencode serve` activates providers asynchronously right after listening; poll until non-empty & settled. */
async function loadSettledModels(
  client: OpenCodeClient,
  directory: string,
  options: { readonly pollMs: number; readonly timeoutMs: number },
): Promise<ReadonlyArray<OpenCodeModelInfo>> {
  const deadline = Date.now() + options.timeoutMs
  let latest: ReadonlyArray<OpenCodeModelInfo> = []
  let previousKey: string | undefined
  for (;;) {
    const res = await withTimeout(
      client.model.list({ location: { directory } }),
      Math.max(1_000, deadline - Date.now()),
      "Timed out listing OpenCode models",
    )
    const models = res.data
    if (models.length > 0) {
      latest = models
      const key = models.map((item) => `${item.providerID}/${item.id}`).join("\n")
      if (key === previousKey || options.pollMs <= 0) return models
      previousKey = key
    }
    if (Date.now() + options.pollMs >= deadline) return latest
    await Bun.sleep(options.pollMs)
  }
}

interface ProviderAuthIssue {
  readonly name: string
  readonly reason: "needs_auth" | "expired"
  readonly refreshable: boolean
  readonly message?: string
}

function findUnhealthyProviders(
  providers: ReadonlyArray<ProviderInfo>,
  integrations: ReadonlyArray<IntegrationInfo>,
  credentials: ReadonlyArray<CredentialEntry>,
  now: number,
): Map<string, ProviderAuthIssue> {
  const issues = new Map<string, ProviderAuthIssue>()
  const integrationsById = new Map<string, IntegrationInfo>()
  for (const integration of integrations) integrationsById.set(integration.id, integration)
  const activeCredByIntegration = new Map<string, CredentialEntry>()
  for (const cred of credentials) {
    if (cred.active) activeCredByIntegration.set(cred.integrationID, cred)
  }

  const check = (providerId: string, providerName: string, integrationId: string) => {
    const integration = integrationsById.get(integrationId)
    const connections = integration?.connections ?? []
    if (connections.some((conn) => conn.type === "env" && !conn.status)) return

    const activeCred = activeCredByIntegration.get(integrationId)
    if (activeCred) {
      const matchingConn = connections.find((conn) => conn.type === "credential" && conn.id === activeCred.id)
      if (matchingConn?.status?.status === "needs_auth") {
        issues.set(providerId, {
          name: providerName,
          reason: "needs_auth",
          refreshable: false,
          ...(matchingConn.status.message ? { message: matchingConn.status.message } : {}),
        })
        return
      }
      if (activeCred.value.type === "oauth" && activeCred.value.expires <= now) {
        issues.set(providerId, {
          name: providerName,
          reason: "expired",
          refreshable: Boolean(activeCred.value.refresh),
        })
        return
      }
      return
    }

    if (connections.length > 0 && connections.every((conn) => conn.status?.status === "needs_auth")) {
      const msg = connections.find((conn) => conn.status?.message)?.status?.message
      issues.set(providerId, {
        name: providerName,
        reason: "needs_auth",
        refreshable: false,
        ...(msg ? { message: msg } : {}),
      })
    }
  }

  const checked = new Set<string>()
  for (const provider of providers) {
    checked.add(provider.id)
    check(provider.id, provider.name || provider.id, provider.integrationID ?? provider.id)
  }
  for (const integration of integrations) {
    if (!checked.has(integration.id)) check(integration.id, integration.name || integration.id, integration.id)
  }
  for (const cred of activeCredByIntegration.values()) {
    if (!checked.has(cred.integrationID) && !issues.has(cred.integrationID)) {
      check(cred.integrationID, cred.label || cred.integrationID, cred.integrationID)
    }
  }
  return issues
}

function isPlanAgentMissing(error: unknown): boolean {
  if (isAgentNotFoundError(error)) return true
  if (isRecord(error)) {
    const type = typeof error.type === "string" ? error.type : typeof error._tag === "string" ? error._tag : ""
    const msg = typeof error.message === "string" ? error.message : ""
    if (type === "AgentNotFoundError") return true
    if (/agent\s+(?:not\s+found.*plan|["`']?plan["`']?\s+not\s+found)/i.test(msg)) return true
  }
  return /agent\s+(?:not\s+found.*plan|["`']?plan["`']?\s+not\s+found)/i.test(errorMessage(error))
}

function mapModels(models: ReadonlyArray<OpenCodeModelInfo>, providers: ReadonlyArray<ProviderInfo>): ModelInfo[] {
  const providerNames = new Map<string, string>()
  const disabledProviders = new Set<string>()
  for (const provider of providers) {
    providerNames.set(provider.id, provider.name)
    if (provider.activation === "disabled") disabledProviders.add(provider.id)
  }
  const active = models.filter(
    (model) =>
      model.enabled !== false &&
      model.status !== "deprecated" &&
      !disabledProviders.has(model.providerID) &&
      (model.type === undefined || model.type === "chat"),
  )
  const list = active.length ? active : models.filter((model) => model.enabled !== false && !disabledProviders.has(model.providerID))
  return list.map((model) => {
    const providerName = providerNames.get(model.providerID)
    const variants = (model.variants ?? []).map((variant) => variant.id).filter(Boolean)
    return {
      id: `${model.providerID}/${model.id}`,
      name: providerName ? `${model.name} (${providerName})` : model.name,
      ...(variants.length ? { variants } : {}),
      ...(model.limit?.context ? { contextWindow: model.limit.context } : {}),
    }
  })
}

function mapCommands(commands: ReadonlyArray<OpenCodeCommandInfo>, skills: ReadonlyArray<SkillInfo>, directory?: string): CommandInfo[] {
  const seen = new Set<string>()
  const result: CommandInfo[] = []
  for (const command of commands) {
    if (!command.name || seen.has(command.name)) continue
    seen.add(command.name)
    result.push({ name: command.name, ...(command.description ? { description: command.description } : {}) })
  }
  for (const skill of skills) {
    const name = skill.id || skill.name
    if (!name || seen.has(name)) continue
    seen.add(name)
    const skillOrigin = classifySkillPath(skill.path, { directory })
    result.push({
      name,
      ...(skill.description ? { description: skill.description } : {}),
      skill: true,
      ...(skillOrigin ? { skillOrigin } : {}),
    })
  }
  return result
}

function mapUsageLimits(info: UsageLimitsInfo | null): UsageWindow[] {
  if (!info) return []
  const windows: UsageWindow[] = []
  if (info.go) {
    const entries = [
      ["go_rolling", "Go 5h", info.go.rolling],
      ["go_weekly", "Go weekly", info.go.weekly],
      ["go_monthly", "Go monthly", info.go.monthly],
    ] as const
    for (const [id, label, meter] of entries) {
      windows.push({
        id,
        label,
        usedPercent: meter.limited ? 100 : clampPercent(Math.round(meter.percent)),
        resetsAt: meter.resetsAt,
      })
    }
  }
  for (const budget of info.budgets ?? []) {
    const usedPercent = budget.limit <= 0 ? 100 : clampPercent(Math.round((budget.spent / budget.limit) * 100))
    const label = budget.coverage === "all" ? "Console budget" : budget.models.map((item) => item.name).join(", ") || "Console budget"
    windows.push({ id: `budget_${budget.id}`, label, usedPercent, resetsAt: budget.resetsAt })
  }
  return windows
}

function promptFiles(files: ReadonlyArray<Attachment>) {
  return files.map((file) => ({
    uri: Bun.pathToFileURL(file.path).href,
    ...(file.name ? { name: file.name } : {}),
  }))
}

const partId = (kind: "text" | "reasoning", data: { readonly assistantMessageID: string; readonly ordinal: number }) =>
  `${kind}:${data.assistantMessageID}:${data.ordinal}`

function eventSessionId(event: OpenCodeEvent): string | undefined {
  if (event.type === "form.created") return event.data.form.sessionID
  const data = asRecord((event as { readonly data?: unknown }).data)
  return typeof data.sessionID === "string" ? data.sessionID : undefined
}

function toolContentText(content: ReadonlyArray<ToolContent1>): string {
  return content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
}

function toolContentFiles(content: ReadonlyArray<ToolContent1>): Attachment[] {
  const files: Attachment[] = []
  for (const part of content) {
    if (part.type !== "file" || !part.uri.startsWith("file://")) continue
    try {
      files.push({
        path: fileURLToPath(part.uri),
        mime: part.mime,
        ...(part.name ? { name: part.name } : {}),
      })
    } catch {
      // Ignore malformed file URIs.
    }
  }
  return files
}

function derivedEditInput(tool: ActiveTool | undefined, metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!tool || !metadata || (tool.name !== "patch" && tool.name !== "apply_patch")) return undefined
  const files = metadata.files
  if (!Array.isArray(files) || files.length === 0) return undefined
  const first = asRecord(files[0])
  const filePath = pickString(first, ["filePath", "file"])
  return filePath ? { path: filePath } : undefined
}

/** Normalizes OpenCode v2 tool names & inputs to Mi's standard ToolCall shape. */
export function openCodeToolCall(id: string, name: string, input: Record<string, unknown>): ToolCall {
  const normalizedName =
    name === "shell" ? "bash" : name === "subagent" ? "task" : name === "patch" || name === "apply_patch" ? "edit" : name
  const filePath = pickString(input, ["filePath", "file_path", "path"])
  const mapped: Record<string, unknown> = {
    ...input,
    ...(filePath && input.path === undefined ? { path: filePath } : {}),
  }
  return toolCall(id, normalizedName, mapped, { name, input })
}

/** Translates an OpenCode `permission.asked` event into a Mi `ToolCall` whose `native` matches `subjectFor()`. */
export function openCodePermissionToolCall(
  request: PermissionRequest,
  activeTool?: { readonly id: string; readonly name: string; readonly input: Record<string, unknown> },
): ToolCall {
  const id = request.source?.type === "tool" ? request.source.id : request.id
  const meta = asRecord(request.metadata)
  const toolInput = activeTool?.input ?? {}
  const action = request.action

  if (action === "shell" || action === "bash") {
    const command = pickString(toolInput, ["command", "cmd"]) ?? pickString(meta, ["command"]) ?? request.resources[0]
    const input = { ...toolInput, ...(command ? { command } : {}) }
    return toolCall(id, "bash", input, { name: "shell", input })
  }
  if (action === "edit" || action === "write" || action === "patch" || action === "apply_patch" || action === "read") {
    const paths = request.resources.length
      ? request.resources
      : [pickString(toolInput, ["filePath", "file_path", "path"]) ?? pickString(meta, ["filepath", "filePath", "path"])].filter(
          (item): item is string => Boolean(item),
        )
    const displayName = activeTool
      ? openCodeToolCall(id, activeTool.name, toolInput).name
      : action === "patch" || action === "apply_patch"
        ? "edit"
        : action
    const nativeName = action === "read" ? "read" : "edit"
    const input = {
      ...toolInput,
      ...(paths[0] ? { path: paths[0] } : {}),
      ...(paths.length > 1 ? { paths } : {}),
      ...(pickString(meta, ["diff"]) ? { diff: pickString(meta, ["diff"]) } : {}),
    }
    return toolCall(id, displayName, input, { name: nativeName, input })
  }
  if (action === "external_directory") {
    const externalPaths = request.resources.map((resource) => (resource.endsWith("/*") ? `${resource.slice(0, -1)}_` : resource))
    const toolName = activeTool?.name
    const nativeName =
      toolName === "edit" || toolName === "write" || toolName === "patch" || toolName === "apply_patch"
        ? "edit"
        : toolName === "shell" || toolName === "bash"
          ? "shell"
          : "read"
    const command = nativeName === "shell" ? (pickString(toolInput, ["command", "cmd"]) ?? pickString(meta, ["command"])) : undefined
    const input = {
      ...toolInput,
      ...(command ? { command } : {}),
      ...(externalPaths[0] ? { path: externalPaths[0] } : {}),
      ...(externalPaths.length > 1 ? { paths: externalPaths } : {}),
    }
    return toolCall(id, activeTool ? openCodeToolCall(id, activeTool.name, toolInput).name : nativeName, input, { name: nativeName, input })
  }
  if (action === "glob" || action === "grep") {
    const pattern = pickString(toolInput, ["pattern"]) ?? request.resources[0]
    const input = { ...toolInput, ...(pattern ? { pattern } : {}) }
    return toolCall(id, action, input)
  }
  if (action === "webfetch") {
    const url = pickString(toolInput, ["url"]) ?? pickString(meta, ["url"]) ?? request.resources[0]
    const input = { ...toolInput, ...(url ? { url } : {}) }
    return toolCall(id, "webfetch", input)
  }
  if (action === "websearch") {
    const query = pickString(toolInput, ["query"]) ?? request.resources[0]
    const input = { ...toolInput, ...(query ? { query } : {}) }
    return toolCall(id, "websearch", input)
  }
  if (action === "subagent" || action === "task") {
    const agent = pickString(toolInput, ["agent", "subagent_type"]) ?? request.resources[0]
    const input = { ...toolInput, ...(agent ? { agent } : {}) }
    return toolCall(id, "task", input, { name: "subagent", input })
  }
  const input = { ...toolInput, ...(request.resources.length ? { resources: request.resources } : {}) }
  return toolCall(id, activeTool?.name ?? action, input, { name: action, input })
}

function sanitizeFormAnswer(answers: Record<string, unknown>): SessionFormReplyInput["answer"] {
  const result: Record<string, string | number | boolean | string[]> = {}
  for (const [key, value] of Object.entries(answers)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      result[key] = value
    } else if (Array.isArray(value)) {
      result[key] = value.map(String)
    }
  }
  return result
}

async function listAllMessages(client: OpenCodeClient, sessionID: string): Promise<SessionMessageInfo[]> {
  const all: SessionMessageInfo[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    // Cursor pages must omit `order` or OpenCode rejects them.
    const page = await withTimeout(
      client.message.list({ sessionID, limit: 100, ...(cursor ? { cursor } : { order: "asc" as const }) }),
      DEFAULT_PROBE_TIMEOUT_MS,
      "Timed out reading OpenCode messages",
    )
    all.push(...page.data)
    const next = page.cursor.next ?? undefined
    if (!next || page.data.length === 0) break
    if (seen.has(next)) throw new Error("Cannot read OpenCode messages: repeated cursor")
    seen.add(next)
    cursor = next
  }
  return all
}

/** Finds the message strictly after `upTo`, which OpenCode's exclusive `before` / `revert.stage` expects. */
async function messageAfter(client: OpenCodeClient, sessionID: string, upTo: string, operation: string): Promise<string | undefined> {
  const messages = await listAllMessages(client, sessionID)
  const index = messages.findIndex((item) => item.id === upTo)
  if (index < 0) throw new Error(`Cannot ${operation} OpenCode session: checkpoint ${upTo} was not found`)
  return messages[index + 1]?.id
}

function nativeSession(session: SessionInfo): NativeSession {
  return {
    id: session.id,
    title: session.title?.trim() || "OpenCode session",
    directory: session.location.directory,
    updated: session.time.updated,
    created: session.time.created,
  }
}

function nativeMessages(messages: ReadonlyArray<SessionMessageInfo>): NativeMessage[] {
  const result: NativeMessage[] = []
  for (const message of messages) {
    if (message.type === "user") {
      result.push({
        id: message.id,
        role: "user",
        time: message.time.created,
        ...(message.text ? { text: message.text } : {}),
      })
      continue
    }
    if (message.type !== "assistant") continue
    const textParts: string[] = []
    const reasoningParts: string[] = []
    const tools: Array<ToolCall & { readonly output?: string; readonly error?: string; readonly metadata?: Record<string, unknown> }> = []
    for (const part of message.content) {
      if (part.type === "text" && part.text) textParts.push(part.text)
      else if (part.type === "reasoning" && part.text) reasoningParts.push(part.text)
      else if (part.type === "tool") {
        const input = "input" in part.state ? asRecord(part.state.input) : {}
        const call = openCodeToolCall(part.id, part.name, input)
        if (part.state.status === "completed") {
          tools.push({
            ...call,
            output: toolContentText(part.state.content as ReadonlyArray<ToolContent1>),
            ...(part.state.metadata ? { metadata: asRecord(part.state.metadata) } : {}),
          })
        } else if (part.state.status === "error") {
          tools.push({
            ...call,
            ...(part.state.content ? { output: toolContentText(part.state.content as ReadonlyArray<ToolContent1>) } : {}),
            error: part.state.error.message || "Tool failed",
            ...(part.state.metadata ? { metadata: asRecord(part.state.metadata) } : {}),
          })
        } else {
          tools.push(call)
        }
      }
    }
    const text = textParts.join("\n\n")
    const reasoning = reasoningParts.join("\n\n")
    result.push({
      id: message.id,
      role: "assistant",
      time: message.time.created,
      ...(text ? { text } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(tools.length ? { tools } : {}),
      model: `${message.model.providerID}/${message.model.id}`,
    })
  }
  return result
}
