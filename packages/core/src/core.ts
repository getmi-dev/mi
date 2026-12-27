// Mi's core: every session on the machine, the harnesses that run them, and the events TUIs follow. Runs in the
// host process that every Mi window shares, so sessions keep running when a window closes.
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import type { SessionInfo, SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { BUILT_IN_AGENTS, loadAgents, parseSubagentsConfig, projectAgentsDir, type CustomAgent, type StartAgent } from "./agents"
import { Checkpoints } from "./checkpoints"
import type { CoreEvent } from "./diff"
import type { CommandInfo, Driver, DriverEvent, HarnessStatus, NativeMessage, UsageWindow } from "./driver"
import { AntigravityDriver } from "./drivers/antigravity"
import { ClaudeDriver } from "./drivers/claude"
import { CodexDriver } from "./drivers/codex"
import { CopilotDriver } from "./drivers/copilot"
import { CursorDriver } from "./drivers/cursor"
import { CustomAcpDriver, parseCustomHarnesses } from "./drivers/custom-acp"
import { FxDriver } from "./drivers/fx"
import { KiroDriver } from "./drivers/kiro"
import { MuseDriver } from "./drivers/muse"
import { OpenCodeDriver } from "./drivers/opencode"
import { PiDriver } from "./drivers/pi"
import { MI_SERVER, MI_TOOL_TIMEOUT_S, serveMcp, usable, type CustomMcpTool, type Delegation, type SubagentInput } from "./delegation"
import { formatSessionList, readTranscript, type ReadInput } from "./handoff"
import {
  analyzeImprove,
  buildInvestigationPrompt,
  extractStreamingProposalTitles,
  formatImproveReport,
  ImproveCancelledError,
  type ImproveProgressEvent,
  type ImproveReport,
  type ImproveScope,
  type ImproveSynthesizer,
} from "./improve"
import * as gitOps from "./git"
import { buildPrompt, parseReply, parseWriter, parseWriterConfig } from "./writer"
import { newId } from "./ids"
import {
  adoptInstructions,
  inspectInstructions,
  readInstructionsConfigFile,
  refreshManagedInstructions,
  syncInstructions,
  unlinkInstructions,
  type InstructionAdoptResult,
  type InstructionSyncResult,
  type InstructionsOptions,
  type InstructionsStatusReport,
} from "./instructions"
import {
  adoptSkill,
  inspectSkills,
  readSkillsConfigFile,
  refreshManagedSkills,
  syncSkills,
  toggleSkill,
  unlinkSkills,
  type SkillAdoptResult,
  type SkillSyncResult,
  type SkillToggleResult,
  type SkillsOptions,
  type SkillsStatusReport,
} from "./skills"
import { parseMcp, type McpServer } from "./mcp"
import { modeOf, parseRules, parseSandbox, persistRules, resolveSandbox, type Mode, type ResolvedSandbox, type Rule } from "./permissions"
import { parsePeriod } from "./stats"
import { PluginManager, type MiToolContext, type PluginInventory, type PluginUiRequest } from "./plugins"
import {
  execWithSecrets,
  httpWithSecrets,
  SecretVault,
  writeEnvWithSecrets,
  type SecretInput,
  type SecretKind,
  type SecretMetadata,
  type SecretReply,
  type SecretRequestPayload,
  type SecretScope,
} from "./secrets"
import {
  buildSudoEnv,
  ensureSudoShim,
  execSudo,
  parseSudoPromptMode,
  removeAskpassScript,
  stripSudoPrefix,
  sudoCommandResources,
  writeAskpassScript,
  type SudoReply,
  type SudoRequestPayload,
} from "./sudo"
import { LiveSession, type PromptInput } from "./session"
import { Store, type SessionRecord } from "./store"
import { TrustStore, type ProjectTrustStatus } from "./trust"
import { ZERO_TOKENS, type SessionView } from "./view"
import { createWorktree, parseWorktreeSettings, planCleanup, removeWorktree, repoRoot } from "./worktrees"

export interface CoreOptions {
  readonly dataDir: string
  /** `~/.config/mi/config.json`: its `permissions` are read for each decision, its `mcp` for each harness session. */
  readonly configFile: string
  readonly log: (message: string, extra?: unknown) => void
  /** Drivers to use instead of the built-in ones (tests). */
  readonly drivers?: ReadonlyArray<Driver>
  /** Override how long an idle session stays live in memory (tests). */
  readonly idleCloseMs?: number
  /** Maximum number of idle sessions that may keep a live harness subprocess open simultaneously (default 2). */
  readonly maxIdleDrivers?: number
  /** Override the grace period before fallback title generation runs (tests). */
  readonly titleDelayMs?: number
  /** Override how often live session diffs flush to listeners (tests). */
  readonly flushMs?: number
  /** Override the SQLite database path (e.g. `":memory:"` in tests). */
  readonly dbFile?: string
  /** The user's subagent presets; `<config>/agents` by default. */
  readonly agentsDir?: string
}

export interface HarnessEntry {
  readonly id: string
  readonly name: string
  /** The last check (`checkedAt` 0: never checked, only what Mi knows without starting it). */
  readonly status: HarnessStatus
}

export interface CreateInput {
  readonly id?: string
  readonly directory: string
  /** The directory Mi was started in, when the session works in a worktree of it. */
  readonly project?: string
  readonly harness?: string
  readonly model?: string
  readonly variant?: string
  readonly agent?: string
  readonly customAgent?: string
  readonly mode: Mode
  readonly title?: string
  /** The session whose agent starts this one as a subagent. */
  readonly parent?: string
  /** Allows cross-project `session_read` (used by developer-scoped / all-project `/improve` investigations). */
  readonly allowCrossProjectRead?: boolean
}

/** Events about sessions carry the project they belong to, so each TUI follows its own. */
export type HostEvent = CoreEvent & { readonly project?: string }

export class Core {
  readonly store: Store
  readonly checkpoints: Checkpoints
  readonly trust: TrustStore
  readonly secrets: SecretVault
  readonly plugins: PluginManager
  private readonly drivers = new Map<string, Driver>()
  private readonly builtinDriverIds: ReadonlySet<string>
  private readonly customDriversEnabled: boolean
  private readonly customDriverSignatures = new Map<string, string>()
  private customHarnessesStamp: string | undefined
  private readonly live = new Map<string, LiveSession>()
  private readonly listeners = new Set<(events: ReadonlyArray<HostEvent>) => void>()
  private readonly statusFile: string
  private statuses: Record<string, HarnessStatus>
  /** Where the host serves Mi's MCP server (`/mcp/<token>`); unset, harnesses don't get it. */
  mcpEndpoint: string | undefined
  /** Where the host serves Mi's SUDO_ASKPASS endpoint (`/sudo/askpass/<token>`). */
  sudoEndpoint: string | undefined
  /** Command prefix invoked by generated SUDO_ASKPASS wrapper scripts (`[mi, "askpass"]` or `[bun, askpass.ts]`). */
  askpassCommand: ReadonlyArray<string> | undefined
  /** Lazily created directory holding Mi's `sudo` PATH shim (`null` = not yet resolved). */
  private sudoShimDir: string | undefined | null = null
  /** Each session's token for Mi's MCP server, and back. */
  private readonly mcpTokens = new Map<string, string>()
  private readonly mcpSessions = new Map<string, string>()
  /** Each session's token and wrapper script for transparent SUDO_ASKPASS. */
  private readonly sudoTokens = new Map<string, string>()
  private readonly sudoSessions = new Map<string, string>()
  private readonly sudoScripts = new Map<string, string>()
  /** Recent askpass attempts per session to detect wrong-password retries from `sudo -A`. */
  private readonly lastAskpass = new Map<string, { at: number; command?: string; attempt: number }>()
  /** Pending masked-secret modal requests waiting on user submission. */
  private readonly pendingSecrets = new Map<
    string,
    { readonly payload: SecretRequestPayload; readonly resolve: (reply: SecretReply | undefined) => void }
  >()
  /** Pending built-in sudo modal requests waiting on user confirmation/password. */
  private readonly pendingSudo = new Map<
    string,
    { readonly payload: SudoRequestPayload; readonly resolve: (reply: SudoReply | undefined) => void }
  >()
  /** Pending plugin custom UI modal requests waiting on TUI plugin replies. */
  private readonly pendingPluginUis = new Map<
    string,
    { readonly payload: PluginUiRequest; readonly resolve: (result: unknown) => void }
  >()
  /** In-flight `/improve` runs that can be cancelled by `runId`. */
  private readonly improveRuns = new Map<string, AbortController>()
  /** Optional live driver event observers for hidden utility turns (e.g. `/improve` synthesis progress). */
  private readonly utilityObservers = new Map<string, (event: DriverEvent) => void>()
  /** mtime/size-keyed JSON cache for `config.json` and `.mi/permissions*.json` to avoid re-reading on every tool call. */
  private readonly jsonFileCache = new Map<string, { mtimeMs: number; size: number; value: unknown }>()

  constructor(private readonly options: CoreOptions) {
    this.store = new Store(options.dbFile ?? (process.env.MI_DB || path.join(options.dataDir, "mi.db")))
    this.checkpoints = new Checkpoints({ dataDir: options.dataDir, log: options.log })
    this.trust = new TrustStore(options.dataDir)
    this.secrets = new SecretVault()
    this.plugins = new PluginManager(path.dirname(options.configFile), this.trust, options.log)
    const builtIn =
      options.drivers ?? [
        new ClaudeDriver(),
        new CodexDriver(),
        new AntigravityDriver(),
        new CopilotDriver(),
        new OpenCodeDriver(),
        new PiDriver(),
        new CursorDriver(),
        new MuseDriver(),
        new KiroDriver(),
        new FxDriver(),
      ]
    for (const driver of builtIn) this.drivers.set(driver.id, driver)
    this.builtinDriverIds = new Set(builtIn.map((driver) => driver.id))
    this.customDriversEnabled = options.drivers === undefined
    this.syncCustomHarnesses()
    this.statusFile = path.join(options.dataDir, "harnesses.json")
    this.statuses = readJson(this.statusFile) ?? {}
    // Utility turns a stopped host left behind.
    for (const id of this.store.utilitySessionIds()) this.store.deleteSession(id)
    // Refresh already-managed generated instruction files and skill symlinks if sources changed.
    this.refreshManagedInstructionsSafe()
    this.refreshManagedSkillsSafe()
  }

  // ── Events ───────────────────────────────────────────────────────────────────────────────

  subscribe(listener: (events: ReadonlyArray<HostEvent>) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(events: ReadonlyArray<HostEvent>) {
    for (const listener of this.listeners) listener(events)
  }

  /** Whether any session is running a turn: the host stays up for it. */
  get working() {
    return [...this.live.values()].some((session) => session.busy) || this.pendingSudo.size > 0
  }

  // ── Harnesses ────────────────────────────────────────────────────────────────────────────

  /** Every harness with its last check, or what Mi knows without starting it. */
  harnesses(): HarnessEntry[] {
    this.syncCustomHarnesses()
    return [...this.drivers.values()].map((driver) => ({ id: driver.id, name: driver.name, status: this.statuses[driver.id] ?? driver.known() }))
  }

  /** Syncs custom ACP harnesses from `config.json` (`harnesses`) when the file changes. */
  private syncCustomHarnesses() {
    if (!this.customDriversEnabled) return
    let stamp = "missing"
    try {
      const info = statSync(this.options.configFile)
      stamp = `${info.mtimeMs}:${info.size}`
    } catch {}
    if (this.customHarnessesStamp === stamp) return
    this.customHarnessesStamp = stamp
    const config = stamp === "missing" ? undefined : readJson<Record<string, unknown>>(this.options.configFile)
    const { harnesses, invalid } = parseCustomHarnesses(config?.harnesses, this.builtinDriverIds)
    if (invalid) this.options.log("custom harness entries that aren't valid were skipped", { invalid })
    const wanted = new Set<string>()
    let statusesChanged = false
    for (const item of harnesses) {
      wanted.add(item.id)
      const signature = JSON.stringify(item)
      if (this.customDriverSignatures.get(item.id) === signature && this.drivers.has(item.id)) continue
      if (this.customDriverSignatures.has(item.id) && item.id in this.statuses) {
        delete this.statuses[item.id]
        statusesChanged = true
      }
      this.customDriverSignatures.set(item.id, signature)
      this.drivers.set(item.id, new CustomAcpDriver(item))
    }
    for (const id of [...this.customDriverSignatures.keys()]) {
      if (wanted.has(id)) continue
      this.customDriverSignatures.delete(id)
      this.drivers.delete(id)
      if (id in this.statuses) {
        delete this.statuses[id]
        statusesChanged = true
      }
    }
    if (statusesChanged) this.saveStatuses()
  }

  /** Checks a harness (its CLI starts; no prompt is sent) and remembers what it reported. */
  async checkHarness(id: string): Promise<HarnessEntry> {
    const driver = this.requireDriver(id)
    const status = await driver.status({ refresh: true })
    this.statuses[id] = status
    this.saveStatuses()
    this.emit([
      { type: "provider.updated", data: {} },
      { type: "model.updated", data: {} },
      { type: "command.updated", data: {} },
      { type: "skill.updated", data: {} },
    ])
    return { id, name: driver.name, status }
  }

  /** Plan windows a harness reported mid-session: they update its status for `/usage` and the sidebar. */
  private limits(harness: string, windows: ReadonlyArray<UsageWindow>) {
    const status = this.statuses[harness] ?? this.drivers.get(harness)?.known()
    if (!status) return
    const merged = [...(status.limits ?? []).filter((item) => !windows.some((window) => window.id === item.id)), ...windows]
    this.statuses[harness] = { ...status, limits: merged }
    this.saveStatuses()
    this.emit([{ type: "provider.updated", data: {} }])
  }

  /** Slash commands a harness reported mid-session (ACP harnesses only report them per session): the TUI lists them. */
  private commands(harness: string, commands: ReadonlyArray<CommandInfo>) {
    const status = this.statuses[harness] ?? this.drivers.get(harness)?.known()
    if (!status || JSON.stringify(status.commands ?? []) === JSON.stringify(commands)) return
    this.statuses[harness] = { ...status, commands }
    this.saveStatuses()
    this.emit([{ type: "command.updated", data: {} }])
  }

  /** A model's context window, as its harness reported it mid-session: the context meter reads it. */
  private contextWindow(harness: string, model: string, window: number) {
    const status = this.statuses[harness] ?? this.drivers.get(harness)?.known()
    const known = status?.models.find((item) => item.id === model)
    if (!status || !known || known.contextWindow === window) return
    this.statuses[harness] = { ...status, models: status.models.map((item) => (item === known ? { ...item, contextWindow: window } : item)) }
    this.saveStatuses()
    this.emit([{ type: "model.updated", data: {} }])
  }

  private saveStatuses() {
    const temporary = `${this.statusFile}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(this.statuses, null, 2))
    renameSync(temporary, this.statusFile)
  }

  private requireDriver(id: string) {
    this.syncCustomHarnesses()
    const driver = this.drivers.get(id)
    if (!driver) throw new Error(`Mi has no harness "${id}"`)
    return driver
  }

  // ── Sessions ─────────────────────────────────────────────────────────────────────────────

  /** Sessions newest first: of a project, or all. */
  sessions(project?: string): SessionInfo[] {
    const records = project === undefined ? this.store.sessions() : this.store.sessionsByProject(project)
    return records
      .filter((record) => !record.utility && (project === undefined || (record.project ?? record.directory) === project))
      .map((record) => this.live.get(record.id)?.info() ?? infoOf(record))
  }

  /** Sessions running a turn. */
  active(): string[] {
    return [...this.live.values()].filter((session) => session.busy).map((session) => session.id)
  }

  session(id: string): LiveSession {
    const open = this.live.get(id)
    if (open) return open
    const record = this.store.session(id)
    if (!record) throw new NotFound("SessionNotFoundError", `Session not found: ${id}`)
    const session = new LiveSession(record, {
      store: this.store,
      checkpoints: this.checkpoints,
      driver: (harness) => {
        this.syncCustomHarnesses()
        const raw = this.drivers.get(harness)
        const observer = this.utilityObservers.get(id)
        if (!raw || !observer) return raw
        return {
          ...raw,
          start: (startInput, host) =>
            raw.start(startInput, {
              ...host,
              emit: (event) => {
                observer(event)
                host.emit(event)
              },
            }),
        }
      },
      rules: (directory) => this.rules(directory),
      sandbox: (access) => this.sandbox(access),
      persistPermission: (scope, directory, entries) => this.persistPermission(scope, directory, entries),
      generateTitle: (input) => this.generateTitle(record.id, input),
      ...(this.options.titleDelayMs === undefined ? {} : { titleDelayMs: this.options.titleDelayMs }),
      ...(this.options.flushMs === undefined ? {} : { flushMs: this.options.flushMs }),
      mcpServers: () => this.mcpServers(record),
      sudoEnv: (basePath) => this.sudoEnv(record, basePath),
      isSelfAuthorizedTool: async (toolName, directory) => {
        const config = await this.readConfig()
        const tools = await this.plugins.tools(directory, config, { isSubagent: Boolean(record.parent) })
        return tools.some((tool) => tool.mcpName === toolName && tool.permission === "self")
      },
      onTurnStarted: (input) => {
        void this.readConfig().then((config) => this.plugins.emitHook("turn.started", input, record.project ?? record.directory, config))
      },
      onTurnCompleted: (input) => {
        void this.readConfig().then((config) => this.plugins.emitHook("turn.completed", input, record.project ?? record.directory, config))
      },
      onToolCompleted: (input) => {
        void this.readConfig().then((config) => this.plugins.emitHook("tool.completed", input, record.project ?? record.directory, config))
      },
      customAgent: (name, harness) => this.startAgent(record, name, harness),
      limits: (harness, windows) => this.limits(harness, windows),
      commands: (harness, commands) => this.commands(harness, commands),
      contextWindow: (harness, model, window) => this.contextWindow(harness, model, window),
      createChild: (input) => {
        const info = this.create({
          directory: record.directory,
          ...(record.project ? { project: record.project } : {}),
          harness: input.harness,
          model: input.model,
          mode: record.mode,
          title: input.title,
          ...(input.agent ? { agent: input.agent } : {}),
          parent: input.parent,
        })
        return this.session(info.id)
      },
      openSession: (childId) => {
        try {
          return this.session(childId)
        } catch {
          return undefined
        }
      },
      emit: (events) => record.utility || this.emit(events.map((event) => ({ ...event, project: record.project ?? record.directory }))),
      onIdle: () => {
        if (this.live.get(id) === session) {
          this.live.delete(id)
          const token = this.mcpTokens.get(id)
          if (token) {
            this.mcpTokens.delete(id)
            this.mcpSessions.delete(token)
          }
          this.cleanupSudoSession(id)
        }
      },
      onDriverActivity: () => this.evictExcessIdleDrivers(id),
      ...(this.options.idleCloseMs === undefined ? {} : { idleCloseMs: this.options.idleCloseMs }),
      log: this.options.log,
    })
    this.live.set(id, session)
    return session
  }

  /** Closes the least-recently-used idle harness subprocesses when more than `maxIdleDrivers` stay open at once. */
  private evictExcessIdleDrivers(protectId?: string) {
    const limit = this.options.maxIdleDrivers ?? 2
    if (limit < 0 || !Number.isFinite(limit)) return
    const idleWithDriver: LiveSession[] = []
    for (const s of this.live.values()) {
      if (s.hasDriver && s.canEvictIdle) idleWithDriver.push(s)
    }
    const excessCount = idleWithDriver.length - limit
    if (excessCount <= 0) return
    const candidates = idleWithDriver
      .filter((s) => limit === 0 || s.id !== protectId)
      .sort((a, b) => (a.idleAt ?? 0) - (b.idleAt ?? 0))
    for (const target of candidates.slice(0, excessCount)) {
      void target.evictIdle().catch((error: unknown) => this.options.log("evicting excess idle driver failed", { session: target.id, error: String(error) }))
    }
  }

  view(id: string): SessionView {
    return this.session(id).view()
  }

  /** Lightweight read methods that avoid hydrating idle sessions into memory. */
  info(id: string): SessionInfo {
    const live = this.live.get(id)
    if (live) return live.info()
    const record = this.store.session(id)
    if (!record) throw new NotFound("SessionNotFoundError", `Session not found: ${id}`)
    return infoOf(record)
  }

  messages(id: string): SessionMessageInfo[] {
    const live = this.live.get(id)
    if (live) return [...live.view().messages]
    const record = this.store.session(id)
    if (!record) throw new NotFound("SessionNotFoundError", `Session not found: ${id}`)
    return this.store.messages(id)
  }

  message(id: string, messageID: string): SessionMessageInfo | undefined {
    return this.messages(id).find((item) => item.id === messageID)
  }

  permissions(id: string) {
    const live = this.live.get(id)
    if (live) return live.view().permissions
    if (!this.store.session(id)) throw new NotFound("SessionNotFoundError", `Session not found: ${id}`)
    return []
  }

  forms(id: string) {
    const live = this.live.get(id)
    if (live) return live.view().forms
    if (!this.store.session(id)) throw new NotFound("SessionNotFoundError", `Session not found: ${id}`)
    return []
  }

  inbox(id: string) {
    const live = this.live.get(id)
    if (live) return live.view().queued
    if (!this.store.session(id)) throw new NotFound("SessionNotFoundError", `Session not found: ${id}`)
    return []
  }

  async createForAgent(input: CreateInput): Promise<SessionInfo> {
    const projectDir = input.project ?? input.directory
    let preset: CustomAgent | undefined
    let resolvedAgent: string
    if (input.customAgent) {
      preset = (await this.agents(projectDir)).agents.find((item) => item.name === input.customAgent)
      if (!preset) throw new NotFound("AgentNotFoundError", `Unknown agent "${input.customAgent}"`)
      if (input.agent && !BUILT_IN_AGENTS.includes(input.agent)) {
        throw new NotFound("AgentNotFoundError", `Primary mode must be build or plan (got "${input.agent}")`)
      }
      resolvedAgent = input.agent ?? preset.mode
    } else if (input.agent && !BUILT_IN_AGENTS.includes(input.agent)) {
      preset = (await this.agents(projectDir)).agents.find((item) => item.name === input.agent)
      if (!preset) throw new NotFound("AgentNotFoundError", `Unknown agent "${input.agent}"`)
      resolvedAgent = preset.mode
    } else {
      resolvedAgent = input.agent ?? "build"
    }

    let harness = input.harness
    let fallback: { harness: string; model?: string } | undefined
    if (!harness) {
      if (preset?.harness) {
        const entry = this.harnesses().find((item) => item.id === preset.harness)
        if (!entry || !usable(entry)) {
          throw new NotFound("HarnessNotFoundError", `Harness "${preset.harness}" configured by agent "${preset.name}" is not available`)
        }
        harness = preset.harness
      } else {
        fallback = this.defaultUsableAgent(input.directory)
        harness = fallback?.harness ?? this.harnesses()[0]?.id
        if (!harness) throw new Error("No harness is available to create a session")
      }
    }

    const presetModel = preset?.model && (!preset.harness || preset.harness === harness) ? preset.model : undefined
    const model = input.model ?? presetModel ?? (!input.harness && !preset?.harness ? fallback?.model : undefined) ?? this.defaultModel(harness)
    const variant = input.variant ?? preset?.effort

    return this.create({
      ...input,
      harness,
      model,
      ...(variant ? { variant } : {}),
      agent: resolvedAgent,
      customAgent: preset?.name,
    })
  }

  create(input: CreateInput & { readonly harness: string; readonly model: string; customAgent?: string }): SessionInfo {
    this.requireDriver(input.harness)
    const now = Date.now()
    const record: SessionRecord = {
      id: input.id ?? newId("ses"),
      directory: input.directory,
      ...(input.project && input.project !== input.directory ? { project: input.project } : {}),
      title: input.title ?? "New session",
      ...(input.title ? { named: true } : {}),
      ...(input.parent ? { parent: input.parent } : {}),
      harness: input.harness,
      model: input.model,
      ...(input.variant ? { variant: input.variant } : {}),
      agent: input.agent ?? "build",
      ...(input.customAgent ? { customAgent: input.customAgent } : {}),
      ...(input.allowCrossProjectRead ? { allowCrossProjectRead: true } : {}),
      mode: input.mode,
      created: now,
      updated: now,
      approved: [],
      natives: [],
      tokens: ZERO_TOKENS,
      cost: 0,
    }
    if (this.store.session(record.id)) throw new Error(`Session ${record.id} exists already`)
    this.store.saveSession(record)
    const session = this.session(record.id)
    session.flush()
    this.emit([{ type: "session.created", data: { sessionID: record.id, ...sessionCreated(session.info()) }, location: { directory: record.directory }, project: record.project ?? record.directory }])
    if (!record.utility) {
      void this.readConfig().then((config) =>
        this.plugins.emitHook(
          "session.created",
          { sessionId: record.id, directory: record.directory, harness: record.harness, model: record.model },
          record.project ?? record.directory,
          config,
        ),
      )
    }
    return session.info()
  }

  prompt(id: string, input: PromptInput) {
    this.refreshManagedInstructionsSafe()
    return this.session(id).prompt(input)
  }

  async delete(id: string) {
    const session = this.live.get(id)
    const record = session?.record ?? this.store.session(id)
    if (!record) return
    for (const childId of this.store.childSessionIds(id)) await this.delete(childId)
    this.secrets.clear(id)
    for (const [reqId, pending] of [...this.pendingSecrets]) {
      if (pending.payload.sessionID === id) {
        this.pendingSecrets.delete(reqId)
        pending.resolve(undefined)
      }
    }
    for (const [reqId, pending] of [...this.pendingPluginUis]) {
      if (pending.payload.sessionID === id) {
        this.pendingPluginUis.delete(reqId)
        pending.resolve(undefined)
      }
    }
    for (const [reqId, pending] of [...this.pendingSudo]) {
      if (pending.payload.sessionID === id) {
        this.pendingSudo.delete(reqId)
        pending.resolve(undefined)
      }
    }
    await session?.dispose()
    this.live.delete(id)
    const token = this.mcpTokens.get(id)
    if (token) {
      this.mcpTokens.delete(id)
      this.mcpSessions.delete(token)
    }
    this.cleanupSudoSession(id)
    this.store.deleteSession(id)
    if (!record.utility) {
      this.emit([{ type: "session.deleted", data: { sessionID: id }, location: { directory: record.directory }, project: record.project ?? record.directory }])
      void this.readConfig().then((config) =>
        this.plugins.emitHook("session.closed", { sessionId: id, directory: record.directory }, record.project ?? record.directory, config),
      )
    }
  }

  /** Moves a session to another directory (a worktree of its project, or back). */
  async move(id: string, directory: string) {
    const session = this.session(id)
    if (session.busy) throw new Error("Stop the session before moving it")
    let info: ReturnType<typeof statSync>
    try {
      info = statSync(directory)
    } catch {
      throw new Error(`${directory} does not exist`)
    }
    if (!info.isDirectory()) throw new Error(`${directory} is not a directory`)
    if (session.record.directory === directory) return
    const project = session.record.project ?? session.record.directory
    if (directory !== project) session.record.project = project
    else delete session.record.project
    session.record.directory = directory
    await session.closeDriver()
    session.save(true)
    session.flush()
  }

  // ── Worktrees ────────────────────────────────────────────────────────────────────────────

  private worktreeQueue: Promise<unknown> = Promise.resolve()

  /** Creates a worktree of `project` where `worktrees.location` says, and remembers it for cleanup. */
  async createWorktree(input: { project: string; name?: string; branch?: string; from?: string; directory?: string }) {
    const settings = parseWorktreeSettings((await this.readConfig())?.worktrees)
    const record = await createWorktree({ ...input, dataDir: this.options.dataDir, settings })
    this.store.saveWorktree(record)
    return { directory: record.directory, branch: record.branch }
  }

  /**
   * Mi's `worktree` tool: validates the requested branch (with `worktrees.branchPrefix`), checks `git.worktree`,
   * creates the tracked worktree, and moves the session into it once its current turn ends.
   */
  private async worktreeFor(session: LiveSession, input: { branch: string; base?: string }, signal: AbortSignal) {
    const created = await this.agentWorktree(session, input, signal)
    void this.moveAfterTurn(session, created.directory)
    return `Created worktree ${created.directory} on branch ${created.branch} (from ${created.base}). The session moves into it when this turn ends; uncommitted changes stay where they are. End your turn now.`
  }

  /** A worktree an agent or subagent asked for: validates the branch name, checks `git.worktree`, and tracks it for cleanup. */
  private async agentWorktree(session: LiveSession, input: { branch: string; base?: string }, signal: AbortSignal) {
    const cwd = session.record.directory
    const base = input.base ?? "HEAD"
    const from = (await gitOps.run(cwd, "git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`]).catch(() => "")).trim()
    if (!from) throw new Error(input.base ? `Unknown base ${base}` : "Worktrees need a Git repository with at least one commit")
    const rawBranch = input.branch.trim()
    if (!rawBranch) throw new Error("`branch` is required")
    await gitOps.run(cwd, "git", ["check-ref-format", "--branch", rawBranch]).catch(() => {
      throw new Error(`Invalid git branch name: ${rawBranch}`)
    })
    const { branchPrefix } = parseWorktreeSettings((await this.readConfig())?.worktrees)
    const name = branchPrefix && rawBranch.startsWith(branchPrefix) ? rawBranch.slice(branchPrefix.length) : rawBranch
    const branch = `${branchPrefix}${name}`
    await session.authorize("git.worktree", [branch], signal)
    const created = await this.createWorktree({ project: session.record.project ?? session.record.directory, name, branch, from })
    return { ...created, base, from }
  }

  /** Moves the session once it has no turn running (a queued prompt that starts first runs before the move). */
  private async moveAfterTurn(session: LiveSession, directory: string) {
    try {
      while (session.busy) await session.waitForIdle(MOVE_WAIT_MS)
      await this.move(session.id, directory)
    } catch (error) {
      this.options.log("moving the session into its new worktree failed", { session: session.id, directory, error: String(error) })
    }
  }

  /**
   * Cleans up the worktrees Mi created (of `project`'s repository, or all) under `worktrees.cleanup`, or only says what
   * would go (`apply: false`). A manual cleanup with `cleanup: "never"` removes merged ones.
   */
  cleanupWorktrees(input: { project?: string; apply: boolean; manual?: boolean }) {
    const run = this.worktreeQueue.then(async () => {
      const settings = parseWorktreeSettings((await this.readConfig())?.worktrees)
      const policy = input.manual && settings.cleanup === "never" ? "merged" : settings.cleanup
      const repo = input.project ? await repoRoot(input.project) : undefined
      if (input.project && !repo) return { remove: [], kept: [], removed: [], failed: [] }
      const records = this.store.worktrees().filter((record) => !repo || record.repo === repo)
      const sessions = this.store.sessions()
      const inside = (root: string, directory: string) => directory === root || directory.startsWith(root + path.sep)
      const plan = await planCleanup({
        records,
        policy,
        keepDirty: settings.keepDirty,
        lastActivity: (directory) => Math.max(0, ...sessions.filter((record) => inside(directory, record.directory)).map((record) => record.updated)),
        busy: (directory) => [...this.live.values()].some((session) => session.busy && inside(directory, session.record.directory)),
      })
      for (const directory of plan.forgotten) this.store.deleteWorktree(directory)
      const removed: string[] = []
      const failed: Array<{ directory: string; error: string }> = []
      if (input.apply)
        for (const candidate of plan.remove) {
          try {
            await removeWorktree(candidate)
            this.store.deleteWorktree(candidate.directory)
            removed.push(candidate.directory)
          } catch (error) {
            failed.push({ directory: candidate.directory, error: error instanceof Error ? error.message : String(error) })
          }
        }
      if (removed.length || failed.length) this.options.log("worktree cleanup", { removed, failed })
      return { remove: plan.remove, kept: plan.kept, removed, failed }
    })
    this.worktreeQueue = run.catch(() => undefined)
    return run
  }

  /**
   * A new session with the conversation up to (not including) the prompt `before`, or all of it. Each harness
   * session behind it is copied (where the harness can), so the two sessions go their own ways.
   */
  async fork(id: string, before?: string): Promise<SessionInfo> {
    this.syncCustomHarnesses()
    const source = this.session(id)
    await source.settled()
    const index = before === undefined ? source.messages.length : source.messages.findIndex((message) => message.id === before)
    if (index < 0) throw new NotFound("MessageNotFoundError", "Only your own prompts can start a fork")
    const messages = source.messages.slice(0, index)
    const turns = source.turnsBefore(index)
    const removed = source.messages.slice(index).map((message) => message.id)
    const laterTurns = this.store.turns(id).filter((turn) => removed.includes(turn.messageID))
    const natives = []
    for (const native of source.record.natives) {
      if (native.seen === 0) continue
      // Where this harness's conversation stood at the cut: before its first removed turn, else its latest.
      const firstRemoved = laterTurns.filter((turn) => turn.harness === native.harness).sort((a, b) => removed.indexOf(a.messageID) - removed.indexOf(b.messageID))[0]
      const upTo = firstRemoved ? firstRemoved.checkpointBefore : native.checkpoint
      const driver = this.drivers.get(native.harness)
      // A harness that can't copy up to a point gets the transcript handed to a fresh session instead.
      if (firstRemoved && (!upTo || driver?.capabilities?.forkAt === false)) continue
      const copy = await driver?.fork?.({ directory: source.record.directory, id: native.id, ...(upTo ? { upTo } : {}) }).catch((error: unknown) => {
        this.options.log("fork of the harness session failed; the fork hands it the transcript instead", { error: String(error) })
        return undefined
      })
      if (copy)
        natives.push({
          harness: native.harness,
          id: copy,
          seen: Math.min(native.seen, index),
          ...(upTo ? { checkpoint: upTo } : {}),
          ...(native.agent ? { agent: native.agent } : {}),
          ...(!firstRemoved && native.cost !== undefined ? { cost: native.cost } : {}),
        })
    }
    const info = this.create({
      directory: source.record.directory,
      ...(source.record.project ? { project: source.record.project } : {}),
      harness: source.record.harness,
      model: source.record.model,
      ...(source.record.variant ? { variant: source.record.variant } : {}),
      agent: source.record.agent,
      customAgent: source.record.customAgent,
      mode: source.record.mode,
      title: `Fork of ${source.record.title}`,
    })
    const fork = this.session(info.id)
    fork.record.natives = natives
    fork.record.approved = [...source.record.approved]
    fork.messages = messages
    fork.save(true)
    for (const turn of turns) this.store.saveTurn({ ...turn, sessionID: info.id })
    fork.flush()
    return fork.info()
  }

  // ── Imports ──────────────────────────────────────────────────────────────────────────────

  /** The harnesses' own sessions Mi doesn't have yet, newest first: in a directory, or everywhere. */
  async nativeSessions(input: { directory?: string; limit?: number } = {}) {
    this.syncCustomHarnesses()
    const limit = input.limit ?? 50
    const known = new Set(this.store.sessions().flatMap((record) => record.natives.map((native) => `${native.harness}:${native.id}`)))
    const lists = await Promise.all(
      [...this.drivers.values()].map(async (driver) => {
        const status = this.statuses[driver.id]
        if (status && (!status.installed || status.signedIn === false)) return []
        const found = await driver.listNative?.({ ...(input.directory ? { directory: input.directory } : {}), limit }).catch((error: unknown) => {
          if (!isExpectedAuthError(error)) {
            this.options.log("listing a harness's sessions failed", { harness: driver.id, error: String(error) })
          }
          return []
        })
        return (found ?? []).map((session) => ({ ...session, harness: driver.id, harnessName: driver.name }))
      }),
    )
    return lists
      .flat()
      // A session whose directory is gone can't be continued.
      .filter((session) => !known.has(`${session.harness}:${session.id}`) && existsSync(session.directory))
      .sort((a, b) => b.updated - a.updated)
      .slice(0, limit)
  }

  /** Opens a harness's own session as a Mi session that continues it. */
  async importNative(input: { harness: string; id: string; directory: string; project?: string; mode: Mode; title?: string }) {
    const driver = this.requireDriver(input.harness)
    const existing = this.store.sessions().find((record) => record.natives.some((native) => native.harness === input.harness && native.id === input.id))
    if (existing) return this.session(existing.id).info()
    const native = (await driver.readNative?.({ directory: input.directory, id: input.id })) ?? []
    const status = this.statuses[input.harness] ?? (await driver.status())
    const info = this.create({
      directory: input.directory,
      ...(input.project ? { project: input.project } : {}),
      harness: input.harness,
      model: pickModel(native.findLast((message) => message.model)?.model, status),
      mode: input.mode,
      title: input.title ?? native.find((message) => message.role === "user")?.text?.split("\n")[0]?.slice(0, 100) ?? "Imported session",
    })
    const session = this.session(info.id)
    session.messages = importedMessages(native, session.record)
    const last = native.findLast((message) => message.role === "assistant")
    session.record.natives = [{ harness: input.harness, id: input.id, seen: session.messages.length, ...(last ? { checkpoint: last.id } : {}) }]
    session.record.imported = { harness: input.harness, id: input.id }
    session.save(true)
    session.flush()
    return session.info()
  }

  // ── Custom agents ────────────────────────────────────────────────────────────────────────

  private get agentsDir() {
    return this.options.agentsDir ?? path.join(path.dirname(this.options.configFile), "agents")
  }

  /** Built-in, user, and project agent presets (the project's win), with skipped files and why. */
  async agents(project?: string): Promise<{ agents: CustomAgent[]; warnings: string[] }> {
    const config = await this.readConfig()
    const subagents = parseSubagentsConfig(config?.subagents)
    const loaded = await loadAgents({
      user: this.agentsDir,
      ...(project ? { project: projectAgentsDir(project) } : {}),
      disabled: subagents.disabled,
    })
    if (loaded.warnings.length) this.options.log("agent files were skipped", { warnings: loaded.warnings })
    return loaded
  }

  /** `/agents`: subagent presets (built-in defaults + user + project, minus disabled ones). */
  async agentList(project?: string) {
    const loaded = await this.agents(project)
    return {
      agents: loaded.agents.map((agent) => ({
        name: agent.name,
        description: agent.description,
        mode: agent.mode,
        scope: agent.scope,
        ...(agent.harness ? { harness: agent.harness } : {}),
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.effort ? { effort: agent.effort } : {}),
        ...(agent.worktree ? { worktree: true } : {}),
        ...(agent.permissions?.some((r) => r.action === "edit" && r.effect === "deny") ? { readOnly: true } : {}),
      })),
      warnings: loaded.warnings,
    }
  }

  /** Primary workflow mode (`build` or `plan`); preserves any active `customAgent` preset. */
  async setAgent(id: string, name: string) {
    if (!BUILT_IN_AGENTS.includes(name)) throw new NotFound("AgentNotFoundError", `Primary mode must be build or plan (got "${name}"); start a new session or delegate with @${name}`)
    await this.session(id).update({ agent: name })
  }

  private async startAgent(record: SessionRecord, name: string, _harness: string): Promise<StartAgent | undefined> {
    const { agents } = await this.agents(record.project ?? record.directory)
    return agents.find((item) => item.name === name)
  }

  // ── Config ───────────────────────────────────────────────────────────────────────────────

  private async readJsonCached(file: string): Promise<unknown> {
    try {
      const info = await stat(file)
      const cached = this.jsonFileCache.get(file)
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.value
      const value = JSON.parse(await readFile(file, "utf8"))
      if (this.jsonFileCache.size >= 64 && !this.jsonFileCache.has(file)) {
        const oldest = this.jsonFileCache.keys().next().value
        if (oldest !== undefined) this.jsonFileCache.delete(oldest)
      }
      this.jsonFileCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, value })
      return value
    } catch {
      this.jsonFileCache.delete(file)
      return undefined
    }
  }

  private readConfig(): Promise<Record<string, unknown> | undefined> {
    return this.readJsonCached(this.options.configFile) as Promise<Record<string, unknown> | undefined>
  }

  /** The user's MCP servers, and Mi's own (for subagents, switch_harness, session_read, git, secrets, plugins, and custom tools). */
  private async mcpServers(record: SessionRecord): Promise<{ servers: McpServer[]; subagents: boolean; sessionTools: boolean; miMcp: boolean }> {
    const config = await this.readConfig()
    const { servers: parsedServers, invalid } = parseMcp(config?.mcp)
    if (invalid) this.options.log("mcp entries that aren't servers were skipped", { invalid })
    const reserved = parsedServers.some((server) => server.name === MI_SERVER)
    if (reserved) this.options.log(`mcp server name "${MI_SERVER}" is reserved by Mi and was ignored`, { server: MI_SERVER })
    const servers = reserved ? parsedServers.filter((server) => server.name !== MI_SERVER) : parsedServers
    if (!this.mcpEndpoint || record.utility) return { servers, subagents: false, sessionTools: false, miMcp: false }
    const isTopLevel = !record.parent
    const subagents = isTopLevel && parseSubagentsConfig(config?.subagents).enabled
    const sessionTools = isTopLevel
    const customTools = await this.plugins.tools(record.project ?? record.directory, config, { isSubagent: Boolean(record.parent) })
    const miMcp = isTopLevel || customTools.length > 0
    if (!miMcp) return { servers, subagents: false, sessionTools: false, miMcp: false }
    const mi: McpServer = { type: "remote", name: MI_SERVER, builtInMi: true, url: `${this.mcpEndpoint}/${this.mcpToken(record.id)}`, headers: {}, toolTimeout: MI_TOOL_TIMEOUT_S }
    return { servers: [...servers, mi], subagents, sessionTools, miMcp: true }
  }

  private async rules(directory: string): Promise<{ user: Rule[]; project: Rule[]; projectLocal: Rule[] }> {
    const config = await this.readConfig()
    const user = parseRules(config?.permissions)
    const sharedFile = path.join(directory, ".mi", "permissions.json")
    const localFile = path.join(directory, ".mi", "permissions.local.json")
    const project = parseRules(await this.readJsonCached(sharedFile))
    const projectLocal = parseRules(await this.readJsonCached(localFile))
    if (user.invalid || project.invalid || projectLocal.invalid) {
      this.options.log("permission entries that aren't rules were skipped", {
        user: user.invalid,
        project: project.invalid,
        projectLocal: projectLocal.invalid,
      })
    }
    return { user: user.rules, project: project.rules, projectLocal: projectLocal.rules }
  }

  private async sandbox(access: "full" | "project"): Promise<ResolvedSandbox> {
    const config = await this.readConfig()
    return resolveSandbox(parseSandbox(config?.sandbox), access)
  }

  private persistPermission(scope: "project" | "global", directory: string, entries: ReadonlyArray<Rule>) {
    const file = scope === "global" ? this.options.configFile : path.join(directory, ".mi", "permissions.local.json")
    persistRules(file, entries, { wrapped: scope === "global" })
    this.jsonFileCache.delete(file)
  }

  // ── Mi's MCP server ──────────────────────────────────────────────────────────────────────

  private mcpToken(session: string) {
    let token = this.mcpTokens.get(session)
    if (!token) {
      token = crypto.randomUUID()
      this.mcpTokens.set(session, token)
      this.mcpSessions.set(token, session)
    }
    return token
  }

  /** Resolves the root (top-level) session ID for a session or subagent so vault & modals stay unified. */
  private rootSessionId(sessionId: string): string {
    let current = sessionId
    const seen = new Set<string>()
    while (!seen.has(current)) {
      seen.add(current)
      const record = this.live.get(current)?.record ?? this.store.session(current)
      if (!record?.parent) break
      current = record.parent
    }
    return current
  }

  /** A request to Mi's MCP server with a session's token; undefined for an unknown token. */
  serveMcp(request: Request, token: string): Promise<Response> | undefined {
    const id = this.mcpSessions.get(token)
    if (!id || !this.store.session(id)) return undefined
    const session = this.session(id)
    const secretSessionId = this.rootSessionId(session.id)
    const projectDir = session.record.project ?? session.record.directory
    return (async () => {
      const config = await this.readConfig()
      const isTopLevel = !session.record.parent
      const subagentsEnabled = isTopLevel && parseSubagentsConfig(config?.subagents).enabled
      const { agents } = subagentsEnabled ? await this.agentList(projectDir) : { agents: [] }
      const secretOpCtx = {
        sessionId: secretSessionId,
        directory: session.record.directory,
        vault: this.secrets,
        authorize: (action: string, resources: ReadonlyArray<string>, signal?: AbortSignal) => session.authorize(action, resources, signal),
      }
      const registeredTools = await this.plugins.tools(projectDir, config, { isSubagent: Boolean(session.record.parent) })
      const customTools: CustomMcpTool[] = registeredTools.map((registered) => ({
        name: registered.mcpName,
        ...(registered.definition.title ? { title: registered.definition.title } : {}),
        description: registered.definition.description,
        inputSchema: registered.definition.inputSchema,
        ...(registered.definition.annotations ? { annotations: registered.definition.annotations as Record<string, unknown> } : {}),
        execute: async (args, signal) => {
          const ctx: MiToolContext = {
            sessionId: session.id,
            directory: session.record.directory,
            project: projectDir,
            harness: session.record.harness,
            model: session.record.model,
            signal,
            authorize: (action, resources) => session.authorize(action, resources, signal),
            askForm: (form) => session.askForm(form, signal),
            ui: {
              request: <T = unknown>(kind: string, payload: Record<string, unknown>) =>
                this.requestPluginUi<T>(session, registered.pluginId, kind, payload, signal),
            },
            secrets: {
              request: (input) => this.requestSecretValue(session, secretSessionId, input, signal),
              has: (name) => this.secrets.has(secretSessionId, name),
              list: () => this.secrets.list(secretSessionId),
              withSecrets: (names, fn) => this.secrets.withSecrets(secretSessionId, names, fn),
            },
            log: (message, extra) => this.options.log(`[tool:${registered.mcpName}] ${message}`, extra),
          }
          try {
            const raw = await registered.definition.execute(args, ctx)
            return this.secrets.scrub(secretSessionId, typeof raw === "string" ? raw : JSON.stringify(raw))
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            throw new Error(this.secrets.scrub(secretSessionId, msg))
          }
        },
      }))
      const delegation: Delegation = {
        harness: session.record.harness,
        harnesses: this.harnesses(),
        agents,
        ...(subagentsEnabled ? { subagent: (input, signal) => this.subagent(session, input, signal) } : {}),
        ...(isTopLevel
          ? {
              switchHarness: (input) => session.requestSwitch({ ...input, model: input.model ?? this.defaultModel(input.harness) }),
              readSession: (input) => this.readSessionFor(session, input),
              worktree: (input, signal) => this.worktreeFor(session, input, signal),
            }
          : {}),
        secrets: {
          request: async (input, signal) => {
            const stored = await this.requestSecretValue(session, secretSessionId, input, signal)
            if (!stored) return `User cancelled secret request for "${input.name}".`
            const loginNote = stored.kind === "login" && stored.hasUsername ? " (username + password)" : ""
            return `Stored secret "${stored.name}"${loginNote} in the session blind vault (scope: ${stored.scope}). The value is hidden from the model; use secrets_exec, secrets_write_env, or secrets_http by secret name.`
          },
          list: () => {
            const items = this.secrets.list(secretSessionId)
            if (items.length === 0) return "Session blind vault is empty. Call `secrets_request` to ask the user for a secret."
            return items
              .map((item) => {
                const exp = item.expiresAt ? `, expires in ${Math.max(0, Math.round((item.expiresAt - Date.now()) / 60_000))}m` : ""
                return `- ${item.name} (${item.kind}${item.hasUsername ? " with username" : ""}, scope=${item.scope}${exp})`
              })
              .join("\n")
          },
          exec: (input, signal) => execWithSecrets(input, secretOpCtx, signal),
          writeEnv: (input, signal) => writeEnvWithSecrets(input, secretOpCtx, signal),
          http: (input, signal) => httpWithSecrets(input, secretOpCtx, signal),
        },
        sudo: {
          exec: async (input, signal) => {
            const config = await this.readConfig()
            return execSudo(
              input,
              {
                sessionId: secretSessionId,
                directory: session.record.directory,
                harness: session.record.harness,
                promptMode: parseSudoPromptMode(config?.sudo),
                checkDeny: (action, resources) => session.checkDeny(action, resources),
                promptSudo: (req, sig) => this.requestSudo(session, secretSessionId, req, sig),
                scrub: (text) => this.secrets.scrub(secretSessionId, text),
              },
              signal,
            )
          },
        },
        customTools,
      }
      return serveMcp(request, delegation)
    })()
  }

  // ── Built-in Sudo Prompt & Transparent SUDO_ASKPASS ─────────────────────────────────────

  private sudoEnv(record: SessionRecord, basePath?: string): Record<string, string> | undefined {
    if (record.utility || process.platform === "win32" || !this.sudoEndpoint || !this.askpassCommand?.length) return undefined
    let token = this.sudoTokens.get(record.id)
    if (!token) {
      token = crypto.randomUUID()
      this.sudoTokens.set(record.id, token)
      this.sudoSessions.set(token, record.id)
    }
    const url = `${this.sudoEndpoint}/${token}`
    let askpassPath = this.sudoScripts.get(record.id)
    if (!askpassPath) {
      try {
        askpassPath = writeAskpassScript({
          dataDir: this.options.dataDir,
          token,
          url,
          askpassCommand: this.askpassCommand,
        })
        this.sudoScripts.set(record.id, askpassPath)
      } catch (error) {
        this.options.log("creating sudo askpass script failed", { error: String(error) })
        return undefined
      }
    }
    if (this.sudoShimDir === null) {
      try {
        this.sudoShimDir = ensureSudoShim(this.options.dataDir)
      } catch (error) {
        this.options.log("creating sudo shim failed", { error: String(error) })
        this.sudoShimDir = undefined
      }
    }
    return buildSudoEnv({
      ...(this.sudoShimDir ? { shimDir: this.sudoShimDir } : {}),
      askpassPath,
      url,
      ...(basePath !== undefined ? { basePath } : {}),
    })
  }

  private cleanupSudoSession(sessionId: string) {
    const token = this.sudoTokens.get(sessionId)
    if (token) {
      this.sudoTokens.delete(sessionId)
      this.sudoSessions.delete(token)
    }
    const script = this.sudoScripts.get(sessionId)
    if (script) {
      this.sudoScripts.delete(sessionId)
      removeAskpassScript(script)
    }
    this.lastAskpass.delete(sessionId)
  }

  /** Loopback HTTP handler for `POST /sudo/askpass/<token>` called by Mi's `SUDO_ASKPASS` helper. */
  serveSudoAskpass(request: Request, token: string): Promise<Response> | undefined {
    if (request.method !== "POST") return Promise.resolve(new Response(null, { status: 405, headers: { allow: "POST" } }))
    const id = this.sudoSessions.get(token)
    if (!id || !this.store.session(id)) return undefined
    const session = this.session(id)
    if (session.record.utility) return Promise.resolve(new Response("Forbidden", { status: 403 }))
    const rootId = this.rootSessionId(session.id)

    return (async () => {
      let body: { prompt?: unknown; command?: unknown; cwd?: unknown } = {}
      try {
        body = (await request.json()) as { prompt?: unknown; command?: unknown; cwd?: unknown }
      } catch {}
      const promptText = typeof body.prompt === "string" && body.prompt.trim() ? body.prompt.trim() : undefined
      const command = typeof body.command === "string" && body.command.trim() ? body.command.trim() : undefined
      const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : session.record.directory

      if (command) {
        const bare = stripSudoPrefix(command)
        const denied = await session.checkDeny("sudo", sudoCommandResources(bare))
        if (denied) return Response.json({ error: denied }, { status: 403 })
      }

      const now = Date.now()
      const prev = this.lastAskpass.get(session.id)
      const isRetry = Boolean(prev && now - prev.at < 10_000 && prev.command === command)
      const attempt = isRetry ? prev!.attempt + 1 : 1
      const error = isRetry ? `Incorrect password — try again (attempt ${attempt})` : undefined

      const reply = await this.requestSudo(
        session,
        rootId,
        {
          source: "askpass",
          ...(command ? { command } : {}),
          ...(promptText ? { reason: promptText } : {}),
          cwd,
          authenticated: false,
          ...(error ? { error } : {}),
          attempt,
        },
        request.signal,
      )
      if (!reply || reply.action !== "approve" || !reply.password) {
        this.lastAskpass.delete(session.id)
        return Response.json({ error: "Cancelled" }, { status: 403 })
      }
      this.lastAskpass.set(session.id, { at: Date.now(), command, attempt })
      return Response.json({ password: reply.password })
    })()
  }

  private requestSudo(
    session: LiveSession,
    rootSessionId: string,
    input: Omit<SudoRequestPayload, "id" | "sessionID" | "harness">,
    signal: AbortSignal,
  ): Promise<SudoReply | undefined> {
    if (signal.aborted || session.record.utility) return Promise.resolve(undefined)
    const id = newId("sud")
    const payload: SudoRequestPayload = {
      id,
      sessionID: rootSessionId,
      harness: session.record.harness,
      ...input,
    }
    const project = session.record.project ?? session.record.directory
    const location = { directory: session.record.directory }
    return new Promise<SudoReply | undefined>((resolve) => {
      let settled = false
      const done = (reply: SudoReply | undefined) => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        this.pendingSudo.delete(id)
        this.emit([{ type: "mi.sudo.resolved", data: { id, sessionID: rootSessionId }, location, project }])
        resolve(reply)
      }
      const onAbort = () => done(undefined)
      this.pendingSudo.set(id, { payload, resolve: done })
      signal.addEventListener("abort", onAbort, { once: true })
      this.emit([{ type: "mi.sudo.requested", data: { ...payload }, location, project }])
    })
  }

  pendingSudoRequests(sessionId?: string, project?: string): SudoRequestPayload[] {
    const target = sessionId ? this.rootSessionId(sessionId) : undefined
    return [...this.pendingSudo.values()]
      .filter((item) => {
        if (target && item.payload.sessionID !== target) return false
        if (project) {
          const rec = this.live.get(item.payload.sessionID)?.record ?? this.store.session(item.payload.sessionID)
          const itemProject = rec?.project ?? rec?.directory
          if (itemProject && itemProject !== project) return false
        }
        return true
      })
      .map((item) => item.payload)
  }

  replySudo(id: string, reply: SudoReply): boolean {
    const pending = this.pendingSudo.get(id)
    if (!pending) return false
    pending.resolve(reply)
    return true
  }

  // ── Built-in Blind Secrets & Plugin UI Requests ──────────────────────────────────────────

  private requestSecretValue(
    session: LiveSession,
    secretSessionId: string,
    input: { name: string; kind?: SecretKind; reason: string; scope?: SecretScope },
    signal: AbortSignal,
  ): Promise<SecretMetadata | undefined> {
    if (signal.aborted || session.record.utility) return Promise.resolve(undefined)
    const id = newId("sec")
    const payload: SecretRequestPayload = {
      id,
      sessionID: secretSessionId,
      name: input.name.trim(),
      kind: input.kind === "login" ? "login" : "secret",
      reason: input.reason.trim(),
      suggestedScope: input.scope ?? "session",
      harness: session.record.harness,
    }
    const project = session.record.project ?? session.record.directory
    const location = { directory: session.record.directory }
    return new Promise<SecretMetadata | undefined>((resolve) => {
      let settled = false
      const done = (reply: SecretReply | undefined) => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        this.pendingSecrets.delete(id)
        this.emit([{ type: "mi.secret.resolved", data: { id, sessionID: secretSessionId }, location, project }])
        if (!reply || reply.action !== "submit" || !reply.value) return resolve(undefined)
        try {
          const meta = this.secrets.set(secretSessionId, {
            name: payload.name,
            kind: payload.kind,
            value: reply.value,
            ...(reply.username ? { username: reply.username } : {}),
            scope: reply.scope ?? payload.suggestedScope,
          })
          this.emit([{ type: "mi.secret.updated", data: { sessionID: secretSessionId }, location, project }])
          resolve(meta)
        } catch {
          resolve(undefined)
        }
      }
      const onAbort = () => done(undefined)
      this.pendingSecrets.set(id, { payload, resolve: done })
      signal.addEventListener("abort", onAbort, { once: true })
      this.emit([{ type: "mi.secret.requested", data: { ...payload }, location, project }])
    })
  }

  pendingSecretRequests(sessionId?: string): SecretRequestPayload[] {
    const target = sessionId ? this.rootSessionId(sessionId) : undefined
    return [...this.pendingSecrets.values()]
      .map((item) => item.payload)
      .filter((item) => !target || item.sessionID === target)
  }

  replySecret(id: string, reply: SecretReply): boolean {
    const pending = this.pendingSecrets.get(id)
    if (!pending) return false
    pending.resolve(reply)
    return true
  }

  secretList(sessionId: string): SecretMetadata[] {
    return this.secrets.list(this.rootSessionId(sessionId))
  }

  secretSet(sessionId: string, input: SecretInput): SecretMetadata {
    const rootId = this.rootSessionId(sessionId)
    const meta = this.secrets.set(rootId, input)
    const record = this.store.session(rootId)
    if (record) {
      this.emit([
        {
          type: "mi.secret.updated",
          data: { sessionID: rootId },
          location: { directory: record.directory },
          project: record.project ?? record.directory,
        },
      ])
    }
    return meta
  }

  secretDelete(sessionId: string, name: string): boolean {
    const rootId = this.rootSessionId(sessionId)
    const deleted = this.secrets.delete(rootId, name)
    if (deleted) {
      const record = this.store.session(rootId)
      if (record) {
        this.emit([
          {
            type: "mi.secret.updated",
            data: { sessionID: rootId },
            location: { directory: record.directory },
            project: record.project ?? record.directory,
          },
        ])
      }
    }
    return deleted
  }

  secretClear(sessionId: string): number {
    const rootId = this.rootSessionId(sessionId)
    const count = this.secrets.clear(rootId)
    if (count > 0) {
      const record = this.store.session(rootId)
      if (record) {
        this.emit([
          {
            type: "mi.secret.updated",
            data: { sessionID: rootId },
            location: { directory: record.directory },
            project: record.project ?? record.directory,
          },
        ])
      }
    }
    return count
  }

  private requestPluginUi<T>(
    session: LiveSession,
    pluginId: string,
    kind: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<T | undefined> {
    if (signal.aborted || session.record.utility) return Promise.resolve(undefined)
    const id = newId("pui")
    const rootId = this.rootSessionId(session.id)
    const request: PluginUiRequest = { id, sessionID: rootId, pluginId, kind, payload }
    const project = session.record.project ?? session.record.directory
    const location = { directory: session.record.directory }
    return new Promise<T | undefined>((resolve) => {
      let settled = false
      const done = (value: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        this.pendingPluginUis.delete(id)
        this.emit([{ type: "mi.plugin.ui.resolved", data: { id, sessionID: rootId, pluginId }, location, project }])
        resolve(value as T | undefined)
      }
      const onAbort = () => done(undefined)
      this.pendingPluginUis.set(id, { payload: request, resolve: done })
      signal.addEventListener("abort", onAbort, { once: true })
      this.emit([{ type: "mi.plugin.ui.requested", data: { ...request }, location, project }])
    })
  }

  pendingPluginUiRequests(sessionId?: string): PluginUiRequest[] {
    const target = sessionId ? this.rootSessionId(sessionId) : undefined
    return [...this.pendingPluginUis.values()]
      .map((item) => item.payload)
      .filter((item) => !target || item.sessionID === target)
  }

  replyPluginUi(id: string, result: unknown): boolean {
    const pending = this.pendingPluginUis.get(id)
    if (!pending) return false
    pending.resolve(result)
    return true
  }

  // ── Plugins & Project Trust ──────────────────────────────────────────────────────────────

  async pluginInventory(project?: string): Promise<PluginInventory> {
    return this.plugins.inventory(project, await this.readConfig())
  }

  pluginTrustStatus(project: string): ProjectTrustStatus {
    return this.trust.status(project)
  }

  async pluginTrustApprove(project: string): Promise<PluginInventory> {
    this.trust.approve(project)
    await this.plugins.invalidate(project)
    const inventory = await this.pluginInventory(project)
    this.emit([{ type: "plugin.updated", data: { project: inventory.project }, location: { directory: project }, project }])
    return inventory
  }

  async pluginTrustRevoke(project: string): Promise<PluginInventory> {
    this.trust.revoke(project)
    await this.plugins.invalidate(project)
    const inventory = await this.pluginInventory(project)
    this.emit([{ type: "plugin.updated", data: { project: inventory.project }, location: { directory: project }, project }])
    return inventory
  }

  async pluginReload(project?: string): Promise<PluginInventory> {
    await this.plugins.invalidate(project)
    const inventory = await this.pluginInventory(project)
    if (project) this.emit([{ type: "plugin.updated", data: { project: inventory.project }, location: { directory: project }, project }])
    return inventory
  }

  async pluginRpc(pluginId: string, method: string, input: Record<string, unknown>, directory: string, sessionId?: string): Promise<unknown> {
    return this.plugins.invokeRpc(pluginId, method, input, { directory, ...(sessionId ? { sessionId } : {}) }, await this.readConfig())
  }

  // ── Global AGENTS.md Instructions Sync ───────────────────────────────────────────────────

  private instructionsOptions(): InstructionsOptions {
    const configDir = path.dirname(this.options.configFile)
    const { config, source, customHarnessNames } = readInstructionsConfigFile(this.options.configFile)
    return {
      configDir,
      dataDir: this.options.dataDir,
      ...(source ? { source } : {}),
      config,
      customHarnessNames,
    }
  }

  refreshManagedInstructionsSafe(): void {
    try {
      const result = refreshManagedInstructions(this.instructionsOptions())
      if (result.actions.length > 0) {
        this.options.log("refreshed managed global instruction files", {
          updated: result.actions.map((item) => item.id),
        })
      }
    } catch (error) {
      this.options.log("refreshing managed global instructions failed", { error: String(error) })
    }
  }

  instructionsStatus(): InstructionsStatusReport {
    this.refreshManagedInstructionsSafe()
    return inspectInstructions(this.instructionsOptions())
  }

  instructionsSync(input: {
    readonly harnesses?: ReadonlyArray<string>
    readonly force?: boolean
    readonly backup?: boolean
    readonly dryRun?: boolean
  } = {}): InstructionSyncResult {
    return syncInstructions({
      ...this.instructionsOptions(),
      ...(input.harnesses ? { harnesses: input.harnesses } : {}),
      ...(input.force ? { force: input.force } : {}),
      ...(input.backup ? { backup: input.backup } : {}),
      ...(input.dryRun ? { dryRun: input.dryRun } : {}),
    })
  }

  instructionsUnlink(input: { readonly harnesses?: ReadonlyArray<string>; readonly dryRun?: boolean } = {}): InstructionSyncResult {
    return unlinkInstructions({
      ...this.instructionsOptions(),
      ...(input.harnesses ? { harnesses: input.harnesses } : {}),
      ...(input.dryRun ? { dryRun: input.dryRun } : {}),
    })
  }

  instructionsAdopt(input: { readonly from: string; readonly force?: boolean; readonly backup?: boolean }): InstructionAdoptResult {
    const result = adoptInstructions(input.from, {
      ...this.instructionsOptions(),
      ...(input.force ? { force: input.force } : {}),
      ...(input.backup ? { backup: input.backup } : {}),
    })
    this.refreshManagedInstructionsSafe()
    return result
  }

  // ── Cross-Harness Shared & Built-in Skills Sync ──────────────────────────────────────────

  private skillsOptions(): SkillsOptions {
    const configDir = path.dirname(this.options.configFile)
    const { config, customHarnessNames } = readSkillsConfigFile(this.options.configFile)
    return {
      configDir,
      dataDir: this.options.dataDir,
      config,
      customHarnessNames,
    }
  }

  refreshManagedSkillsSafe(): void {
    try {
      const result = refreshManagedSkills(this.skillsOptions())
      const changed = result.actions.filter((item) => item.action !== "unchanged")
      if (changed.length > 0) {
        this.options.log("refreshed managed skill symlinks", { count: changed.length })
      }
    } catch (error) {
      this.options.log("refreshing managed skills failed", { error: String(error) })
    }
  }

  skillsStatus(): SkillsStatusReport {
    this.refreshManagedSkillsSafe()
    return inspectSkills(this.skillsOptions())
  }

  skillsSync(input: {
    readonly harnesses?: ReadonlyArray<string>
    readonly force?: boolean
    readonly backup?: boolean
    readonly dryRun?: boolean
  } = {}): SkillSyncResult {
    const result = syncSkills({
      ...this.skillsOptions(),
      ...(input.harnesses ? { harnesses: input.harnesses } : {}),
      ...(input.force ? { force: input.force } : {}),
      ...(input.backup ? { backup: input.backup } : {}),
      ...(input.dryRun ? { dryRun: input.dryRun } : {}),
    })
    if (!input.dryRun) this.emit([{ type: "skill.updated", data: {} }])
    return result
  }

  skillsToggle(input: { readonly name: string; readonly enabled?: boolean }): SkillToggleResult {
    const result = toggleSkill(input.name, input.enabled, {
      ...this.skillsOptions(),
      configFile: this.options.configFile,
    })
    this.jsonFileCache.delete(this.options.configFile)
    this.emit([{ type: "skill.updated", data: {} }])
    return result
  }

  skillsAdopt(input: {
    readonly from: string
    readonly force?: boolean
    readonly backup?: boolean
    readonly move?: boolean
  }): SkillAdoptResult[] {
    const results = adoptSkill(input.from, {
      ...this.skillsOptions(),
      ...(input.force ? { force: input.force } : {}),
      ...(input.backup ? { backup: input.backup } : {}),
      ...(input.move ? { move: input.move } : {}),
    })
    this.refreshManagedSkillsSafe()
    this.emit([{ type: "skill.updated", data: {} }])
    return results
  }

  skillsUnlink(input: {
    readonly harnesses?: ReadonlyArray<string>
    readonly includeBuiltins?: boolean
    readonly dryRun?: boolean
  } = {}): SkillSyncResult {
    const result = unlinkSkills({
      ...this.skillsOptions(),
      ...(input.harnesses ? { harnesses: input.harnesses } : {}),
      ...(input.includeBuiltins !== undefined ? { includeBuiltins: input.includeBuiltins } : {}),
      ...(input.dryRun ? { dryRun: input.dryRun } : {}),
    })
    if (!input.dryRun) this.emit([{ type: "skill.updated", data: {} }])
    return result
  }

  private defaultModel(harness: string) {
    const status = this.statuses[harness] ?? this.requireDriver(harness).known()
    return status.defaultModel ?? status.models[0]?.id ?? "default"
  }

  /**
   * A child session (optionally from a subagent preset) runs the task to the end of its turn; its last reply is the
   * result. With `worktree`, it runs in a new worktree of its own, and any leftover dirty files are reported back.
   */
  private async subagent(parent: LiveSession, input: SubagentInput, signal: AbortSignal): Promise<string> {
    const projectDir = parent.record.project ?? parent.record.directory
    const preset = input.agent ? (await this.agents(projectDir)).agents.find((item) => item.name === input.agent) : undefined
    if (input.agent && !preset) throw new Error(`No subagent preset "${input.agent}"`)
    const harnessId = input.harness ?? preset?.harness ?? parent.record.harness
    const model = input.model ?? preset?.model ?? this.defaultModel(harnessId)
    const variant = input.effort ?? preset?.effort
    const worktree = input.worktree ?? preset?.worktree ?? false
    const harness = this.requireDriver(harnessId).name
    if (signal.aborted) throw new Error(`The ${preset ? preset.name : harness} subagent was interrupted`)
    const task = input.description ?? input.prompt.trim().split("\n")[0]!.slice(0, 200)
    const tree = worktree ? await this.agentWorktree(parent, { branch: subagentBranchSlug(task) }, signal) : undefined
    const project = tree ? projectDir : parent.record.project
    const info = this.create({
      directory: tree?.directory ?? parent.record.directory,
      ...(project ? { project } : {}),
      harness: harnessId,
      model,
      ...(variant ? { variant } : {}),
      agent: preset?.mode ?? "build",
      ...(preset ? { customAgent: preset.name } : {}),
      mode: parent.record.mode,
      title: input.description ?? (input.prompt.trim().split("\n")[0]!.slice(0, 100) || `${preset ? preset.name : harness} subagent`),
      parent: parent.id,
    })
    parent.linkSubagent({
      session: info.id,
      harness: harnessId,
      harnessName: preset ? `${preset.name} (${harness})` : harness,
      model,
      prompt: input.prompt,
      ...(input.description ? { description: input.description } : {}),
    })
    const child = this.session(info.id)
    const result = await child.run({ id: newId("msg"), text: input.prompt, files: [], delivery: "queue" }, signal)
    const label = preset ? `${preset.name} (${harness})` : harness
    const where = tree ? ` (its worktree: ${tree.directory}, on branch ${tree.branch})` : ""
    if (result.outcome === "interrupted") throw new Error(`The ${label} subagent was interrupted${where}`)
    if (result.outcome === "failed") throw new Error(`The ${label} subagent failed${where}: ${result.error ?? "unknown error"}`)
    const reply = result.text || `The ${label} subagent finished without a reply`
    return tree ? `${reply}\n\n${await this.finishWorktree(tree)}` : reply
  }

  /** Summarizes an isolated subagent's worktree branch and surfaces any leftover uncommitted changes to the parent. */
  private async finishWorktree(tree: { directory: string; branch: string; from: string }) {
    const git = (...args: string[]) => gitOps.run(tree.directory, "git", args)
    const dirty = (await git("status", "--short").catch(() => "")).trimEnd()
    const commits = (await git("log", "--oneline", `${tree.from}..HEAD`).catch(() => "")).trim()
    const stat = commits ? (await git("diff", "--stat", `${tree.from}..HEAD`).catch(() => "")).trimEnd() : ""
    return [
      `The subagent worked in worktree ${tree.directory}, on branch ${tree.branch} from ${tree.from.slice(0, 7)}.`,
      commits ? `Commits:\n${commits}\n\n${stat}` : "It created no commits.",
      dirty
        ? `Uncommitted changes remain in ${tree.directory} (inspect or commit with \`git -C ${tree.directory}\`):\n${dirty}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n")
  }

  /**
   * Generates a fallback session title using the configured `writer` in config.json (unless `titles` is `false`).
   * Returns undefined when disabled or no `writer` is configured.
   */
  private async generateTitle(sessionId: string, input: { prompt: string; reply: string }): Promise<string | undefined> {
    const config = await this.readConfig()
    if (config?.titles === false) return undefined
    const spec = parseWriterConfig(config?.writer)
    if (!spec) return undefined
    const session = this.live.get(sessionId)
    if (!session) return undefined
    const writer = parseWriter(spec, this.harnesses(), "writer")
    const prompt = buildPrompt("title", [
      ["prompt", input.prompt.slice(0, 1500)],
      ["reply", input.reply.slice(0, 1500)],
    ])
    const reply = await this.utilityTurn(session, { ...writer, prompt })
    const parsed = parseReply("title", reply)
    const title = typeof parsed.title === "string" ? parsed.title.replace(/^["'`]+|["'`]+$/g, "").trim() : undefined
    return title ? title.slice(0, 80) : undefined
  }

  /**
   * Project-scoped `session_read`: reads this session's transcript by default, or lists/reads other non-utility
   * sessions in the same project directory (or across all projects only when `session.record.allowCrossProjectRead`).
   */
  private readSessionFor(session: LiveSession, input: ReadInput): string {
    const projectScope = session.record.project ?? session.record.directory
    const crossProject = session.record.allowCrossProjectRead === true

    if (input.list) {
      const visible = this.store
        .sessions()
        .filter((record) => !record.utility && (crossProject || (record.project ?? record.directory) === projectScope))
      return formatSessionList(visible, {
        ...(input.query ? { query: input.query } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        crossProject,
      })
    }

    if (input.session_id && input.session_id !== session.id) {
      const target = this.store.session(input.session_id)
      if (!target || target.utility) throw new Error(`Session not found: ${input.session_id}`)
      const targetProject = target.project ?? target.directory
      if (!crossProject && targetProject !== projectScope) {
        throw new Error(
          `Session "${input.session_id}" belongs to another project (${targetProject}); cross-project session_read is disabled for this session.`,
        )
      }
      const messages = this.live.get(target.id)?.messages ?? this.store.messages(target.id)
      return readTranscript(messages, input, {
        label: `Session ${target.id} ("${target.title}") transcript`,
        sessionId: target.id,
      })
    }

    return readTranscript(session.messages, input)
  }

  /** Most recently used usable harness/model for a directory (prefers signed-in harnesses). */
  private recentSessionAgent(directory?: string): { harness: string; model?: string } | undefined {
    const harnesses = this.harnesses()
    const isReady = (id: string) => {
      const entry = harnesses.find((h) => h.id === id)
      return Boolean(entry && usable(entry) && entry.status.signedIn !== false)
    }
    const sessions = this.store
      .sessions()
      .filter((s) => !s.utility && (!directory || s.directory === directory || s.project === directory))
      .toSorted((a, b) => b.updated - a.updated)
    for (const s of sessions) {
      if (isReady(s.harness)) {
        return { harness: s.harness, ...(s.model && s.model !== "default" ? { model: s.model } : {}) }
      }
    }
    return undefined
  }

  /** Picks a default usable harness (prefers recent session -> explicitly signed-in -> any usable). */
  private defaultUsableAgent(directory?: string): { harness: string; model?: string } | undefined {
    const recent = this.recentSessionAgent(directory)
    if (recent) return recent
    const harnesses = this.harnesses()
    const signedIn = harnesses.find((h) => usable(h) && h.status.signedIn === true)
    if (signedIn) return { harness: signedIn.id }
    const first = harnesses.find(usable)
    return first ? { harness: first.id } : undefined
  }

  /** Resolves the harness/model to use for `mi improve` writer synthesis, or returns undefined if none is usable. */
  private async resolveImproveWriter(explicit?: string, directory?: string): Promise<{ harness: string; model?: string } | undefined> {
    const harnesses = this.harnesses()
    if (explicit?.trim()) {
      const parsed = parseWriter(explicit.trim(), harnesses, "writer")
      const entry = harnesses.find((h) => h.id === parsed.harness)
      if (!entry || !usable(entry)) throw new Error(`writer: harness "${parsed.harness}" is not usable`)
      return parsed
    }
    const config = await this.readConfig()
    const configured = parseWriterConfig(config?.writer)
    if (configured) {
      try {
        const parsed = parseWriter(configured, harnesses, "writer")
        const entry = harnesses.find((h) => h.id === parsed.harness)
        if (entry && usable(entry)) return parsed
      } catch {
        // Fall through to default usable agent.
      }
    }
    return this.defaultUsableAgent(directory)
  }

  /** Cancels an in-flight `/improve` run by its `runId`. */
  cancelImprove(runId: string): { cancelled: boolean } {
    const controller = this.improveRuns.get(runId)
    if (!controller) return { cancelled: false }
    controller.abort()
    return { cancelled: true }
  }

  /** Runs Stage 1 deterministic mining, plus on-demand Stage 2 writer synthesis only when requested (`synthesize` or `writer`). */
  async runImprove(input: {
    runId?: string
    period?: string
    directory?: string
    baseDir?: string
    includePr?: boolean
    scope?: ImproveScope
    synthesize?: boolean
    offline?: boolean
    writer?: string
    includeApplied?: boolean
  }) {
    const wantSynthesis = !input.offline && (input.synthesize === true || Boolean(input.writer?.trim()))
    const runId = input.runId?.trim() || undefined
    const controller = runId ? new AbortController() : undefined
    if (runId && controller) this.improveRuns.set(runId, controller)

    const locationDir = input.baseDir ?? input.directory
    let pendingTimer: ReturnType<typeof setTimeout> | undefined
    let pendingEvent: Omit<ImproveProgressEvent, "runId" | "timestamp"> | undefined
    let lastEmitAt = 0

    const flushProgress = (event: Omit<ImproveProgressEvent, "runId" | "timestamp">) => {
      if (!runId) return
      clearTimeout(pendingTimer)
      pendingTimer = undefined
      pendingEvent = undefined
      lastEmitAt = Date.now()
      this.emit([
        {
          type: "mi.improve.progress",
          data: { runId, timestamp: lastEmitAt, ...event },
          ...(locationDir ? { location: { directory: locationDir }, project: locationDir } : {}),
        },
      ])
    }

    const emitProgress = (event: Omit<ImproveProgressEvent, "runId" | "timestamp">, immediate = true) => {
      if (!runId) return
      if (immediate) {
        flushProgress(event)
        return
      }
      pendingEvent = event
      const elapsed = Date.now() - lastEmitAt
      if (elapsed >= 80) {
        flushProgress(event)
        return
      }
      pendingTimer ??= setTimeout(() => {
        if (pendingEvent) flushProgress(pendingEvent)
      }, 80 - elapsed)
      pendingTimer.unref?.()
    }

    let synthesizer: ImproveSynthesizer | undefined
    let unavailableNote: string | undefined

    try {
      if (wantSynthesis) {
        try {
          const resolved = await this.resolveImproveWriter(input.writer, input.baseDir ?? input.directory)
          if (resolved) {
            synthesizer = async ({ prompt, baseDir, signal }) => {
              const model = resolved.model ?? this.defaultModel(resolved.harness)
              const harnessName = this.drivers.get(resolved.harness)?.name ?? resolved.harness
              let reasoning = ""
              let output = ""
              let chars = 0
              let tokens: { input: number; output: number; reasoning?: number } | undefined
              let activeTool: string | undefined
              let detail: string | undefined
              let detectedTitles: string[] = []
              let phase: "starting" | "thinking" | "streaming" = "starting"

              const tail = (text: string, max = 1400) => (text.length > max ? text.slice(-max) : text)
              const publish = (message: string, immediate: boolean) => {
                emitProgress(
                  {
                    phase,
                    message,
                    harness: resolved.harness,
                    ...(model ? { model } : {}),
                    ...(reasoning ? { reasoning: tail(reasoning) } : {}),
                    ...(output ? { output: tail(output) } : {}),
                    ...(detectedTitles.length > 0 ? { detectedTitles } : {}),
                    ...(activeTool ? { tool: activeTool } : {}),
                    ...(chars > 0 ? { chars } : {}),
                    ...(tokens ? { tokens } : {}),
                    ...(detail ? { detail } : {}),
                  },
                  immediate,
                )
              }

              publish(`Connecting to ${harnessName}${model ? ` · ${model}` : ""}…`, true)

              const reply = await this.standaloneUtilityTurn(
                {
                  directory: baseDir,
                  harness: resolved.harness,
                  model,
                  prompt,
                },
                signal,
                (event) => {
                  switch (event.type) {
                    case "turn.started":
                      if (phase === "starting") {
                        phase = "thinking"
                        publish(`Connected · waiting for ${harnessName}…`, true)
                      }
                      return
                    case "reasoning.delta":
                      if (!event.delta) return
                      reasoning += event.delta
                      chars += event.delta.length
                      if (phase !== "streaming") phase = "thinking"
                      publish(`Thinking (${harnessName})…`, false)
                      return
                    case "reasoning.done":
                      if (event.text) reasoning = event.text
                      if (phase !== "streaming") phase = "thinking"
                      publish(`Thinking (${harnessName})…`, true)
                      return
                    case "tool.started":
                      activeTool = event.call.name
                      if (phase === "starting") phase = "thinking"
                      publish(`Running ${event.call.name}…`, true)
                      return
                    case "tool.done":
                      activeTool = undefined
                      publish(
                        phase === "streaming"
                          ? detectedTitles.length > 0
                            ? `Drafting proposals (${detectedTitles.length} found)…`
                            : `Streaming response (${harnessName})…`
                          : `Thinking (${harnessName})…`,
                        true,
                      )
                      return
                    case "text.delta":
                      if (!event.delta) return
                      output += event.delta
                      chars += event.delta.length
                      phase = "streaming"
                      detectedTitles = extractStreamingProposalTitles(output)
                      publish(
                        detectedTitles.length > 0
                          ? `Drafting proposals (${detectedTitles.length} found)…`
                          : `Streaming response (${harnessName})…`,
                        false,
                      )
                      return
                    case "text.done":
                      if (event.text) {
                        output = event.text
                        detectedTitles = extractStreamingProposalTitles(output)
                      }
                      phase = "streaming"
                      publish(
                        detectedTitles.length > 0
                          ? `Drafted ${detectedTitles.length} proposal(s)…`
                          : `Received response from ${harnessName}…`,
                        true,
                      )
                      return
                    case "usage":
                      if (event.context) {
                        tokens = {
                          input: event.context.input + event.context.cache.read + event.context.cache.write,
                          output: event.context.output,
                          ...(event.context.reasoning ? { reasoning: event.context.reasoning } : {}),
                        }
                        publish(
                          phase === "streaming"
                            ? detectedTitles.length > 0
                              ? `Drafting proposals (${detectedTitles.length} found)…`
                              : `Streaming response (${harnessName})…`
                            : phase === "thinking"
                              ? `Thinking (${harnessName})…`
                              : `Connecting to ${harnessName}…`,
                          false,
                        )
                      }
                      return
                    case "notice":
                      detail = event.text
                      publish(
                        phase === "streaming" ? `Streaming response (${harnessName})…` : `Notice from ${harnessName}`,
                        true,
                      )
                      return
                  }
                },
              )
              if (signal?.aborted) throw new ImproveCancelledError()
              return { reply, harness: resolved.harness, model }
            }
          } else {
            unavailableNote = "No usable harness available for writer synthesis; showing deterministic findings."
          }
        } catch (error) {
          if (input.writer) throw error
          const msg = error instanceof Error ? error.message : String(error)
          unavailableNote = `Writer synthesis skipped (${msg}); showing deterministic findings.`
        }
      }

      const report = await analyzeImprove(this.store, {
        since: parsePeriod(input.period ?? "30d"),
        ...(input.directory ? { directory: input.directory } : {}),
        ...(input.baseDir ? { baseDir: input.baseDir } : {}),
        includePr: input.includePr ?? false,
        scope: input.scope ?? "project",
        ...(input.includeApplied ? { includeApplied: true } : {}),
        ...(!wantSynthesis ? { offline: true } : {}),
        ...(input.writer ? { writer: input.writer } : {}),
        ...(synthesizer ? { synthesizer } : {}),
        ...(runId ? { onProgress: (event) => emitProgress(event, true) } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      })

      const finalReport: ImproveReport =
        !report.synthesisNote && unavailableNote ? { ...report, synthesisNote: unavailableNote } : report

      emitProgress(
        {
          phase: "done",
          message: `Ready · ${finalReport.proposals.length} proposal(s)`,
          ...(finalReport.synthesizedBy
            ? {
                harness: finalReport.synthesizedBy.harness,
                ...(finalReport.synthesizedBy.model ? { model: finalReport.synthesizedBy.model } : {}),
              }
            : {}),
        },
        true,
      )

      const result = {
        report: finalReport,
        text: formatImproveReport(finalReport, "text"),
        markdown: formatImproveReport(finalReport, "md"),
      }
      this.store.shrinkMemory()
      return result
    } catch (error) {
      if (error instanceof ImproveCancelledError || controller?.signal.aborted) {
        emitProgress({ phase: "cancelled", message: "Refinement cancelled" }, true)
        throw error instanceof ImproveCancelledError ? error : new ImproveCancelledError()
      }
      emitProgress(
        { phase: "error", message: error instanceof Error ? error.message : String(error) },
        true,
      )
      throw error
    } finally {
      clearTimeout(pendingTimer)
      if (runId) this.improveRuns.delete(runId)
    }
  }

  /** Launches a real interactive investigation session with the user's chosen harness/model and evidence dossier. */
  async investigateImprove(input: {
    period?: string
    directory: string
    projectOnly?: boolean
    includePr?: boolean
    scope?: ImproveScope
    proposalId?: string
    report?: ImproveReport
    harness?: string
    model?: string
    variant?: string
    agent?: string
    mode?: Mode
  }) {
    const scope: ImproveScope = input.scope ?? "project"
    const crossProject = scope === "developer" || input.projectOnly === false
    const harnesses = this.harnesses()

    let harnessId = input.harness?.trim()
    let modelId = input.model?.trim()
    if (harnessId && harnessId.includes("/") && !modelId) {
      const parsed = parseWriter(harnessId, harnesses, "improve.agent")
      harnessId = parsed.harness
      modelId = parsed.model
    }

    if (harnessId) {
      const entry = harnesses.find((h) => h.id === harnessId || h.name.toLowerCase().replaceAll(/\s+/g, "-") === harnessId!.toLowerCase())
      if (!entry || !usable(entry)) {
        throw new Error(`Harness "${harnessId}" is not usable; available: ${harnesses.filter(usable).map((h) => h.id).join(", ") || "none"}`)
      }
      harnessId = entry.id
    } else {
      const fallback = this.defaultUsableAgent(input.directory)
      if (!fallback) throw new Error("No usable harness is available to launch an investigation session.")
      harnessId = fallback.harness
      if (!modelId && fallback.model) modelId = fallback.model
    }

    const model = modelId || this.defaultModel(harnessId)
    const config = await this.readConfig()
    const mode = input.mode ?? modeOf(config?.mode) ?? "full-access"
    const requestedAgent = input.agent ?? "build"
    if (!BUILT_IN_AGENTS.includes(requestedAgent)) {
      throw new NotFound("AgentNotFoundError", `Primary mode must be build or plan (got "${requestedAgent}")`)
    }

    const report =
      input.report ??
      (await analyzeImprove(this.store, {
        since: parsePeriod(input.period ?? "30d"),
        ...(input.projectOnly !== false ? { directory: input.directory } : {}),
        baseDir: input.directory,
        includePr: input.includePr ?? false,
        scope,
        offline: true,
      }))

    const selected = input.proposalId ? report.proposals.find((p) => p.id === input.proposalId) : undefined
    const title = selected
      ? `Improve: ${selected.title}`.slice(0, 80)
      : `Improve: ${path.basename(input.directory) || "workspace"}`

    const prompt = buildInvestigationPrompt(report, {
      ...(input.proposalId ? { proposalId: input.proposalId } : {}),
      scope,
      directory: input.directory,
      crossProject,
    })

    const created = this.create({
      directory: input.directory,
      title,
      harness: harnessId,
      model,
      ...(input.variant ? { variant: input.variant } : {}),
      agent: requestedAgent,
      mode,
      allowCrossProjectRead: crossProject,
    })

    this.prompt(created.id, { id: newId("msg"), text: prompt, files: [], delivery: "queue" })
    return { sessionID: created.id, harness: harnessId, model, title }
  }

  /**
   * A hidden one-shot turn on a harness (Mi's writer): a child session no window sees, read-only, deleted when done,
   * so nothing reaches the parent's transcript or its harness's context. Resolves its last reply.
   */
  private async utilityTurn(parent: LiveSession, input: { harness: string; model?: string; prompt: string }, signal?: AbortSignal): Promise<string> {
    return this.standaloneUtilityTurn(
      {
        directory: parent.record.directory,
        ...(parent.record.project ? { project: parent.record.project } : {}),
        parentId: parent.id,
        ...input,
      },
      signal,
    )
  }

  private async standaloneUtilityTurn(
    input: { directory: string; project?: string; parentId?: string; harness: string; model?: string; prompt: string },
    signal?: AbortSignal,
    onDriverEvent?: (event: DriverEvent) => void,
  ): Promise<string> {
    const name = this.requireDriver(input.harness).name
    const now = Date.now()
    const record: SessionRecord = {
      id: newId("ses"),
      directory: input.directory,
      ...(input.project ? { project: input.project } : {}),
      title: "Mi writer",
      named: true,
      ...(input.parentId ? { parent: input.parentId } : {}),
      utility: true,
      harness: input.harness,
      model: input.model ?? this.defaultModel(input.harness),
      agent: "build",
      mode: "ask",
      created: now,
      updated: now,
      approved: [],
      natives: [],
      tokens: ZERO_TOKENS,
      cost: 0,
    }
    this.store.saveSession(record)
    if (onDriverEvent) this.utilityObservers.set(record.id, onDriverEvent)
    const onAbort = () => {
      void this.delete(record.id).catch(() => {})
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const limit = AbortSignal.timeout(UTILITY_TIMEOUT_MS)
      const result = await this.session(record.id).run({ id: newId("msg"), text: input.prompt, files: [], delivery: "queue" }, signal ? AbortSignal.any([signal, limit]) : limit)
      if (result.outcome !== "succeeded") throw new Error(`Mi's writer on ${name} ${result.outcome === "interrupted" ? "was interrupted" : `failed: ${result.error ?? "unknown error"}`}`)
      return result.text
    } finally {
      signal?.removeEventListener("abort", onAbort)
      this.utilityObservers.delete(record.id)
      await this.delete(record.id).catch(() => {})
    }
  }

  async close() {
    for (const controller of this.improveRuns.values()) controller.abort()
    this.improveRuns.clear()
    this.utilityObservers.clear()
    for (const pending of this.pendingSecrets.values()) pending.resolve(undefined)
    this.pendingSecrets.clear()
    for (const pending of this.pendingPluginUis.values()) pending.resolve(undefined)
    this.pendingPluginUis.clear()
    for (const pending of this.pendingSudo.values()) pending.resolve(undefined)
    this.pendingSudo.clear()
    for (const sessionId of [...this.sudoScripts.keys()]) this.cleanupSudoSession(sessionId)
    try {
      await this.plugins.close().catch((error: unknown) => this.options.log("plugin close failed", { error: String(error) }))
      await Promise.all(
        [...this.live.values()].map((session) =>
          session.close().catch((error: unknown) => this.options.log("session close failed", { session: session.id, error: String(error) })),
        ),
      )
    } finally {
      this.store.close()
    }
  }
}

/** How long a session the `worktree` tool moves may keep its turn running. */
const MOVE_WAIT_MS = 24 * 60 * 60_000

/** How long Mi's writer may take. */
const UTILITY_TIMEOUT_MS = 5 * 60_000

/** A request for something that doesn't exist: the TUI shows its message. */
export class NotFound extends Error {
  constructor(
    readonly tag: string,
    message: string,
  ) {
    super(message)
  }
}

function infoOf(record: SessionRecord): SessionInfo {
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
    time: { created: record.created, updated: record.updated, ...(record.archived ? { archived: record.archived } : {}) },
    ...(record.revert ? { revert: { messageID: record.revert.messageID } } : {}),
  } as SessionInfo
}

const sessionCreated = (info: SessionInfo) => ({
  projectID: info.projectID,
  location: info.location,
  slug: info.id,
  title: info.title,
  agent: info.agent,
  model: info.model,
  ...(info.parentID ? { parentID: info.parentID } : {}),
  version: "mi",
})

/** A harness's stored transcript as Mi messages. */
function importedMessages(native: ReadonlyArray<NativeMessage>, record: SessionRecord): SessionMessageInfo[] {
  const time = record.created
  return native.map((message, index): SessionMessageInfo => {
    const created = message.time || time + index
    if (message.role === "user") return { id: newId("msg"), type: "user", text: message.text ?? "", time: { created } } as SessionMessageInfo
    const content: SessionMessageAssistant["content"] = [
      ...(message.reasoning ? [{ type: "reasoning", text: message.reasoning, time: { created, completed: created } } as never] : []),
      ...(message.text ? [{ type: "text", text: message.text } as never] : []),
      ...(message.tools ?? []).map(
        (tool) =>
          ({
            type: "tool",
            id: tool.id,
            name: tool.name,
            executed: true,
            state:
              tool.error === undefined
                ? { status: "completed", input: tool.input, content: [{ type: "text", text: tool.output || "(no output)" }], metadata: tool.metadata ?? {} }
                : { status: "error", input: tool.input, error: { type: "tool", message: tool.error }, metadata: tool.metadata ?? {} },
            time: { created, completed: created },
          }) as never,
      ),
    ]
    return {
      id: newId("msg"),
      type: "assistant",
      agent: record.agent,
      model: { providerID: record.harness, id: record.model },
      content,
      cost: 0,
      tokens: ZERO_TOKENS,
      finish: "stop",
      time: { created, completed: created },
    } as unknown as SessionMessageInfo
  })
}

/**
 * The harness's model a stored session used: the model picker's entry whose ID its full model name contains
 * (`claude-haiku-4-5` → `haiku`), else the harness's default.
 */
function pickModel(used: string | undefined, status: HarnessStatus) {
  const fallback = status.defaultModel ?? status.models[0]?.id ?? "default"
  if (!used) return fallback
  const exact = status.models.find((model) => model.id === used)
  if (exact) return exact.id
  const named = status.models.filter((model) => model.id !== "default" && used.toLowerCase().includes(model.id.toLowerCase().replace(/\[.*\]$/, "")))
  return named.sort((a, b) => b.id.length - a.id.length)[0]?.id ?? fallback
}

function isExpectedAuthError(error: unknown): boolean {
  if ((error as { code?: number })?.code === -32000) return true
  const msg = error instanceof Error ? error.message : String(error)
  return /authentication required|not (?:logged|signed) in|unauthenticated|unauthorized/i.test(msg)
}

function subagentBranchSlug(task: string): string {
  const slug = task
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "")
  return slug || `subagent-${crypto.randomUUID().slice(0, 8)}`
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T
  } catch {
    return undefined
  }
}
