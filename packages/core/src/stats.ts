// `mi stats` and `/stats`: where a developer's agent hours and money go. Read from Mi's local database only, and
// never sent anywhere. Transcripts give everything back to the first session (imported ones too); the stats events
// (store.ts) add what a transcript loses: usage of turns an undo cut, undos themselves, exact tokens and cost per turn.
import { existsSync } from "node:fs"
import path from "node:path"
import type { SessionMessageAssistant, SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { extractMiToolName, isMiTool } from "./delegation"
import type { UsageWindow } from "./driver"
import { Store, type SessionRecord, type StatsEvent, type TurnRecord } from "./store"

/** Synchronous git command runner used for diff-kept checks; returns stdout on exit 0 or undefined on failure. */
export type StatsGitRunner = (cwd: string, args: ReadonlyArray<string>) => string | undefined

export type StatsSection = "all" | StatsTab

export interface StatsOptions {
  /** Turns from this time on; all of them when absent. */
  readonly since?: number
  /** Only sessions working in, or started from, this directory. */
  readonly directory?: string
  readonly now?: number
  /** Plan windows the harnesses last reported (the host knows them; the database doesn't). */
  readonly limits?: ReadonlyArray<{ readonly harness: string; readonly windows: ReadonlyArray<UsageWindow> }>
  /** Section being requested; non-quality single sections skip expensive git diff-kept checks and unneeded computations. */
  readonly section?: StatsSection
  /** Check whether file-changing turns still survive in their git repositories (default true for `all`/`quality`, false otherwise). */
  readonly checkDiffKept?: boolean
  /** Injectable git runner for deterministic tests. */
  readonly gitRunner?: StatsGitRunner
}

/** Something that happened `count` times, in `sessions` sessions. */
export interface Counted {
  readonly key: string
  readonly count: number
  readonly sessions: number
}

export interface ToolStat {
  readonly name: string
  readonly calls: number
  readonly errors: number
  readonly ms: number
  readonly timed: number
  readonly sessions: number
}

export interface McpServerStat {
  readonly server: string
  readonly calls: number
  readonly errors: number
  readonly ms: number
  readonly tools: number
  readonly sessions: number
}

export interface BashCommandStat {
  readonly prefix: string
  readonly calls: number
  readonly errors: number
  readonly sessions: number
}

export interface SkillStat {
  readonly name: string
  readonly uses: number
  readonly sessions: number
  readonly harnesses: ReadonlyArray<string>
}

export interface AgentModeStat {
  readonly name: string
  readonly sessions: number
  readonly turns: number
  readonly ms: number
  readonly cost: number
}

export interface SubagentRoleStat {
  readonly name: string
  readonly runs: number
  readonly succeeded: number
  readonly failed: number
  readonly turns: number
  readonly ms: number
  readonly cost: number
  readonly harnesses: ReadonlyArray<string>
}

export interface ProjectStat {
  readonly directory: string
  readonly name: string
  readonly sessions: number
  readonly turns: number
  readonly agentMs: number
  readonly cost: number
}

export interface CacheHarnessStat {
  readonly harness: string
  readonly turns: number
  readonly hitRate: number
  readonly readTokens: number
  readonly writeTokens: number
  readonly uncachedTokens: number
  /** True when any turn used transcript last-request tokens (recorded before per-request cache totals). */
  readonly estimated: boolean
}

export interface CacheModelStat extends CacheHarnessStat {
  readonly model: string
}

export interface Stats {
  readonly since?: number
  readonly until: number
  readonly directory?: string
  readonly sessions: number
  readonly turns: number
  /** Time harnesses spent on turns. */
  readonly agentMs: number
  readonly usage: ReadonlyArray<{
    readonly harness: string
    readonly model: string
    readonly turns: number
    readonly input: number
    readonly output: number
    readonly cost: number
    /** Some of it is spread from session totals, recorded before Mi kept usage per turn. */
    readonly estimated: boolean
    /** Prompt cache hit rate for this harness/model when cache tokens were reported. */
    readonly cacheHitRate?: number
  }>
  readonly limits: ReadonlyArray<{ readonly harness: string; readonly label: string; readonly usedPercent: number; readonly resetsAt?: number }>
  readonly switches: ReadonlyArray<{ readonly from: string; readonly to: string; readonly by: "agent" | "you"; readonly count: number }>
  readonly tools: {
    readonly total: number
    readonly errors: number
    readonly totalMs: number
    readonly avgPerTurn: number
    readonly byTool: ReadonlyArray<ToolStat>
    readonly mcpServers: ReadonlyArray<McpServerStat>
    readonly miTools: ReadonlyArray<ToolStat>
    readonly topBash: ReadonlyArray<BashCommandStat>
  }
  readonly skills: {
    readonly total: number
    readonly unique: number
    readonly bySkill: ReadonlyArray<SkillStat>
  }
  readonly agents: {
    readonly modes: ReadonlyArray<AgentModeStat>
    readonly subagents: ReadonlyArray<SubagentRoleStat>
  }
  readonly projects: ReadonlyArray<ProjectStat>
  readonly activity: {
    readonly activeDays: number
    readonly totalDays: number
    readonly currentStreakDays: number
    readonly longestStreakDays: number
    readonly busiestDay?: { readonly date: string; readonly turns: number }
    readonly peakHour?: { readonly hour: number; readonly turns: number }
    readonly byWeekday: ReadonlyArray<number>
    readonly byHour: ReadonlyArray<number>
    readonly recentDays: ReadonlyArray<{ readonly date: string; readonly turns: number }>
  }
  readonly efficiency: {
    readonly avgTurnMs: number
    readonly avgToolsPerTurn: number
    readonly cacheHitRate?: number
    readonly cacheReadTokens: number
    readonly cacheWriteTokens: number
    readonly uncachedInputTokens: number
    readonly cacheByHarness?: ReadonlyArray<CacheHarnessStat>
    readonly cacheByModel?: ReadonlyArray<CacheModelStat>
    readonly reasoningTokens: number
    readonly editedFiles: ReadonlyArray<Counted>
  }
  readonly quality: {
    /** Undone turns; undefined before Mi recorded undos. */
    readonly undone?: number
    /** Turns since Mi recorded undos, the undo rate's base. */
    readonly undoBase?: number
    /** Undone turns broken down by harness and model, when undos were recorded. */
    readonly undoneByModel?: ReadonlyArray<{ readonly harness: string; readonly model: string; readonly undone: number }>
    readonly turnsPerSession: number
    /** Turns whose snapshots show changed files. */
    readonly changedFiles: number
    /** File-changing turns checked against git whose edits survived (undefined when none can be checked). */
    readonly diffKept?: {
      readonly kept: number
      readonly checked: number
      readonly byModel: ReadonlyArray<{
        readonly harness: string
        readonly model: string
        readonly kept: number
        readonly checked: number
      }>
    }
  }
  readonly time: {
    readonly prompts: number
    /** Waiting on prompts Mi timed (recorded from this version on). */
    readonly promptWaitMs: number
    readonly promptsTimed: number
    readonly questions: number
    readonly questionWaitMs: number
    readonly interrupted: { readonly turns: number; readonly ms: number }
    readonly failed: { readonly turns: number; readonly ms: number }
    /** Turns that ran the same tool call three or more times in a row. */
    readonly looping: number
  }
  readonly friction: {
    readonly denied: ReadonlyArray<Counted>
    readonly approved: ReadonlyArray<Counted & { readonly asked: number }>
    readonly failedCommands: ReadonlyArray<Counted>
    readonly rereadFiles: ReadonlyArray<Counted>
  }
  readonly subagents: {
    readonly total: number
    readonly crossHarness: number
    readonly targets: ReadonlyArray<{ readonly harness: string; readonly model: string; readonly count: number; readonly failed: number }>
    /** Named subagent presets run (e.g. `reviewer`, `scout`, `worker`), omitted when none were recorded. */
    readonly byAgent?: ReadonlyArray<{ readonly name: string; readonly harness: string; readonly model: string; readonly runs: number; readonly succeeded: number }>
  }
  /** Findings, each with the change that would fix it. */
  readonly insights: ReadonlyArray<string>
}

type Assistant = SessionMessageAssistant
type Tool = SessionMessageAssistantTool
type Outcome = "succeeded" | "failed" | "interrupted"
type TurnEvent = Extract<StatsEvent, { kind: "turn" }>

interface Turn {
  readonly session: SessionRecord
  readonly prompt?: string
  readonly started: number
  readonly ended: number
  readonly harness: string
  readonly model: string
  readonly agent: string
  readonly outcome: Outcome
  readonly tools: Tool[]
  cacheRead: number
  cacheWrite: number
  uncachedInput: number
  reasoning: number
  cost: number
  input: number
  output: number
  estimated: boolean
  cacheEstimated: boolean
}

const TOP = 5
const LOOP_RUN = 3
const DAY = 86_400_000
/** Harnesses whose drivers do not emit USD cost (subscription/unpriced), so legacy session spend must not leak onto them. */
const NO_COST_HARNESSES = new Set(["codex", "antigravity", "muse"])

/** Zero-activity turn events can carry a bogus resumed session total from before Claude cost baselines were tracked. */
function effectiveEventCost(event: TurnEvent): number {
  return event.requests === 0 && event.tokens.input === 0 && event.tokens.output === 0 ? 0 : event.cost
}

/** Stats straight from the database in `dataDir`, read-only and without the host (`mi stats`). */
export function readStats(dataDir: string, options: StatsOptions = {}): Stats {
  const file = path.join(dataDir, "mi.db")
  if (!existsSync(file)) return computeStats(EMPTY, options)
  const store = new Store(file, { readonly: true })
  try {
    return computeStats(store, options)
  } finally {
    store.close()
  }
}

/** What stats read from the store. */
export type StatsSource = Pick<Store, "sessions" | "messages" | "turns" | "events">

const EMPTY: StatsSource = { sessions: () => [], messages: () => [], turns: () => [], events: () => [] }

export function computeStats(store: StatsSource, options: StatsOptions = {}): Stats {
  const now = options.now ?? Date.now()
  const since = options.since ?? 0
  const section: StatsSection = options.section ?? "all"
  const needOverview = section === "all" || section === "overview"
  const needQuality = section === "all" || section === "quality"
  const needInsights = section === "all" || section === "overview" || section === "quality"
  const shouldCheckDiffKept = options.checkDiffKept ?? needQuality
  const all = store.sessions()
  const byId = new Map(all.map((record) => [record.id, record]))
  const inScope = (record: SessionRecord) =>
    !options.directory || record.directory === options.directory || record.project === options.directory
  const events = store.events(0)
  const turnEvents = events.filter((event): event is TurnEvent => event.kind === "turn")
  const eventsBySession = Map.groupBy(turnEvents, (event) => event.session)
  // A turn's event is written when it ends; its turn counted from when it started.
  const recordingSince = events.length
    ? events.reduce((earliest, event) => Math.min(earliest, event.kind === "turn" ? event.started : event.time), Infinity)
    : undefined

  const turns: Turn[] = []
  const matched = new Set<TurnEvent>()
  for (const record of all) {
    if (!inScope(record) || record.updated < since) continue
    const sessionTurns = turnsOf(record, store.messages(record.id))
    if (sessionTurns.length === 0) continue
    const own = eventsBySession.get(record.id) ?? []
    const byPrompt = Map.groupBy(own, (event) => event.message)
    // Usage recorded per turn wins; the rest of the session's cost is spread over the turns recorded without it.
    for (const turn of sessionTurns) {
      const event = byPrompt.get(turn.prompt)?.find((item) => !matched.has(item) && matches(item, turn))
      if (event) {
        matched.add(event)
        const hasCacheBreakdown =
          event.tokens.cacheRead !== undefined || event.tokens.cacheWrite !== undefined || event.tokens.uncachedInput !== undefined
        Object.assign(turn, {
          cost: effectiveEventCost(event),
          input: event.tokens.input,
          output: event.tokens.output,
          ...(event.tokens.cacheRead !== undefined ? { cacheRead: event.tokens.cacheRead } : {}),
          ...(event.tokens.cacheWrite !== undefined ? { cacheWrite: event.tokens.cacheWrite } : {}),
          ...(event.tokens.uncachedInput !== undefined ? { uncachedInput: event.tokens.uncachedInput } : {}),
          ...(event.tokens.reasoning !== undefined ? { reasoning: event.tokens.reasoning } : {}),
          estimated: false,
          ...(hasCacheBreakdown ? { cacheEstimated: false } : {}),
        })
      }
    }
    const legacyTurns = sessionTurns.filter((turn) => turn.estimated)
    // Subtract raw recorded event cost so dropped zero-activity ghost events aren't redistributed onto legacy turns.
    const unrecorded = Math.max(0, record.cost - own.reduce((sum, event) => sum + event.cost, 0))
    if (legacyTurns.length > 0 && unrecorded > 0) {
      const costHarnessesInSession = new Set(own.filter((event) => effectiveEventCost(event) > 0).map((event) => event.harness))
      const eligible =
        costHarnessesInSession.size > 0
          ? legacyTurns.filter((turn) => costHarnessesInSession.has(turn.harness))
          : legacyTurns.filter((turn) => !NO_COST_HARNESSES.has(turn.harness))
      const targets = eligible.length > 0 ? eligible : legacyTurns
      for (const turn of targets) turn.cost = unrecorded / targets.length
    }
    for (const turn of sessionTurns) if (turn.started >= since) turns.push(turn)
  }
  // Turns the transcript lost (undone, or their session deleted) still cost what they cost.
  const lost = turnEvents.filter((event) => {
    if (matched.has(event) || event.started < since) return false
    const record = byId.get(event.session)
    return record ? inScope(record) : !options.directory
  })

  const usage = new Map<string, { harness: string; model: string; turns: number; input: number; output: number; cost: number; estimated: boolean }>()
  const addUsage = (harness: string, model: string, item: { cost: number; input: number; output: number; estimated: boolean }) => {
    const key = `${harness}\0${model}`
    const row = usage.get(key) ?? { harness, model, turns: 0, input: 0, output: 0, cost: 0, estimated: false }
    row.turns++
    row.input += item.input
    row.output += item.output
    row.cost += item.cost
    row.estimated ||= item.estimated
    usage.set(key, row)
  }
  for (const turn of turns) addUsage(turn.harness, turn.model, turn)
  for (const event of lost) addUsage(event.harness, event.model, { cost: effectiveEventCost(event), ...event.tokens, estimated: false })

  const sessions = Map.groupBy(turns, (turn) => turn.session.id)

  // Harness switches between consecutive turns of a session: the agent's (switch_harness) or the user's.
  const switches = new Map<string, { from: string; to: string; by: "agent" | "you"; count: number }>()
  if (needOverview) {
    for (const list of sessions.values())
      for (let index = 1; index < list.length; index++) {
        const before = list[index - 1]!
        const after = list[index]!
        if (before.harness === after.harness) continue
        const by = before.tools.some((tool) => isMiTool(tool.name, "switch_harness") && tool.state.status === "completed") ? "agent" : "you"
        const key = `${before.harness}\0${after.harness}\0${by}`
        const row = switches.get(key) ?? { from: before.harness, to: after.harness, by, count: 0 }
        row.count++
        switches.set(key, row)
      }
  }

  // Quality.
  const topLevel = [...sessions.values()].filter((list) => !list[0]!.session.parent)
  let undone: number | undefined
  let undoBase: number | undefined
  let undoneByModel: Array<{ harness: string; model: string; undone: number }> | undefined
  let changedFiles = 0
  const turnRecordsBySession = new Map<string, Map<string, TurnRecord>>()
  let diffKept: NonNullable<Stats["quality"]["diffKept"]> | undefined
  if (needQuality || shouldCheckDiffKept) {
    function scoped(session: string) {
      const record = byId.get(session)
      return record ? inScope(record) : !options.directory
    }
    const undoEvents = events.filter((event) => event.kind === "undo" && event.time >= since && scoped(event.session))
    const undoFrom = Math.max(since, recordingSince ?? Infinity)
    undone = recordingSince === undefined ? undefined : undoEvents.reduce((sum, event) => sum + (event.kind === "undo" ? event.turns : 0), 0)
    undoBase =
      recordingSince === undefined
        ? undefined
        : turns.filter((turn) => turn.started >= undoFrom).length + lost.filter((event) => event.started >= undoFrom).length
    const undoneByModelMap = new Map<string, { harness: string; model: string; undone: number }>()
    for (const event of undoEvents) {
      if (event.kind !== "undo" || event.turns <= 0) continue
      const record = byId.get(event.session)
      const model = record?.model ?? ""
      const key = `${event.harness}\0${model}`
      const row = undoneByModelMap.get(key) ?? { harness: event.harness, model, undone: 0 }
      row.undone += event.turns
      undoneByModelMap.set(key, row)
    }
    undoneByModel = undoneByModelMap.size ? [...undoneByModelMap.values()] : undefined
    for (const [id, list] of sessions) {
      const records = store.turns(id)
      const byMessage = new Map<string, TurnRecord>()
      for (const record of records) byMessage.set(record.messageID, record)
      turnRecordsBySession.set(id, byMessage)
      changedFiles += list.filter((turn) => {
        const rec = turn.prompt ? byMessage.get(turn.prompt) : undefined
        return Boolean(rec?.files?.length)
      }).length
    }
    diffKept = shouldCheckDiffKept
      ? computeDiffKept(sessions, turnRecordsBySession, options.gitRunner ?? defaultGitRunner)
      : undefined
  }

  // Discover MCP servers that appear with explicit `mcp__server__tool` / `mcp:server:tool` prefixes
  // so unprefixed harness forms (e.g. `browse_execute` vs `mcp__browse__execute`) collapse onto the same server.
  const knownMcpServers = new Set<string>()
  for (const turn of turns) {
    for (const tool of turn.tools) {
      if (isMiTool(tool.name)) continue
      const explicit = parseExplicitMcp(tool.name)
      if (explicit) knownMcpServers.add(explicit.server)
    }
  }
  const sortedMcpServers = [...knownMcpServers].toSorted((a, b) => b.length - a.length)

  // Time lost, friction, tools, skills, and edited files, from the turns' tool calls.
  let prompts = 0
  let promptWaitMs = 0
  let promptsTimed = 0
  let questions = 0
  let questionWaitMs = 0
  let looping = 0
  let totalToolCalls = 0
  let totalToolErrors = 0
  let totalToolMs = 0
  const denied = new Tally()
  const asked = new Tally()
  const approved = new Tally()
  const failedCommands = new Tally()
  const reads = new Tally()
  const editedFiles = new Tally()
  const toolStats = new Map<string, { name: string; calls: number; errors: number; ms: number; timed: number; sessions: Set<string> }>()
  const miToolStats = new Map<string, { name: string; calls: number; errors: number; ms: number; timed: number; sessions: Set<string> }>()
  const mcpServerStats = new Map<string, { server: string; calls: number; errors: number; ms: number; tools: Set<string>; sessions: Set<string> }>()
  const bashPrefixStats = new Map<string, { prefix: string; calls: number; errors: number; sessions: Set<string> }>()
  const skillStats = new Map<string, { name: string; uses: number; sessions: Set<string>; harnesses: Set<string> }>()

  for (const turn of turns) {
    const directory = turn.session.directory
    let run = 0
    let prevName: string | undefined
    let prevInput: unknown
    let prevSig: string | undefined
    let loops = false
    let turnEditedViaTool = false
    const turnSkills = new Set<string>()

    const recordSkill = (skillName: string) => {
      const cleaned = skillName.trim().replace(/^\/+/, "")
      if (!cleaned || cleaned === "*" || turnSkills.has(cleaned)) return
      turnSkills.add(cleaned)
      const row = skillStats.get(cleaned) ?? { name: cleaned, uses: 0, sessions: new Set<string>(), harnesses: new Set<string>() }
      row.uses++
      row.sessions.add(turn.session.id)
      row.harnesses.add(turn.harness)
      skillStats.set(cleaned, row)
    }

    for (const tool of turn.tools) {
      const input = "input" in tool.state && typeof tool.state.input === "object" ? tool.state.input : {}
      const info = classifyTool(tool.name, sortedMcpServers)
      const isError = tool.state.status === "error"
      const rawMs = tool.time.completed && tool.time.created && tool.time.completed > tool.time.created ? tool.time.completed - tool.time.created : 0
      // Human wait on `question` and turn-spanning `todowrite` checklists are not tool execution time.
      const execMs = info.canonical === "question" || info.canonical === "todowrite" ? 0 : rawMs

      totalToolCalls++
      if (isError) totalToolErrors++
      totalToolMs += execMs

      const tRow = toolStats.get(info.display) ?? { name: info.display, calls: 0, errors: 0, ms: 0, timed: 0, sessions: new Set<string>() }
      tRow.calls++
      if (isError) tRow.errors++
      if (execMs > 0) {
        tRow.ms += execMs
        tRow.timed++
      }
      tRow.sessions.add(turn.session.id)
      toolStats.set(info.display, tRow)

      if (info.miTool) {
        const mRow = miToolStats.get(info.miTool) ?? { name: info.miTool, calls: 0, errors: 0, ms: 0, timed: 0, sessions: new Set<string>() }
        mRow.calls++
        if (isError) mRow.errors++
        if (execMs > 0) {
          mRow.ms += execMs
          mRow.timed++
        }
        mRow.sessions.add(turn.session.id)
        miToolStats.set(info.miTool, mRow)
      } else if (info.mcpServer && info.mcpTool) {
        const sRow = mcpServerStats.get(info.mcpServer) ?? {
          server: info.mcpServer,
          calls: 0,
          errors: 0,
          ms: 0,
          tools: new Set<string>(),
          sessions: new Set<string>(),
        }
        sRow.calls++
        if (isError) sRow.errors++
        sRow.ms += execMs
        sRow.tools.add(info.mcpTool)
        sRow.sessions.add(turn.session.id)
        mcpServerStats.set(info.mcpServer, sRow)
      }

      if (tool.name === prevName) {
        prevSig ??= JSON.stringify(prevInput)
        const sig = JSON.stringify(input)
        run = sig === prevSig ? run + 1 : 1
        prevSig = sig
      } else {
        run = 1
        prevName = tool.name
        prevSig = undefined
      }
      prevInput = input
      if (run >= LOOP_RUN) loops = true
      const label = toolLabel(tool.name, input, directory)
      const permission = permissionOf(tool)
      if (permission?.effect === "deny") denied.add(label, turn.session.id)
      // A decision without a rule is the user's answer to a prompt.
      if (permission && !permission.rule) {
        prompts++
        asked.add(label, turn.session.id)
        if (permission.effect === "allow") approved.add(label, turn.session.id)
        if (typeof permission.waited === "number") {
          promptsTimed++
          promptWaitMs += permission.waited
        }
      }
      if (info.canonical === "question" && tool.time.completed) {
        questions++
        questionWaitMs += Math.max(0, tool.time.completed - tool.time.created)
      }
      if (info.canonical === "skill") {
        const skillName = extractSkillFromInput(input)
        if (skillName) recordSkill(skillName)
      }
      if (info.canonical === "bash" && typeof input.command === "string") {
        const normalized = normalizeCommand(input.command)
        const prefix = sanitizeCommandPrefix(unwrapShellCommand(normalized))
        const nonPermissionError = tool.state.status === "error" && tool.state.error.type !== "permission"
        if (prefix && prefix !== "other") {
          const bRow = bashPrefixStats.get(prefix) ?? { prefix, calls: 0, errors: 0, sessions: new Set<string>() }
          bRow.calls++
          if (nonPermissionError) bRow.errors++
          bRow.sessions.add(turn.session.id)
          bashPrefixStats.set(prefix, bRow)
        }
        if (nonPermissionError && normalized) {
          failedCommands.add(normalized, turn.session.id)
        }
      }
      if (info.canonical === "read") {
        const file = filePath(input)
        if (file) {
          const skillFromPath = extractSkillFromPath(file)
          if (skillFromPath) {
            recordSkill(skillFromPath)
          } else {
            reads.add(relative(file, directory), turn.session.id)
          }
        }
      }
      if (info.canonical === "edit" || info.canonical === "write") {
        const file = filePath(input)
        if (file) {
          editedFiles.add(relative(file, directory), turn.session.id)
          turnEditedViaTool = true
        }
      }
    }
    if (!turnEditedViaTool && turn.prompt) {
      const rec = turnRecordsBySession.get(turn.session.id)?.get(turn.prompt)
      for (const file of rec?.files ?? []) editedFiles.add(relative(file, directory), turn.session.id)
    }
    if (loops) looping++
  }
  const span = (outcome: Outcome) => {
    const list = turns.filter((turn) => turn.outcome === outcome)
    return { turns: list.length, ms: list.reduce((sum, turn) => sum + (turn.ended - turn.started), 0) }
  }

  // Primary modes / agents on top-level sessions.
  const modeMap = new Map<string, { name: string; sessions: Set<string>; turns: number; ms: number; cost: number }>()
  for (const list of topLevel) {
    for (const turn of list) {
      const name = turn.agent || turn.session.customAgent || turn.session.agent || "build"
      const row = modeMap.get(name) ?? { name, sessions: new Set<string>(), turns: 0, ms: 0, cost: 0 }
      row.sessions.add(turn.session.id)
      row.turns++
      row.ms += Math.max(0, turn.ended - turn.started)
      row.cost += turn.cost
      modeMap.set(name, row)
    }
  }

  // Subagents: child sessions, by harness/model and by agent role/preset.
  const targets = new Map<string, { harness: string; model: string; count: number; failed: number }>()
  const byAgent = new Map<string, { name: string; harness: string; model: string; runs: number; succeeded: number }>()
  const roleMap = new Map<
    string,
    { name: string; runs: number; succeeded: number; failed: number; turns: number; ms: number; cost: number; harnesses: Set<string> }
  >()
  let crossHarness = 0
  const children = [...sessions.values()].filter((list) => list[0]!.session.parent)
  for (const list of children) {
    const record = list[0]!.session
    const last = list.at(-1)!
    const succeeded = last.outcome === "succeeded"
    const key = `${last.harness}\0${last.model}`
    const row = targets.get(key) ?? { harness: last.harness, model: last.model, count: 0, failed: 0 }
    row.count++
    if (!succeeded) row.failed++
    targets.set(key, row)
    const agentName = record.customAgent || (record.agent && record.agent !== "build" && record.agent !== "plan" ? record.agent : undefined)
    if (agentName) {
      const agentKey = `${agentName}\0${last.harness}\0${last.model}`
      const agentRow = byAgent.get(agentKey) ?? { name: agentName, harness: last.harness, model: last.model, runs: 0, succeeded: 0 }
      agentRow.runs++
      if (succeeded) agentRow.succeeded++
      byAgent.set(agentKey, agentRow)
    }
    const roleName = agentName ?? "subagent"
    const roleRow = roleMap.get(roleName) ?? {
      name: roleName,
      runs: 0,
      succeeded: 0,
      failed: 0,
      turns: 0,
      ms: 0,
      cost: 0,
      harnesses: new Set<string>(),
    }
    roleRow.runs++
    if (succeeded) roleRow.succeeded++
    else roleRow.failed++
    roleRow.turns += list.length
    roleRow.ms += list.reduce((sum, turn) => sum + Math.max(0, turn.ended - turn.started), 0)
    roleRow.cost += list.reduce((sum, turn) => sum + turn.cost, 0)
    roleRow.harnesses.add(last.harness)
    roleMap.set(roleName, roleRow)

    const parent = byId.get(record.parent!)
    if (parent && parent.harness !== last.harness) crossHarness++
  }

  // Projects & activity & token efficiency.
  const projects = needOverview ? computeProjects(turns) : []
  const activity = needOverview
    ? computeActivity(turns, lost, options.since, now)
    : {
        activeDays: 0,
        totalDays: 0,
        currentStreakDays: 0,
        longestStreakDays: 0,
        byWeekday: Array.from({ length: 7 }, () => 0),
        byHour: Array.from({ length: 24 }, () => 0),
        recentDays: [],
      }
  // Scope cache metrics to (session, harness) streams that actually reported cache tokens so non-reporting
  // harnesses/endpoints (e.g. ACP-only sessions or Kiro, even when sharing a model ID with brain subagents)
  // do not dilute the hit rate, while cold turns inside cache-reporting sessions still count.
  const cacheStreams = new Set<string>()
  for (const turn of turns) {
    if (turn.cacheRead > 0 || turn.cacheWrite > 0) cacheStreams.add(`${turn.session.id}\0${turn.harness}`)
  }
  for (const event of lost) {
    if ((event.tokens.cacheRead ?? 0) > 0 || (event.tokens.cacheWrite ?? 0) > 0) cacheStreams.add(`${event.session}\0${event.harness}`)
  }
  const cacheByModelMap = new Map<
    string,
    { harness: string; model: string; turns: number; readTokens: number; writeTokens: number; uncachedTokens: number; estimated: boolean }
  >()
  const addCache = (
    sessionId: string,
    harness: string,
    model: string,
    item: { cacheRead: number; cacheWrite: number; uncachedInput: number; estimated: boolean },
  ) => {
    if (!cacheStreams.has(`${sessionId}\0${harness}`)) return
    if (item.cacheRead + item.cacheWrite + item.uncachedInput <= 0) return
    const key = `${harness}\0${model}`
    const row = cacheByModelMap.get(key) ?? { harness, model, turns: 0, readTokens: 0, writeTokens: 0, uncachedTokens: 0, estimated: false }
    row.turns++
    row.readTokens += item.cacheRead
    row.writeTokens += item.cacheWrite
    row.uncachedTokens += item.uncachedInput
    row.estimated ||= item.estimated
    cacheByModelMap.set(key, row)
  }
  for (const turn of turns)
    addCache(turn.session.id, turn.harness, turn.model, {
      cacheRead: turn.cacheRead,
      cacheWrite: turn.cacheWrite,
      uncachedInput: turn.uncachedInput,
      estimated: turn.cacheEstimated,
    })
  for (const event of lost) {
    if (event.tokens.cacheRead !== undefined || event.tokens.cacheWrite !== undefined || event.tokens.uncachedInput !== undefined) {
      addCache(event.session, event.harness, event.model, {
        cacheRead: event.tokens.cacheRead ?? 0,
        cacheWrite: event.tokens.cacheWrite ?? 0,
        uncachedInput: event.tokens.uncachedInput ?? 0,
        estimated: false,
      })
    }
  }
  const cacheByModel: CacheModelStat[] = [...cacheByModelMap.values()]
    .filter((row) => row.readTokens > 0 || row.writeTokens > 0)
    .map((row) => {
      const prompt = row.readTokens + row.writeTokens + row.uncachedTokens
      return {
        harness: row.harness,
        model: row.model,
        turns: row.turns,
        hitRate: prompt > 0 ? row.readTokens / prompt : 0,
        readTokens: row.readTokens,
        writeTokens: row.writeTokens,
        uncachedTokens: row.uncachedTokens,
        estimated: row.estimated,
      }
    })
    .toSorted((a, b) => {
      const aPrompt = a.readTokens + a.writeTokens + a.uncachedTokens
      const bPrompt = b.readTokens + b.writeTokens + b.uncachedTokens
      return bPrompt - aPrompt || b.turns - a.turns || a.harness.localeCompare(b.harness) || a.model.localeCompare(b.model)
    })
  const cacheByHarnessMap = new Map<
    string,
    { harness: string; turns: number; readTokens: number; writeTokens: number; uncachedTokens: number; estimated: boolean }
  >()
  for (const row of cacheByModel) {
    const item = cacheByHarnessMap.get(row.harness) ?? { harness: row.harness, turns: 0, readTokens: 0, writeTokens: 0, uncachedTokens: 0, estimated: false }
    item.turns += row.turns
    item.readTokens += row.readTokens
    item.writeTokens += row.writeTokens
    item.uncachedTokens += row.uncachedTokens
    item.estimated ||= row.estimated
    cacheByHarnessMap.set(row.harness, item)
  }
  const cacheByHarness: CacheHarnessStat[] = [...cacheByHarnessMap.values()]
    .map((row) => {
      const prompt = row.readTokens + row.writeTokens + row.uncachedTokens
      return {
        harness: row.harness,
        turns: row.turns,
        hitRate: prompt > 0 ? row.readTokens / prompt : 0,
        readTokens: row.readTokens,
        writeTokens: row.writeTokens,
        uncachedTokens: row.uncachedTokens,
        estimated: row.estimated,
      }
    })
    .toSorted((a, b) => {
      const aPrompt = a.readTokens + a.writeTokens + a.uncachedTokens
      const bPrompt = b.readTokens + b.writeTokens + b.uncachedTokens
      return bPrompt - aPrompt || b.turns - a.turns || a.harness.localeCompare(b.harness)
    })
  const cacheHitByModelKey = new Map(cacheByModel.map((row) => [`${row.harness}\0${row.model}`, row.hitRate]))
  const cacheReadTokens = cacheByModel.reduce((sum, row) => sum + row.readTokens, 0)
  const cacheWriteTokens = cacheByModel.reduce((sum, row) => sum + row.writeTokens, 0)
  const uncachedInputTokens = cacheByModel.reduce((sum, row) => sum + row.uncachedTokens, 0)
  const reasoningTokens =
    turns.reduce((sum, turn) => sum + turn.reasoning, 0) + lost.reduce((sum, event) => sum + (event.tokens.reasoning ?? 0), 0)
  const totalPromptTokenParts = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
  const cacheHitRate = cacheByModel.length > 0 && totalPromptTokenParts > 0 ? cacheReadTokens / totalPromptTokenParts : undefined

  const totalTurns = turns.length + lost.length
  const totalAgentMs =
    turns.reduce((sum, turn) => sum + (turn.ended - turn.started), 0) + lost.reduce((sum, event) => sum + (event.time - event.started), 0)
  const avgToolsPerTurn = turns.length ? totalToolCalls / turns.length : 0

  const approvedTop = approved.top().map((item) => ({ ...item, asked: asked.count(item.key) }))
  const stats: Stats = {
    ...(options.since !== undefined ? { since: options.since } : {}),
    until: now,
    ...(options.directory ? { directory: options.directory } : {}),
    sessions: sessions.size,
    turns: totalTurns,
    agentMs: totalAgentMs,
    usage: [...usage.values()]
      .map((row) => {
        const hitRate = cacheHitByModelKey.get(`${row.harness}\0${row.model}`)
        return hitRate !== undefined ? { ...row, cacheHitRate: hitRate } : row
      })
      .toSorted((a, b) => b.cost - a.cost || b.turns - a.turns),
    limits: (options.limits ?? []).flatMap((item) =>
      item.windows.map((window) => ({
        harness: item.harness,
        label: window.label,
        usedPercent: window.usedPercent,
        ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
      })),
    ),
    switches: [...switches.values()].toSorted((a, b) => b.count - a.count),
    tools: {
      total: totalToolCalls,
      errors: totalToolErrors,
      totalMs: totalToolMs,
      avgPerTurn: avgToolsPerTurn,
      byTool: [...toolStats.values()]
        .map((item) => ({ ...item, sessions: item.sessions.size }))
        .toSorted((a, b) => b.calls - a.calls || b.ms - a.ms || a.name.localeCompare(b.name)),
      mcpServers: [...mcpServerStats.values()]
        .map((item) => ({ server: item.server, calls: item.calls, errors: item.errors, ms: item.ms, tools: item.tools.size, sessions: item.sessions.size }))
        .toSorted((a, b) => b.calls - a.calls || a.server.localeCompare(b.server)),
      miTools: [...miToolStats.values()]
        .map((item) => ({ ...item, sessions: item.sessions.size }))
        .toSorted((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
      topBash: [...bashPrefixStats.values()]
        .map((item) => ({ prefix: item.prefix, calls: item.calls, errors: item.errors, sessions: item.sessions.size }))
        .toSorted((a, b) => b.calls - a.calls || a.prefix.localeCompare(b.prefix))
        .slice(0, 10),
    },
    skills: {
      total: [...skillStats.values()].reduce((sum, item) => sum + item.uses, 0),
      unique: skillStats.size,
      bySkill: [...skillStats.values()]
        .map((item) => ({
          name: item.name,
          uses: item.uses,
          sessions: item.sessions.size,
          harnesses: [...item.harnesses].toSorted(),
        }))
        .toSorted((a, b) => b.uses - a.uses || b.sessions - a.sessions || a.name.localeCompare(b.name)),
    },
    agents: {
      modes: [...modeMap.values()]
        .map((item) => ({ name: item.name, sessions: item.sessions.size, turns: item.turns, ms: item.ms, cost: item.cost }))
        .toSorted((a, b) => b.turns - a.turns || a.name.localeCompare(b.name)),
      subagents: [...roleMap.values()]
        .map((item) => ({
          name: item.name,
          runs: item.runs,
          succeeded: item.succeeded,
          failed: item.failed,
          turns: item.turns,
          ms: item.ms,
          cost: item.cost,
          harnesses: [...item.harnesses].toSorted(),
        }))
        .toSorted((a, b) => b.runs - a.runs || a.name.localeCompare(b.name)),
    },
    projects,
    activity,
    efficiency: {
      avgTurnMs: totalTurns ? Math.round(totalAgentMs / totalTurns) : 0,
      avgToolsPerTurn,
      ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
      cacheReadTokens,
      cacheWriteTokens,
      uncachedInputTokens,
      ...(cacheByHarness.length ? { cacheByHarness } : {}),
      ...(cacheByModel.length ? { cacheByModel } : {}),
      reasoningTokens,
      editedFiles: editedFiles.top(),
    },
    quality: {
      ...(undone !== undefined ? { undone, undoBase: undoBase! } : {}),
      ...(undoneByModel ? { undoneByModel } : {}),
      turnsPerSession: topLevel.length ? topLevel.reduce((sum, list) => sum + list.length, 0) / topLevel.length : 0,
      changedFiles,
      ...(diffKept ? { diffKept } : {}),
    },
    time: { prompts, promptWaitMs, promptsTimed, questions, questionWaitMs, interrupted: span("interrupted"), failed: span("failed"), looping },
    friction: { denied: denied.top(), approved: approvedTop, failedCommands: failedCommands.top(), rereadFiles: reads.top((item) => item.count > item.sessions) },
    subagents: {
      total: children.length,
      crossHarness,
      targets: [...targets.values()].toSorted((a, b) => b.count - a.count),
      ...(byAgent.size ? { byAgent: [...byAgent.values()].toSorted((a, b) => b.runs - a.runs || a.name.localeCompare(b.name)) } : {}),
    },
    insights: [],
  }
  return needInsights ? { ...stats, insights: insights(stats, denied) } : stats
}

/** The turns of one transcript: a prompt and the assistant messages after it. */
function turnsOf(record: SessionRecord, messages: ReadonlyArray<SessionMessageInfo>): Turn[] {
  const turns: Turn[] = []
  let open: { prompt?: string; started: number; steps: Assistant[] } | undefined
  const close = () => {
    const steps = open?.steps ?? []
    if (open && steps.length > 0) {
      const first = steps[0]!
      const last = steps.at(-1)!
      const tools = steps.flatMap((step) => step.content.filter((part): part is Tool => part.type === "tool"))
      const ended = Math.max(
        open.started,
        ...steps.map((step) => step.time.completed ?? step.time.created),
        ...tools.map((tool) => tool.time.completed ?? tool.time.created),
      )
      turns.push({
        session: record,
        ...(open.prompt ? { prompt: open.prompt } : {}),
        started: open.started,
        ended,
        harness: first.model.providerID,
        model: first.model.id,
        agent: first.agent || record.customAgent || record.agent || "build",
        outcome: last.finish === "error" || last.error ? "failed" : last.finish === "unknown" ? "interrupted" : "succeeded",
        tools,
        cacheRead: steps.reduce((sum, step) => sum + (step.tokens?.cache.read ?? 0), 0),
        cacheWrite: steps.reduce((sum, step) => sum + (step.tokens?.cache.write ?? 0), 0),
        uncachedInput: steps.reduce((sum, step) => sum + (step.tokens?.input ?? 0), 0),
        reasoning: steps.reduce((sum, step) => sum + (step.tokens?.reasoning ?? 0), 0),
        cost: steps.reduce((sum, step) => sum + (step.cost ?? 0), 0),
        // Before per-turn usage, a step kept only its last request's tokens.
        input: steps.reduce((sum, step) => sum + (step.tokens ? step.tokens.input + step.tokens.cache.read + step.tokens.cache.write : 0), 0),
        output: steps.reduce((sum, step) => sum + (step.tokens ? step.tokens.output + step.tokens.reasoning : 0), 0),
        estimated: true,
        cacheEstimated: true,
      })
    }
    open = undefined
  }
  for (const message of messages) {
    if (message.type === "user") {
      close()
      open = { prompt: message.id, started: message.time.created, steps: [] }
    } else if (message.type === "assistant") {
      open ??= { started: message.time.created, steps: [] }
      open.steps.push(message)
    } else if (message.type === "compaction") close()
  }
  close()
  return turns
}

// ── Tool, skill, project & activity helpers ──────────────────────────────────────────────────

const TOOL_ALIASES: Record<string, string> = {
  bash: "bash",
  shell: "bash",
  run_command: "bash",
  read: "read",
  read_file: "read",
  readfile: "read",
  edit: "edit",
  edit_file: "edit",
  multiedit: "edit",
  notebookedit: "edit",
  patch: "edit",
  apply_patch: "edit",
  write: "write",
  write_file: "write",
  writefile: "write",
  glob: "glob",
  find_by_name: "glob",
  grep: "grep",
  grep_search: "grep",
  webfetch: "webfetch",
  read_url_content: "webfetch",
  websearch: "websearch",
  search_web: "websearch",
  task: "task",
  agent: "task",
  invoke_subagent: "task",
  question: "question",
  ask_question: "question",
  askuserquestion: "question",
  skill: "skill",
  load_skill: "skill",
  loadskill: "skill",
  use_skill: "skill",
  useskill: "skill",
  todowrite: "todowrite",
  update_steps: "todowrite",
  sendmessage: "send_message",
  send_message: "send_message",
  schedulewakeup: "schedule",
  schedule: "schedule",
  toolsearch: "tool_search",
}

function parseExplicitMcp(name: string): { server: string; tool: string } | undefined {
  const double = /^mcp__(.+?)__(.+)$/.exec(name)
  if (double) return { server: double[1]!, tool: double[2]! }
  const colon = /^mcp:([^:]+):(.+)$/.exec(name)
  if (colon) return { server: colon[1]!, tool: colon[2]! }
  return undefined
}

function classifyTool(
  name: string,
  knownMcpServers: ReadonlyArray<string>,
): { canonical: string; display: string; miTool?: string; mcpServer?: string; mcpTool?: string } {
  if (isMiTool(name)) {
    const miTool = extractMiToolName(name)!
    return { canonical: `mi:${miTool}`, display: `mi:${miTool}`, miTool }
  }
  const explicit = parseExplicitMcp(name)
  if (explicit) {
    return {
      canonical: `${explicit.server}:${explicit.tool}`,
      display: `${explicit.server}:${explicit.tool}`,
      mcpServer: explicit.server,
      mcpTool: explicit.tool,
    }
  }
  const lower = name.toLowerCase()
  const alias = TOOL_ALIASES[lower]
  if (alias) return { canonical: alias, display: alias }
  for (const server of knownMcpServers) {
    if (name.startsWith(`${server}_`) && name.length > server.length + 1) {
      const mcpTool = name.slice(server.length + 1)
      return { canonical: `${server}:${mcpTool}`, display: `${server}:${mcpTool}`, mcpServer: server, mcpTool }
    }
  }
  return { canonical: lower, display: name }
}

function extractSkillFromInput(input: Record<string, unknown>): string | undefined {
  for (const key of ["skill", "id", "name", "skill_name", "command"]) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

function extractSkillFromPath(file: string): string | undefined {
  const normalized = file.replaceAll("\\", "/")
  const match = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/i.exec(normalized) ?? /(?:^|\/)([^/]+)\/SKILL\.md$/i.exec(normalized)
  return match?.[1]
}

/** Unwraps `bash -lc "..."` wrappers and leading `cd <dir> &&` prefixes so shell stats show the real command. */
function unwrapShellCommand(command: string): string {
  let text = command.trim()
  const match = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh\s+-[a-z]*c[a-z]*\s+([\s\S]+)$/i.exec(text)
  if (match) {
    const inner = match[1]!.trim()
    text =
      (inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))
        ? inner.slice(1, -1).trim()
        : inner
  }
  while (/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/.test(text)) {
    text = text.replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/, "").trim()
  }
  return text
}

function computeProjects(turns: ReadonlyArray<Turn>): ProjectStat[] {
  const map = new Map<string, { directory: string; sessions: Set<string>; turns: number; agentMs: number; cost: number }>()
  for (const turn of turns) {
    const directory = turn.session.project ?? turn.session.directory
    const row = map.get(directory) ?? { directory, sessions: new Set<string>(), turns: 0, agentMs: 0, cost: 0 }
    row.sessions.add(turn.session.id)
    row.turns++
    row.agentMs += Math.max(0, turn.ended - turn.started)
    row.cost += turn.cost
    map.set(directory, row)
  }
  const baseCounts = new Map<string, number>()
  for (const dir of map.keys()) {
    const base = path.basename(dir) || dir
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1)
  }
  return [...map.values()]
    .map((item) => {
      const base = path.basename(item.directory) || item.directory
      const parent = path.basename(path.dirname(item.directory))
      const name = (baseCounts.get(base) ?? 0) > 1 && parent ? `${parent}/${base}` : base
      return {
        directory: item.directory,
        name,
        sessions: item.sessions.size,
        turns: item.turns,
        agentMs: item.agentMs,
        cost: item.cost,
      }
    })
    .toSorted((a, b) => b.turns - a.turns || b.agentMs - a.agentMs || a.name.localeCompare(b.name))
}

function localDateKey(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

function parseDateKey(key: string): Date {
  const [y, m, d] = key.split("-").map(Number)
  return new Date(y!, m! - 1, d!)
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
  return next
}

function computeActivity(
  turns: ReadonlyArray<Turn>,
  lost: ReadonlyArray<TurnEvent>,
  since: number | undefined,
  until: number,
): Stats["activity"] {
  const byDate = new Map<string, number>()
  const byWeekday = Array.from({ length: 7 }, () => 0)
  const byHour = Array.from({ length: 24 }, () => 0)
  let earliest = Infinity

  const add = (ts: number) => {
    if (!Number.isFinite(ts) || ts <= 0) return
    if (ts < earliest) earliest = ts
    const d = new Date(ts)
    const key = localDateKey(ts)
    byDate.set(key, (byDate.get(key) ?? 0) + 1)
    byWeekday[d.getDay()]!++
    byHour[d.getHours()]!++
  }
  for (const turn of turns) add(turn.started)
  for (const event of lost) add(event.started)

  const dates = [...byDate.keys()].toSorted()
  const activeDays = dates.length

  let busiestDay: { date: string; turns: number } | undefined
  for (const [date, count] of byDate) {
    if (!busiestDay || count > busiestDay.turns || (count === busiestDay.turns && date > busiestDay.date)) {
      busiestDay = { date, turns: count }
    }
  }

  let peakHour: { hour: number; turns: number } | undefined
  for (let hour = 0; hour < 24; hour++) {
    const count = byHour[hour]!
    if (count > 0 && (!peakHour || count > peakHour.turns)) {
      peakHour = { hour, turns: count }
    }
  }

  // Longest streak across active dates.
  let longestStreakDays = 0
  let run = 0
  let prev: Date | undefined
  for (const key of dates) {
    const cur = parseDateKey(key)
    if (prev && Math.round((cur.getTime() - prev.getTime()) / DAY) === 1) {
      run++
    } else {
      run = 1
    }
    if (run > longestStreakDays) longestStreakDays = run
    prev = cur
  }

  // Current streak ending today (or yesterday if no turns yet today).
  let currentStreakDays = 0
  const today = new Date(until)
  const todayAnchor = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  let cursor = byDate.has(localDateKey(todayAnchor.getTime())) ? todayAnchor : addDays(todayAnchor, -1)
  while (byDate.has(localDateKey(cursor.getTime()))) {
    currentStreakDays++
    cursor = addDays(cursor, -1)
  }

  // Last 14 calendar days ending at `until` for sparkline.
  const recentDays: Array<{ date: string; turns: number }> = []
  for (let offset = 13; offset >= 0; offset--) {
    const key = localDateKey(addDays(todayAnchor, -offset).getTime())
    recentDays.push({ date: key, turns: byDate.get(key) ?? 0 })
  }

  const earliestAnchor = earliest < Infinity ? parseDateKey(localDateKey(earliest)) : undefined
  const totalDays =
    since !== undefined
      ? Math.max(activeDays, Math.round((until - since) / DAY))
      : earliestAnchor
        ? Math.max(activeDays, Math.round((todayAnchor.getTime() - earliestAnchor.getTime()) / DAY) + 1)
        : 0

  return {
    activeDays,
    totalDays,
    currentStreakDays,
    longestStreakDays,
    ...(busiestDay ? { busiestDay } : {}),
    ...(peakHour ? { peakHour } : {}),
    byWeekday,
    byHour,
    recentDays,
  }
}

/** A turn's stats event: its prompt's, or for a turn the harness started, one that ran when it did. */
function matches(event: TurnEvent, turn: Turn) {
  if (turn.prompt !== undefined) return event.message === turn.prompt
  return event.message === undefined && event.started <= turn.started + 1000 && event.time >= turn.started
}

function permissionOf(tool: Tool): { effect?: string; rule?: string; waited?: number } | undefined {
  const metadata = "metadata" in tool.state ? tool.state.metadata : undefined
  const permission = metadata?.permission
  return permission && typeof permission === "object" && !Array.isArray(permission) ? (permission as { effect?: string; rule?: string; waited?: number }) : undefined
}

const filePath = (input: Record<string, unknown>) => {
  const value = input.path ?? input.filePath ?? input.file_path
  return typeof value === "string" && value ? value : undefined
}

function relative(file: string, directory: string) {
  if (!path.isAbsolute(file)) return file
  const inside = path.relative(directory, file)
  return inside && !inside.startsWith("..") && !path.isAbsolute(inside) ? inside : file
}

/** A command as one short line: its first line, spaces collapsed. */
export function normalizeCommand(command: string) {
  const line = command.trim().split("\n")[0]!.replace(/\s+/g, " ").trim()
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

function toolLabel(name: string, input: Record<string, unknown>, directory: string) {
  if (name === "bash" && typeof input.command === "string") return normalizeCommand(input.command)
  const file = filePath(input)
  return file ? `${name} ${relative(file, directory)}` : name
}

class Tally {
  private readonly items = new Map<string, { count: number; sessions: Set<string> }>()

  add(key: string, session: string) {
    const item = this.items.get(key) ?? { count: 0, sessions: new Set<string>() }
    item.count++
    item.sessions.add(session)
    this.items.set(key, item)
  }

  count(key: string) {
    return this.items.get(key)?.count ?? 0
  }

  top(keep: (item: Counted) => boolean = () => true): Counted[] {
    return [...this.items]
      .map(([key, item]) => ({ key, count: item.count, sessions: item.sessions.size }))
      .filter(keep)
      .toSorted((a, b) => b.count - a.count || a.key.localeCompare(b.key))
      .slice(0, TOP)
  }
}

/** One action per finding. */
function insights(stats: Stats, denied: Tally): string[] {
  const found: string[] = []
  const command = stats.friction.failedCommands[0]
  if (command && command.count >= 3)
    found.push(`\`${command.key}\` failed ${times(command.count)} in ${plural(command.sessions, "session")}: add a skill or an AGENTS.md note on how to run it.`)
  for (const item of stats.friction.approved)
    if (item.count >= 3 && item.count === item.asked && denied.count(item.key) === 0) {
      found.push(`You approved \`${item.key}\` ${item.count} of ${item.asked} times: allow it in .mi/permissions.json.`)
      break
    }
  const file = stats.friction.rereadFiles[0]
  if (file && file.count >= 5 && file.sessions >= 3)
    found.push(`${file.key} was read ${times(file.count)} in ${plural(file.sessions, "session")}: summarize what agents need from it in AGENTS.md.`)
  if (stats.time.looping > 0)
    found.push(`${plural(stats.time.looping, "turn")} repeated the same tool call ${LOOP_RUN}+ times in a row: check for a flaky command or a missing instruction.`)
  const modelFit = modelFitInsight(stats)
  if (modelFit) found.push(modelFit)
  const flakyTool = stats.tools.byTool.find((item) => item.name !== "bash" && item.calls >= 10 && item.errors / item.calls >= 0.25)
  if (flakyTool)
    found.push(`\`${flakyTool.name}\` errored on ${percent(flakyTool.errors, flakyTool.calls)} of calls (${flakyTool.errors}/${flakyTool.calls}): check its config, permissions, or inputs.`)
  const flakyAgent = stats.agents.subagents.find((item) => item.runs >= 5 && item.failed / item.runs >= 0.3)
  if (flakyAgent)
    found.push(`Subagent \`${flakyAgent.name}\` failed ${flakyAgent.failed} of ${flakyAgent.runs} runs (${percent(flakyAgent.failed, flakyAgent.runs)}): review its prompt, model, or permissions.`)
  return found
}

// ── Git diff-kept check ──────────────────────────────────────────────────────────────────────

interface GitRepoSnapshot {
  readonly prefix: string
  readonly dirty: ReadonlySet<string>
  readonly deletedWorking: ReadonlySet<string>
  readonly commits: ReadonlyArray<{ readonly timeMs: number; readonly isRevert: boolean; readonly files: ReadonlyMap<string, string> }>
}

function defaultGitRunner(cwd: string, args: ReadonlyArray<string>): string | undefined {
  if (!existsSync(cwd)) return undefined
  try {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    })
    if (proc.exitCode !== 0) return undefined
    return proc.stdout.toString()
  } catch {
    return undefined
  }
}

function normalizeGitPath(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^"(.*)"$/, "$1")
}

function parseStatusPorcelain(output: string): { dirty: Set<string>; deletedWorking: Set<string> } {
  const dirty = new Set<string>()
  const deletedWorking = new Set<string>()
  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.length < 4) continue
    const x = rawLine[0]!
    const y = rawLine[1]!
    const rest = rawLine.slice(3)
    const file = normalizeGitPath(rest.includes(" -> ") ? rest.slice(rest.indexOf(" -> ") + 4) : rest)
    if (!file) continue
    if (x === "D" || y === "D") deletedWorking.add(file)
    else dirty.add(file)
  }
  return { dirty, deletedWorking }
}

function parseGitLogNameStatus(output: string): GitRepoSnapshot["commits"] {
  const commits: Array<{ timeMs: number; isRevert: boolean; files: Map<string, string> }> = []
  let current: { timeMs: number; isRevert: boolean; files: Map<string, string> } | undefined
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line) continue
    if (line.startsWith("MI_COMMIT:")) {
      const rest = line.slice("MI_COMMIT:".length)
      const sep = rest.indexOf(":")
      const sec = sep >= 0 ? Number(rest.slice(0, sep)) : Number(rest)
      const subject = sep >= 0 ? rest.slice(sep + 1).trim() : ""
      current = {
        timeMs: Number.isFinite(sec) ? sec * 1000 : 0,
        isRevert: /^revert\b/i.test(subject),
        files: new Map(),
      }
      commits.push(current)
      continue
    }
    if (!current) continue
    const parts = line.split("\t")
    if (parts.length < 2) continue
    const status = parts[0]!.trim()
    // Renames/copies list `R100\told\tnew`; track the destination path (and source for deletions).
    const file = normalizeGitPath(parts.length >= 3 ? parts[2]! : parts[1]!)
    if (file) current.files.set(file, status)
    if (parts.length >= 3 && status.startsWith("R")) {
      const oldFile = normalizeGitPath(parts[1]!)
      if (oldFile) current.files.set(oldFile, "D")
    }
  }
  return commits
}

function loadGitRepoSnapshot(directory: string, gitRunner: StatsGitRunner): GitRepoSnapshot | undefined {
  const inside = gitRunner(directory, ["rev-parse", "--is-inside-work-tree"])
  if (!inside || inside.trim() !== "true") return undefined
  const prefixRaw = gitRunner(directory, ["rev-parse", "--show-prefix"])
  const prefix = prefixRaw ? normalizeGitPath(prefixRaw.trim()) : ""
  const statusOut = gitRunner(directory, ["status", "--porcelain=v1", "--untracked-files=all"])
  if (statusOut === undefined) return undefined
  const { dirty, deletedWorking } = parseStatusPorcelain(statusOut)
  const logOut = gitRunner(directory, ["log", "--name-status", "--format=MI_COMMIT:%ct:%s", "-n", "200"])
  const commits = logOut ? parseGitLogNameStatus(logOut) : []
  return { prefix, dirty, deletedWorking, commits }
}

function isFileDiffKept(snapshot: GitRepoSnapshot, rawFile: string, turnStartedMs: number): boolean {
  const normalized = normalizeGitPath(rawFile)
  const candidates = snapshot.prefix && !normalized.startsWith(snapshot.prefix) ? [snapshot.prefix + normalized, normalized] : [normalized]
  // Commits are newest-first. Inspect the most recent commit touching this file after the turn began.
  const clockSkewMs = 5_000
  for (const commit of snapshot.commits) {
    if (commit.timeMs < turnStartedMs - clockSkewMs) break
    for (const candidate of candidates) {
      const status = commit.files.get(candidate)
      if (!status) continue
      if (commit.isRevert) return false
      if (status === "D") return candidates.some((c) => snapshot.dirty.has(c))
      // File was committed (added/modified/renamed); kept unless deleted in working tree.
      return !candidates.some((c) => snapshot.deletedWorking.has(c))
    }
  }
  // No commit after this turn touched the file: kept only if the working tree still carries uncommitted edits.
  if (candidates.some((c) => snapshot.deletedWorking.has(c))) return false
  return candidates.some((c) => snapshot.dirty.has(c))
}

function computeDiffKept(
  sessions: Map<string, Turn[]>,
  turnRecordsBySession: Map<string, Map<string, TurnRecord>>,
  gitRunner: StatsGitRunner,
): NonNullable<Stats["quality"]["diffKept"]> | undefined {
  const repoCache = new Map<string, GitRepoSnapshot | undefined>()
  const snapshotFor = (dir: string) => {
    if (!repoCache.has(dir)) repoCache.set(dir, loadGitRepoSnapshot(dir, gitRunner))
    return repoCache.get(dir)
  }

  let kept = 0
  let checked = 0
  const byModel = new Map<string, { harness: string; model: string; kept: number; checked: number }>()

  for (const [id, list] of sessions) {
    const records = turnRecordsBySession.get(id)
    if (!records?.size) continue
    for (const turn of list) {
      if (!turn.prompt) continue
      const record = records.get(turn.prompt)
      const files = record?.files
      if (!files?.length) continue
      const snapshot = snapshotFor(turn.session.directory)
      if (!snapshot) continue
      let keptFiles = 0
      for (const file of files) {
        if (isFileDiffKept(snapshot, file, turn.started)) keptFiles++
      }
      const turnKept = keptFiles * 2 >= files.length
      checked++
      if (turnKept) kept++
      const key = `${turn.harness}\0${turn.model}`
      const row = byModel.get(key) ?? { harness: turn.harness, model: turn.model, kept: 0, checked: 0 }
      row.checked++
      if (turnKept) row.kept++
      byModel.set(key, row)
    }
  }

  if (checked === 0) return undefined
  return {
    kept,
    checked,
    byModel: [...byModel.values()].toSorted(
      (a, b) => b.checked - a.checked || b.kept - a.kept || a.harness.localeCompare(b.harness) || a.model.localeCompare(b.model),
    ),
  }
}

const MIN_MODEL_FIT_TURNS = 3

function modelFitInsight(stats: Stats): string | undefined {
  const diffKept = stats.quality.diffKept
  if (!diffKept || diffKept.byModel.length < 2) return undefined
  const costPerTurn = new Map<string, number>()
  for (const row of stats.usage) {
    if (row.turns > 0 && row.cost > 0) costPerTurn.set(`${row.harness}\0${row.model}`, row.cost / row.turns)
  }
  const candidates = diffKept.byModel
    .filter((row) => row.checked >= MIN_MODEL_FIT_TURNS)
    .map((row) => ({
      ...row,
      rate: row.kept / row.checked,
      costPerTurn: costPerTurn.get(`${row.harness}\0${row.model}`),
    }))
    .filter((row): row is typeof row & { costPerTurn: number } => row.costPerTurn !== undefined && row.costPerTurn > 0)
  if (candidates.length < 2) return undefined

  candidates.sort((a, b) => b.costPerTurn - a.costPerTurn)
  const frontier = candidates[0]!
  for (let i = candidates.length - 1; i >= 1; i--) {
    const cheaper = candidates[i]!
    if (cheaper.costPerTurn <= frontier.costPerTurn * 0.7 && cheaper.rate >= frontier.rate - 0.05 && cheaper.rate >= 0.6) {
      const cheaperName = cheaper.model || cheaper.harness
      const frontierName = frontier.model || frontier.harness
      return `\`${cheaperName}\` matched \`${frontierName}\`'s diff-kept rate (${percent(cheaper.kept, cheaper.checked)} vs ${percent(frontier.kept, frontier.checked)}) at ${money(cheaper.costPerTurn)}/turn vs ${money(frontier.costPerTurn)}/turn: route routine turns to \`${cheaperName}\`.`
    }
  }
  return undefined
}

// ── Command prefix sanitization ──────────────────────────────────────────────────────────────

const WRAPPER_COMMANDS = new Set(["sudo", "env", "time", "nice", "nohup", "command", "exec", "timeout"])
const SUBCOMMAND_COMMANDS = new Set([
  "git", "gh", "bun", "npm", "pnpm", "yarn", "uv", "pip", "pip3", "poetry", "cargo", "go",
  "docker", "kubectl", "helm", "terraform", "mise", "nix", "systemctl", "brew",
  "apt", "pacman", "dotnet", "swift", "gradle", "mvn", "bazel", "turbo", "nx", "prisma", "aws",
  "gcloud", "az", "fly", "vercel", "stripe", "supabase",
])
const SYSTEM_BIN_PREFIX = /^\/(?:usr|bin|sbin|opt|nix|homebrew)\b/i

/** Reduces an arbitrary shell command to a safe, argument-free, path-free prefix (e.g. `bun test`, `git push`). */
export function sanitizeCommandPrefix(raw: string): string {
  const firstSegment = raw.trim().split(/&&|\|\||[;|]/)[0]?.trim() ?? ""
  if (!firstSegment) return "other"
  const parts = firstSegment.split(/\s+/).filter(Boolean)
  let index = 0
  // Skip env assignments (e.g. API_KEY=secret) and benign command wrappers.
  while (index < parts.length) {
    const token = parts[index]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index++
      continue
    }
    if (WRAPPER_COMMANDS.has(token.toLowerCase()) && index + 1 < parts.length) {
      index++
      continue
    }
    break
  }
  const head = parts[index]
  if (!head) return "other"
  let cmd = head.replace(/^['"]|['"]$/g, "")
  if (cmd.includes("@") || cmd.includes("://") || cmd.includes("=") || cmd.startsWith("-")) return "other"
  if (cmd.includes("/") || cmd.includes("\\")) {
    if (!SYSTEM_BIN_PREFIX.test(cmd)) return "script"
    cmd = path.posix.basename(cmd.replaceAll("\\", "/"))
  }
  const lower = cmd.toLowerCase()
  if (!/^[a-z0-9][a-z0-9._+-]{0,31}$/.test(lower)) return "other"
  if (SUBCOMMAND_COMMANDS.has(lower) && index + 1 < parts.length) {
    const next = parts[index + 1]!.replace(/^['"]|['"]$/g, "")
    if (/^[a-z][a-z0-9-]{0,23}$/.test(next)) return `${lower} ${next}`
  }
  return lower
}

// ── Formatting ───────────────────────────────────────────────────────────────────────────────

export type StatsFormat = "text" | "md"
export type StatsTab = "overview" | "tools" | "agents" | "quality"

export const STATS_TABS: ReadonlyArray<{ readonly id: StatsTab; readonly label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "tools", label: "Tools & Skills" },
  { id: "agents", label: "Agents" },
  { id: "quality", label: "Quality & Friction" },
]

/** `7d`, `30d`, `all`… → the start of the period, or undefined for all of it. */
export function parsePeriod(period: string, now = Date.now()): number | undefined {
  if (period === "all") return undefined
  const match = /^(\d+)([dw])$/.exec(period)
  if (!match || Number(match[1]) === 0) throw new Error(`unknown period: ${period} (use 7d, 30d, 4w or all)`)
  return now - Number(match[1]) * (match[2] === "w" ? 7 : 1) * DAY
}

interface Formatter {
  readonly out: string[]
  readonly md: boolean
  heading(text: string): void
  line(text: string): void
  table(headers: string[], rows: string[][], right?: number[]): void
  code(text: string): string
}

function createFormatter(format: StatsFormat): Formatter {
  const md = format === "md"
  const out: string[] = []
  return {
    out,
    md,
    heading: (text) => out.push("", ...(md ? [`## ${text}`, ""] : [text.toUpperCase()])),
    line: (text) => out.push(md ? `- ${text}` : `  ${text}`),
    table: (headers, rows, right = []) => {
      if (rows.length === 0) return
      if (md) {
        out.push("", `| ${headers.join(" | ")} |`, `| ${headers.map((_, index) => (right.includes(index) ? "---:" : "---")).join(" | ")} |`)
        for (const row of rows) out.push(`| ${row.map((cell) => cell.replaceAll("|", "\\|")).join(" | ")} |`)
        out.push("")
        return
      }
      const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => row[index]!.length)))
      const render = (row: string[]) =>
        `  ${row.map((cell, index) => (right.includes(index) ? cell.padStart(widths[index]!) : cell.padEnd(widths[index]!))).join("  ").trimEnd()}`
      out.push(render(headers), ...rows.map(render))
    },
    code: (text) => (md ? `\`${text}\`` : text),
  }
}

function renderHeader(f: Formatter, stats: Stats) {
  const period = stats.since === undefined ? "all time" : `last ${Math.round((stats.until - stats.since) / DAY)} days`
  f.out.push(f.md ? `# Mi stats: ${period}` : `Mi stats: ${period}${stats.directory ? ` in ${stats.directory}` : ""}`)
  if (f.md && stats.directory) f.out.push("", `Project: ${f.code(stats.directory)}`)
  if (stats.turns === 0) {
    f.out.push("", "No agent turns in this period.")
    return false
  }
  const cost = stats.usage.reduce((sum, row) => sum + row.cost, 0)
  const estimated = stats.usage.some((row) => row.estimated && row.cost > 0)
  const extras = [
    stats.tools.total ? `${stats.tools.total.toLocaleString()} tool calls` : undefined,
    stats.skills.total ? `${plural(stats.skills.total, "skill use")}` : undefined,
    stats.efficiency.cacheHitRate !== undefined ? `${Math.round(stats.efficiency.cacheHitRate * 100)}% cache hit` : undefined,
  ].filter(Boolean)
  f.out.push(
    "",
    `${plural(stats.turns, "turn")} in ${plural(stats.sessions, "session")}, ${duration(stats.agentMs)} of agent time, ${money(cost)}${estimated ? " (partly estimated)" : ""}.`,
  )
  if (extras.length) f.out.push(extras.join(" · ") + ".")
  return true
}

function renderOverview(f: Formatter, stats: Stats, names: (harness: string) => string) {
  const estimated = stats.usage.some((row) => row.estimated && row.cost > 0)
  f.heading("Usage and spend")
  f.table(
    ["Harness", "Model", "Turns", "Share", "Tokens in", "Tokens out", "Cache", "Cost"],
    stats.usage.map((row) => [
      names(row.harness),
      row.model || "default",
      String(row.turns),
      percent(row.turns, stats.turns),
      tokens(row.input),
      tokens(row.output),
      row.cacheHitRate !== undefined ? `${Math.round(row.cacheHitRate * 100)}%` : "—",
      row.cost === 0 && NO_COST_HARNESSES.has(row.harness) ? "—" : `${money(row.cost)}${row.estimated && row.cost > 0 ? "*" : ""}`,
    ]),
    [2, 3, 4, 5, 6, 7],
  )
  if (estimated) f.out.push(`${f.md ? "\\*" : "  *"} Spread from session totals recorded before Mi kept usage per turn.`)
  if (stats.limits.length)
    f.table(
      ["Plan window", "Used", "Resets"],
      stats.limits.map((item) => [`${names(item.harness)} · ${item.label}`, `${Math.round(item.usedPercent)}%`, item.resetsAt ? new Date(item.resetsAt).toLocaleString() : ""]),
      [1],
    )

  if (stats.activity.activeDays > 0) {
    f.heading("Activity")
    const { activity } = stats
    const streakParts = [
      `Active days: ${activity.activeDays}${activity.totalDays ? ` of ${activity.totalDays}` : ""}`,
      activity.currentStreakDays > 0 ? `current streak ${plural(activity.currentStreakDays, "day")}` : undefined,
      activity.longestStreakDays > 1 ? `longest ${plural(activity.longestStreakDays, "day")}` : undefined,
    ].filter(Boolean)
    f.line(streakParts.join(" · ") + ".")
    const peakParts = [
      activity.busiestDay ? `Busiest day: ${activity.busiestDay.date} (${plural(activity.busiestDay.turns, "turn")})` : undefined,
      activity.peakHour ? `Peak hour: ${formatHour(activity.peakHour.hour)} (${plural(activity.peakHour.turns, "turn")})` : undefined,
      busiestWeekday(activity.byWeekday),
    ].filter(Boolean)
    if (peakParts.length) f.line(peakParts.join(" · ") + ".")
    const recentTotal = activity.recentDays.reduce((sum, day) => sum + day.turns, 0)
    if (recentTotal > 0) {
      f.line(`Last 14 days: ${sparkline(activity.recentDays.map((day) => day.turns))} (${plural(recentTotal, "turn")}).`)
    }
  }

  if (!stats.directory && stats.projects.length > 1) {
    f.heading("Projects")
    f.table(
      ["Project", "Sessions", "Turns", "Share", "Agent time", "Cost"],
      stats.projects.slice(0, 8).map((item) => [
        item.name,
        String(item.sessions),
        String(item.turns),
        percent(item.turns, stats.turns),
        duration(item.agentMs),
        money(item.cost),
      ]),
      [1, 2, 3, 4, 5],
    )
  }

  if (stats.switches.length) {
    f.heading("Harness switches")
    f.table(
      ["From", "To", "By", "Times"],
      stats.switches.map((item) => [names(item.from), names(item.to), item.by === "agent" ? "the agent" : "you", String(item.count)]),
      [3],
    )
  }
}

function renderToolsAndSkills(f: Formatter, stats: Stats, names: (harness: string) => string) {
  const { tools, skills } = stats
  f.heading("Tool usage")
  if (tools.total === 0) {
    f.line("No tool calls recorded in this period.")
  } else {
    f.line(
      `${tools.total.toLocaleString()} calls (${tools.avgPerTurn.toFixed(1)}/turn), ${tools.errors} errors (${percent(tools.errors, tools.total)})${tools.totalMs ? `, ${duration(tools.totalMs)} total tool time` : ""}.`,
    )
    f.table(
      ["Tool", "Calls", "Share", "Errors", "Err %", "Avg time", "Total time", "Sessions"],
      tools.byTool.slice(0, 12).map((item) => [
        f.code(item.name),
        String(item.calls),
        percent(item.calls, tools.total),
        String(item.errors),
        item.errors ? percent(item.errors, item.calls) : "0%",
        item.timed ? toolDuration(item.ms / item.timed) : "—",
        item.ms ? duration(item.ms) : "—",
        String(item.sessions),
      ]),
      [1, 2, 3, 4, 5, 6, 7],
    )
  }

  f.heading("Skills")
  if (skills.total === 0) {
    f.line("No skill uses recorded in this period.")
  } else {
    f.line(`${plural(skills.total, "use")} across ${plural(skills.unique, "unique skill")} (from skill tools and SKILL.md reads).`)
    f.table(
      ["Skill", "Uses", "Sessions", "Harnesses"],
      skills.bySkill.slice(0, 12).map((item) => [
        f.code(item.name),
        String(item.uses),
        String(item.sessions),
        item.harnesses.map(names).join(", "),
      ]),
      [1, 2],
    )
  }

  if (tools.mcpServers.length) {
    f.heading("MCP servers")
    f.table(
      ["Server", "Calls", "Tools", "Errors", "Time", "Sessions"],
      tools.mcpServers.slice(0, 10).map((item) => [
        f.code(item.server),
        String(item.calls),
        String(item.tools),
        String(item.errors),
        item.ms ? duration(item.ms) : "—",
        String(item.sessions),
      ]),
      [1, 2, 3, 4, 5],
    )
  }

  if (tools.miTools.length) {
    f.heading("Mi built-in tools")
    f.table(
      ["Tool", "Calls", "Errors", "Sessions"],
      tools.miTools.slice(0, 10).map((item) => [f.code(item.name), String(item.calls), String(item.errors), String(item.sessions)]),
      [1, 2, 3],
    )
  }

  if (tools.topBash.length) {
    f.heading("Top shell commands")
    f.table(
      ["Command", "Calls", "Errors", "Err %", "Sessions"],
      tools.topBash.slice(0, 10).map((item) => [
        f.code(item.prefix),
        String(item.calls),
        String(item.errors),
        item.errors ? percent(item.errors, item.calls) : "0%",
        String(item.sessions),
      ]),
      [1, 2, 3, 4],
    )
  }
}

function renderAgents(f: Formatter, stats: Stats, names: (harness: string) => string) {
  const { agents, subagents } = stats
  const totalModeTurns = agents.modes.reduce((sum, item) => sum + item.turns, 0)

  if (agents.modes.length) {
    f.heading("Primary agents & modes")
    f.table(
      ["Agent", "Sessions", "Turns", "Share", "Agent time", "Cost"],
      agents.modes.map((item) => [
        f.code(item.name),
        String(item.sessions),
        String(item.turns),
        percent(item.turns, totalModeTurns),
        duration(item.ms),
        money(item.cost),
      ]),
      [1, 2, 3, 4, 5],
    )
  }

  if (subagents.total) {
    f.heading("Subagents")
    f.line(`${plural(subagents.total, "subagent session")}, ${subagents.crossHarness} on another harness than their parent.`)
    if (agents.subagents.length) {
      f.table(
        ["Agent / preset", "Runs", "Success", "Failed", "Time", "Harnesses"],
        agents.subagents.map((item) => [
          f.code(item.name),
          String(item.runs),
          percent(item.succeeded, item.runs),
          String(item.failed),
          duration(item.ms),
          item.harnesses.map(names).join(", "),
        ]),
        [1, 2, 3, 4],
      )
    }
    f.heading("Subagent targets")
    f.table(
      ["Harness", "Model", "Sessions", "Not succeeded"],
      subagents.targets.map((item) => [names(item.harness), item.model || "default", String(item.count), String(item.failed)]),
      [2, 3],
    )
    if (subagents.byAgent?.length && subagents.byAgent.length > agents.subagents.length) {
      f.heading("Subagents by model")
      f.table(
        ["Preset / role", "Harness", "Model", "Runs", "Success"],
        subagents.byAgent.slice(0, 12).map((item) => [
          f.code(item.name),
          names(item.harness),
          item.model || "default",
          String(item.runs),
          percent(item.succeeded, item.runs),
        ]),
        [3, 4],
      )
    }
  } else if (!agents.modes.length) {
    f.heading("Agents")
    f.line("No agent runs recorded in this period.")
  } else {
    f.heading("Subagents")
    f.line("No subagent sessions in this period.")
  }
}

function renderQualityAndFriction(f: Formatter, stats: Stats, names: (harness: string) => string) {
  f.heading("Output quality")
  const { quality, efficiency } = stats
  if (quality.undone !== undefined && quality.undoBase)
    f.line(`Undo rate: ${percent(quality.undone, quality.undoBase)} (${quality.undone} of ${plural(quality.undoBase, "turn")} undone).`)
  else f.line("Undo rate: recorded from this version on.")
  f.line(`Turns per session: ${quality.turnsPerSession.toFixed(1)}. Avg turn time: ${duration(efficiency.avgTurnMs)}. Avg tools/turn: ${efficiency.avgToolsPerTurn.toFixed(1)}.`)
  if (efficiency.cacheHitRate !== undefined) {
    const promptTotal = efficiency.uncachedInputTokens + efficiency.cacheReadTokens + efficiency.cacheWriteTokens
    const cacheTurns = (efficiency.cacheByModel ?? []).reduce((sum, row) => sum + row.turns, 0)
    const parts = [
      `${tokens(efficiency.cacheReadTokens)} read`,
      ...(efficiency.cacheWriteTokens > 0 ? [`${tokens(efficiency.cacheWriteTokens)} write`] : []),
      `${tokens(efficiency.uncachedInputTokens)} uncached`,
    ]
    const scope = cacheTurns > 0 && cacheTurns < stats.turns ? ` across ${cacheTurns} of ${plural(stats.turns, "turn")}` : ""
    f.line(`Prompt cache hit rate: ${Math.round(efficiency.cacheHitRate * 100)}% (${parts.join(", ")} / ${tokens(promptTotal)} prompt tokens${scope}).`)
  }
  f.line(`Turns that changed files: ${percent(quality.changedFiles, stats.turns)} (${quality.changedFiles}).`)
  if (quality.diffKept && quality.diffKept.checked > 0) {
    f.line(
      `Diff-kept rate: ${percent(quality.diffKept.kept, quality.diffKept.checked)} (${quality.diffKept.kept} of ${plural(quality.diffKept.checked, "file-changing turn")} kept in git).`,
    )
    if (quality.diffKept.byModel.length > 0) {
      f.table(
        ["Harness", "Model", "Kept", "Checked", "Diff-kept"],
        quality.diffKept.byModel.map((row) => [
          names(row.harness),
          row.model || "default",
          String(row.kept),
          String(row.checked),
          percent(row.kept, row.checked),
        ]),
        [2, 3, 4],
      )
    }
  }

  if (efficiency.cacheByModel?.length) {
    const cacheEstimated = efficiency.cacheByModel.some((row) => row.estimated)
    f.heading("Prompt cache")
    const splitByModel = Boolean(
      efficiency.cacheByHarness && efficiency.cacheByHarness.length > 1 && efficiency.cacheByModel.length > efficiency.cacheByHarness.length,
    )
    if (splitByModel && efficiency.cacheByHarness) {
      f.table(
        ["Harness", "Turns", "Hit %", "Cache read", "Cache write", "Uncached"],
        efficiency.cacheByHarness.map((row) => [
          names(row.harness),
          String(row.turns),
          `${Math.round(row.hitRate * 100)}%${row.estimated ? "*" : ""}`,
          tokens(row.readTokens),
          tokens(row.writeTokens),
          tokens(row.uncachedTokens),
        ]),
        [1, 2, 3, 4, 5],
      )
      f.heading("Prompt cache by model")
    }
    f.table(
      ["Harness", "Model", "Turns", "Hit %", "Cache read", "Cache write", "Uncached"],
      efficiency.cacheByModel.map((row) => [
        names(row.harness),
        row.model || "default",
        String(row.turns),
        `${Math.round(row.hitRate * 100)}%${row.estimated ? "*" : ""}`,
        tokens(row.readTokens),
        tokens(row.writeTokens),
        tokens(row.uncachedTokens),
      ]),
      [2, 3, 4, 5, 6],
    )
    if (cacheEstimated) f.out.push(`${f.md ? "\\*" : "  *"} Based on last request per turn for turns recorded before Mi tracked per-request cache totals.`)
  }

  if (efficiency.editedFiles.length) {
    f.heading("Most-edited files")
    f.table(
      ["File", "Edits", "Sessions"],
      efficiency.editedFiles.map((item) => [f.code(item.key), String(item.count), String(item.sessions)]),
      [1, 2],
    )
  }

  f.heading("Time lost")
  const { time } = stats
  f.line(
    `Permission prompts: ${time.prompts}${time.promptsTimed ? `, ${duration(time.promptWaitMs)} waiting on ${time.promptsTimed === time.prompts ? "them" : `the ${time.promptsTimed} timed`}` : ""}.`,
  )
  if (time.questions) f.line(`Questions to you: ${time.questions}, ${duration(time.questionWaitMs)} until answered.`)
  f.line(`Interrupted turns: ${time.interrupted.turns} (${duration(time.interrupted.ms)}). Failed turns: ${time.failed.turns} (${duration(time.failed.ms)}).`)
  if (time.looping) f.line(`Looping turns (same tool call ${LOOP_RUN}+ times in a row): ${time.looping}.`)

  const { friction } = stats
  if (friction.denied.length || friction.approved.length || friction.failedCommands.length || friction.rereadFiles.length) {
    f.heading("Friction")
    const counted = (title: string, list: ReadonlyArray<Counted>) =>
      f.table([title, "Times", "Sessions"], list.map((item) => [f.code(item.key), String(item.count), String(item.sessions)]), [1, 2])
    counted("Most-failed commands", friction.failedCommands)
    counted("Most-denied permissions", friction.denied)
    f.table(
      ["Most-approved prompts", "Approved", "Sessions"],
      friction.approved.map((item) => [f.code(item.key), `${item.count}/${item.asked}`, String(item.sessions)]),
      [1, 2],
    )
    counted("Most-reread files", friction.rereadFiles)
  }
}

function renderSuggestions(f: Formatter, stats: Stats) {
  if (!stats.insights.length) return
  f.heading("Suggestions")
  for (const insight of stats.insights) f.out.push(f.md ? `- ${insight}` : `  • ${insight.replaceAll("`", "")}`)
}

export function formatStatsTab(
  stats: Stats,
  tab: StatsTab,
  format: StatsFormat = "text",
  names: (harness: string) => string = (id) => id,
): string {
  const f = createFormatter(format)
  if (!renderHeader(f, stats)) return f.out.join("\n") + "\n"
  switch (tab) {
    case "overview":
      renderOverview(f, stats, names)
      renderSuggestions(f, stats)
      break
    case "tools":
      renderToolsAndSkills(f, stats, names)
      break
    case "agents":
      renderAgents(f, stats, names)
      break
    case "quality":
      renderQualityAndFriction(f, stats, names)
      renderSuggestions(f, stats)
      break
  }
  return f.out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n"
}

export function formatStatsTabs(
  stats: Stats,
  names: (harness: string) => string = (id) => id,
): Record<StatsTab, string> {
  return {
    overview: formatStatsTab(stats, "overview", "text", names),
    tools: formatStatsTab(stats, "tools", "text", names),
    agents: formatStatsTab(stats, "agents", "text", names),
    quality: formatStatsTab(stats, "quality", "text", names),
  }
}

export function formatStats(stats: Stats, format: StatsFormat = "text", names: (harness: string) => string = (id) => id): string {
  const f = createFormatter(format)
  if (!renderHeader(f, stats)) return f.out.join("\n") + "\n"
  renderOverview(f, stats, names)
  renderToolsAndSkills(f, stats, names)
  renderAgents(f, stats, names)
  renderQualityAndFriction(f, stats, names)
  renderSuggestions(f, stats)
  return f.out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n"
}

const SPARK_BARS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

function sparkline(values: ReadonlyArray<number>): string {
  const max = Math.max(0, ...values)
  if (max === 0) return values.map(() => "·").join("")
  return values
    .map((v) => {
      if (v <= 0) return "·"
      const idx = Math.min(SPARK_BARS.length - 1, Math.floor((v / max) * (SPARK_BARS.length - 1)))
      return SPARK_BARS[idx]!
    })
    .join("")
}

function formatHour(hour: number): string {
  const start = String(hour).padStart(2, "0")
  const end = String((hour + 1) % 24).padStart(2, "0")
  return `${start}:00–${end}:00`
}

function busiestWeekday(byWeekday: ReadonlyArray<number>): string | undefined {
  let best = -1
  let bestCount = 0
  for (let i = 0; i < byWeekday.length; i++) {
    if (byWeekday[i]! > bestCount) {
      bestCount = byWeekday[i]!
      best = i
    }
  }
  return best >= 0 ? `Most active weekday: ${WEEKDAYS[best]!} (${plural(bestCount, "turn")})` : undefined
}

function toolDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`
  return duration(ms)
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`
const times = (count: number) => (count === 1 ? "once" : `${count} times`)
const percent = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "0%")
const money = (value: number) => `$${value.toFixed(2)}`

function tokens(value: number) {
  if (value >= 1e9) return `${(value / 1e9).toFixed(1)}B`
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`
  return String(value)
}

export function duration(ms: number) {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = minutes / 60
  return hours < 10 ? `${hours.toFixed(1)}h` : `${Math.round(hours)}h`
}
