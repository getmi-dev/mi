// `mi improve`: two-stage local session-mining, PR-review learning, and hybrid LLM synthesis engine.
// Stage 1 mines Mi's local SQLite database (and optionally recent merged PR reviews via `gh`) for measured
// evidence (permissions, failed commands, reread files, tool loops, user steering/corrections, workflows,
// model routing, and human PR review comments), filtered against existing repo/user config.
// Stage 2 optionally synthesizes concrete, repo-specific proposals via Mi's writer utility turn (hybrid mode)
// or hands the evidence dossier to an interactive agent session (`buildInvestigationPrompt`) backed by `session_read`.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionMessageAssistant, SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { parseAgent } from "./agents"
import { miDirs, resolveConfigFile } from "./dirs"
import { run } from "./git"
import { matches, parseRules, persistRules, type Rule } from "./permissions"
import { Store, type SessionRecord, type TurnRecord } from "./store"
import { buildPrompt } from "./writer"

export type ImproveProposalKind = "agents_md" | "skill" | "agent" | "permission" | "routing"
export type ImproveScope = "developer" | "project"
export type ImproveConfidence = "measured" | "hypothesis"
export type ImproveProposalSource = "heuristic" | "synthesized"
export type ImproveMode = "deterministic" | "hybrid"

export type ImproveProgressPhase =
  | "mining"
  | "prs"
  | "context"
  | "starting"
  | "thinking"
  | "streaming"
  | "validating"
  | "done"
  | "cancelled"
  | "error"

export interface ImproveProgressEvent {
  readonly runId: string
  readonly phase: ImproveProgressPhase
  readonly message: string
  readonly harness?: string
  readonly model?: string
  readonly reasoning?: string
  readonly output?: string
  readonly detectedTitles?: ReadonlyArray<string>
  readonly tool?: string
  readonly chars?: number
  readonly tokens?: { readonly input: number; readonly output: number; readonly reasoning?: number }
  readonly detail?: string
  readonly timestamp: number
}

export class ImproveCancelledError extends Error {
  constructor(message = "Improve run cancelled") {
    super(message)
    this.name = "ImproveCancelledError"
  }
}

/** Best-effort extraction of completed `"title": "..."` fields from a partial JSON stream of proposals. */
export function extractStreamingProposalTitles(text: string): string[] {
  const titles: string[] = []
  const seen = new Set<string>()
  const pattern = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    try {
      const title = JSON.parse(`"${match[1]}"`) as string
      const cleaned = title.trim()
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned)
        titles.push(cleaned)
      }
    } catch {
      // Incomplete or malformed escape sequence; skip until more arrives.
    }
  }
  return titles
}

export interface ImproveProposal {
  readonly id: string
  readonly kind: ImproveProposalKind
  readonly scope: ImproveScope
  readonly confidence: ImproveConfidence
  readonly title: string
  readonly summary: string
  readonly evidence: ReadonlyArray<string>
  readonly targetPath: string
  readonly content: string
  readonly impactEstimate?: string
  readonly source?: ImproveProposalSource
  readonly sessionIds?: ReadonlyArray<string>
}

export interface SteeringSample {
  readonly sessionId: string
  readonly kind: "correction" | "undo" | "interrupted"
  readonly prompt: string
  readonly previousContext?: string
  readonly time: number
}

export interface ImproveReport {
  readonly since?: number
  readonly until: number
  readonly directory?: string
  readonly mode: ImproveMode
  readonly sessionsAnalyzed: number
  readonly turnsAnalyzed: number
  readonly steeringTurnsAnalyzed: number
  readonly prCommentsAnalyzed: number
  readonly proposals: ReadonlyArray<ImproveProposal>
  readonly synthesizedBy?: { readonly harness: string; readonly model?: string }
  readonly synthesisNote?: string
  readonly prSourceNote?: string
  readonly skippedApplied?: number
}

export interface PrReviewCommentRecord {
  readonly prNumber: number
  readonly prTitle: string
  readonly prUrl?: string
  readonly author: string
  readonly body: string
  readonly path?: string
  readonly diffHunk?: string
  readonly kind?: "inline" | "review"
  readonly isResolved?: boolean
  readonly isBot?: boolean
}

export interface PrFetchResult {
  readonly comments: ReadonlyArray<PrReviewCommentRecord>
  readonly note?: string
}

export type PrCommentFetcher = (directory: string, options?: { readonly limit?: number }) => Promise<PrFetchResult>

export interface ImproveSynthesizerInput {
  readonly prompt: string
  readonly context: ReadonlyArray<readonly [string, string]>
  readonly baseDir: string
  readonly writer?: string
  readonly signal?: AbortSignal
}

export interface ImproveSynthesizerResult {
  readonly reply: string
  readonly harness: string
  readonly model?: string
}

export type ImproveSynthesizer = (input: ImproveSynthesizerInput) => Promise<ImproveSynthesizerResult>

export interface ImproveOptions {
  readonly since?: number
  readonly until?: number
  readonly directory?: string
  readonly baseDir?: string
  readonly homeDir?: string
  readonly scope?: ImproveScope
  readonly includePr?: boolean
  readonly prLimit?: number
  readonly prFetcher?: PrCommentFetcher
  readonly checkDiffKept?: boolean
  readonly gitRunner?: ImproveGitRunner
  /** Keep proposals whose exact rules/markers/files are already present on disk (used by `--apply` for idempotency). */
  readonly includeApplied?: boolean
  /** Disable Stage 2 LLM writer synthesis even when `synthesizer` is provided. */
  readonly offline?: boolean
  /** Optional `harness[/model]` override for Stage 2 writer synthesis. */
  readonly writer?: string
  /** Optional Stage 2 synthesizer (wired by Core using Mi's read-only utility turn). */
  readonly synthesizer?: ImproveSynthesizer
  /** Optional live progress callback for UI/CLI streaming feedback. */
  readonly onProgress?: (event: Omit<ImproveProgressEvent, "runId" | "timestamp">) => void
  /** Optional abort signal to cancel mining or synthesis cleanly. */
  readonly signal?: AbortSignal
}

export interface ApplyProposalResult {
  readonly path: string
  readonly action: "created" | "updated" | "unchanged"
}

export type ImproveFormat = "text" | "md"

/** Synchronous git command runner used for diff-kept checks; returns stdout on exit 0 or undefined on failure. */
export type ImproveGitRunner = (cwd: string, args: ReadonlyArray<string>) => string | undefined

/** Minimal store surface needed by `mi improve`. */
export type ImproveSource = Pick<Store, "sessions" | "messages" | "turns" | "events">

interface ImproveMetrics {
  readonly usage: ReadonlyArray<{ readonly harness: string; readonly model: string; readonly turns: number; readonly cost: number }>
  readonly time: { readonly looping: number }
  readonly friction: { readonly rereadFiles: ReadonlyArray<{ readonly key: string; readonly count: number; readonly sessions: number }> }
  readonly quality: {
    readonly undoneByModel?: ReadonlyArray<{ readonly harness: string; readonly model: string; readonly undone: number }>
    readonly diffKept?: {
      readonly kept: number
      readonly checked: number
      readonly byModel: ReadonlyArray<{ readonly harness: string; readonly model: string; readonly kept: number; readonly checked: number }>
    }
  }
}

type Tool = SessionMessageAssistantTool
type Assistant = SessionMessageAssistant
type TurnEvent = Extract<ReturnType<ImproveSource["events"]>[number], { kind: "turn" }>

interface MinedTurn {
  readonly session: SessionRecord
  readonly promptId?: string
  readonly promptText?: string
  readonly started: number
  readonly ended: number
  readonly harness: string
  readonly model: string
  readonly tools: Tool[]
  readonly cost: number
  readonly editedFiles: number
  readonly outcome?: TurnEvent["outcome"]
}

interface FailedCommandSummary {
  readonly command: string
  readonly count: number
  readonly sessions: Set<string>
  readonly recoveries: Map<string, number>
  readonly sampleError?: string
}

const EMPTY_STORE: ImproveSource = { sessions: () => [], messages: () => [], turns: () => [], events: () => [] }
const DAY = 86_400_000
const MONTH_MS = 30 * DAY
const VALID_KINDS: ReadonlyArray<ImproveProposalKind> = ["agents_md", "skill", "agent", "permission", "routing"]
const VALID_CONFIDENCES: ReadonlyArray<ImproveConfidence> = ["measured", "hypothesis"]

/** Runs `mi improve` straight from `dataDir/mi.db` (read-only, without starting the host). */
export async function readImprove(dataDir: string, options: ImproveOptions = {}): Promise<ImproveReport> {
  const file = path.join(dataDir, "mi.db")
  if (!existsSync(file)) return analyzeImprove(EMPTY_STORE, options)
  const store = new Store(file, { readonly: true })
  try {
    return await analyzeImprove(store, options)
  } finally {
    store.close()
  }
}

/** Analyzes local sessions (and optional PR review comments), then optionally runs Stage 2 writer synthesis. */
export async function analyzeImprove(store: ImproveSource, options: ImproveOptions = {}): Promise<ImproveReport> {
  const checkCancelled = () => {
    if (options.signal?.aborted) throw new ImproveCancelledError()
  }
  checkCancelled()
  options.onProgress?.({ phase: "mining", message: "Mining local sessions…" })

  const until = options.until ?? Date.now()
  const since = options.since ?? 0
  const scope: ImproveScope = options.scope ?? "project"
  const homeDir = options.homeDir ?? os.homedir()

  const { turns, sessionCount, undoSessions, turnRecordsBySession, undoneByModel, lostTurnEvents } = collectTurns(
    store,
    since,
    options.directory,
  )
  const stats = computeImproveMetrics(turns, lostTurnEvents, turnRecordsBySession, undoneByModel, {
    checkDiffKept: options.checkDiffKept ?? true,
    ...(options.gitRunner ? { gitRunner: options.gitRunner } : {}),
  })
  checkCancelled()
  const periodMs = options.since !== undefined ? Math.max(DAY, until - options.since) : inferPeriodMs(turns, until)
  const baseDir = options.baseDir ?? options.directory ?? inferMostCommonDirectory(turns)

  const failedCommands = collectFailedCommands(turns)
  const steeringSamples = collectSteeringSamples(turns, undoSessions)
  const workflows = summarizeSessionWorkflows(turns)

  const proposals: ImproveProposal[] = []
  proposals.push(...minePermissionProposals(turns, scope, periodMs))
  proposals.push(...mineFailedCommandProposals(failedCommands, scope))
  proposals.push(...mineRereadAndLoopProposals(stats, turns, scope, baseDir))
  proposals.push(...mineSteeringProposals(steeringSamples, scope))
  proposals.push(...mineWorkflowProposals(workflows, scope))
  proposals.push(...mineRoutingProposals(stats, turns, scope))

  let humanPrComments: PrReviewCommentRecord[] = []
  let prSourceNote: string | undefined
  if (options.includePr) {
    checkCancelled()
    options.onProgress?.({ phase: "prs", message: "Fetching merged PR review comments…" })
    const targetDir = baseDir ?? process.cwd()
    const fetcher = options.prFetcher ?? fetchPrReviewComments
    const fetched = await fetcher(targetDir, { limit: options.prLimit ?? 20 })
    checkCancelled()
    humanPrComments = fetched.comments.filter((comment) => !isBotComment(comment))
    prSourceNote = fetched.note
    if (humanPrComments.length === 0 && !prSourceNote) {
      prSourceNote = "No human review comments found on recent merged PRs."
    }
    proposals.push(...minePrReviewProposals(humanPrComments, scope))
  }

  const deduped = dedupeProposals(proposals)
  const filtered = filterAppliedProposals(deduped, baseDir, homeDir, options.includeApplied)
  let finalProposals = filtered.proposals
  let skippedApplied = filtered.skipped
  let mode: ImproveMode = "deterministic"
  let synthesizedBy: ImproveReport["synthesizedBy"]
  let synthesisNote: string | undefined

  const hasSignal =
    finalProposals.length > 0 || steeringSamples.length >= 2 || humanPrComments.length >= 2 || sessionCount >= 3

  if (!options.offline && options.synthesizer && hasSignal) {
    checkCancelled()
    options.onProgress?.({
      phase: "context",
      message: `Prepared context (${sessionCount} sessions, ${turns.length} turns, ${finalProposals.length} baseline findings)`,
    })
    const synthBaseDir = baseDir ?? process.cwd()
    const context = buildSynthesisContext({
      scope,
      baseDir: synthBaseDir,
      homeDir,
      stats,
      sessionCount,
      turnCount: turns.length,
      failedCommands,
      steeringSamples,
      workflows,
      prComments: humanPrComments,
      baselineProposals: finalProposals,
    })
    const prompt = buildPrompt("improve", context)
    try {
      const result = await options.synthesizer({
        prompt,
        context,
        baseDir: synthBaseDir,
        ...(options.writer ? { writer: options.writer } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      checkCancelled()
      options.onProgress?.({
        phase: "validating",
        message: `Validating proposals from ${result.harness}${result.model ? `/${result.model}` : ""}…`,
        harness: result.harness,
        ...(result.model ? { model: result.model } : {}),
      })
      const parsed = parseImproveSynthesisReply(result.reply)
      const validated = validateSynthesizedProposals(parsed, scope, synthBaseDir, homeDir)
      if (validated.length > 0) {
        const merged = mergeWithMeasuredPermissions(validated, finalProposals)
        const postFilter = filterAppliedProposals(dedupeProposals(merged), baseDir, homeDir, options.includeApplied)
        finalProposals = postFilter.proposals
        skippedApplied = Math.max(skippedApplied, postFilter.skipped)
        mode = "hybrid"
        synthesizedBy = {
          harness: result.harness,
          ...(result.model ? { model: result.model } : {}),
        }
      } else {
        synthesisNote = "Writer returned no valid proposals; showing deterministic findings."
      }
    } catch (error) {
      if (error instanceof ImproveCancelledError || options.signal?.aborted) {
        throw error instanceof ImproveCancelledError ? error : new ImproveCancelledError()
      }
      const msg = error instanceof Error ? error.message : String(error)
      synthesisNote = `Writer synthesis unavailable (${clipOneLine(msg, 120)}); showing deterministic findings.`
    }
  }

  return {
    ...(options.since !== undefined ? { since: options.since } : {}),
    until,
    ...(options.directory ? { directory: options.directory } : {}),
    mode,
    sessionsAnalyzed: sessionCount,
    turnsAnalyzed: turns.length,
    steeringTurnsAnalyzed: steeringSamples.length,
    prCommentsAnalyzed: humanPrComments.length,
    proposals: finalProposals,
    ...(synthesizedBy ? { synthesizedBy } : {}),
    ...(synthesisNote ? { synthesisNote } : {}),
    ...(prSourceNote ? { prSourceNote } : {}),
    ...(skippedApplied > 0 ? { skippedApplied } : {}),
  }
}

// ── Transcript extraction ────────────────────────────────────────────────────────────────────

function collectTurns(
  store: ImproveSource,
  since: number,
  directory?: string,
): {
  turns: MinedTurn[]
  sessionCount: number
  undoSessions: Map<string, number>
  turnRecordsBySession: Map<string, Map<string, TurnRecord>>
  undoneByModel?: Array<{ harness: string; model: string; undone: number }>
  lostTurnEvents: TurnEvent[]
} {
  const allSessions = store.sessions()
  const byId = new Map(allSessions.map((record) => [record.id, record]))
  const inScope = (record: SessionRecord) =>
    !directory || record.directory === directory || record.project === directory
  const scoped = (sessionId: string) => {
    const record = byId.get(sessionId)
    return record ? inScope(record) : !directory
  }
  const allEvents = store.events(since)
  const turnEvents = allEvents.filter((event): event is TurnEvent => event.kind === "turn")
  const eventsBySession = Map.groupBy(turnEvents, (event) => event.session)

  const undoSessions = new Map<string, number>()
  const undoneByModelMap = new Map<string, { harness: string; model: string; undone: number }>()
  for (const event of allEvents) {
    if (event.kind !== "undo" || !scoped(event.session)) continue
    undoSessions.set(event.session, (undoSessions.get(event.session) ?? 0) + event.turns)
    if (event.turns <= 0) continue
    const model = byId.get(event.session)?.model ?? ""
    const key = `${event.harness}\0${model}`
    const row = undoneByModelMap.get(key) ?? { harness: event.harness, model, undone: 0 }
    row.undone += event.turns
    undoneByModelMap.set(key, row)
  }

  const turns: MinedTurn[] = []
  const seenSessions = new Set<string>()
  const turnRecordsBySession = new Map<string, Map<string, TurnRecord>>()
  const matchedEvents = new Set<TurnEvent>()

  for (const record of allSessions) {
    if (record.utility || !inScope(record) || record.updated < since) continue
    const messages = store.messages(record.id)
    if (messages.length === 0) continue
    const turnRecords = new Map(store.turns(record.id).map((item) => [item.messageID, item]))
    turnRecordsBySession.set(record.id, turnRecords)
    const ownEvents = eventsBySession.get(record.id) ?? []
    const eventsByMessage = Map.groupBy(ownEvents, (event) => event.message)
    const sessionTurns = extractSessionTurns(record, messages, turnRecords, eventsByMessage, matchedEvents)
    const filtered = sessionTurns.filter((turn) => turn.started >= since)
    if (filtered.length > 0) {
      seenSessions.add(record.id)
      turns.push(...filtered)
    }
  }

  const lostTurnEvents = turnEvents.filter(
    (event) => !matchedEvents.has(event) && event.started >= since && scoped(event.session),
  )

  return {
    turns,
    sessionCount: seenSessions.size,
    undoSessions,
    turnRecordsBySession,
    ...(undoneByModelMap.size ? { undoneByModel: [...undoneByModelMap.values()] } : {}),
    lostTurnEvents,
  }
}

function effectiveEventCost(event: TurnEvent): number {
  return event.requests === 0 && event.tokens.input === 0 && event.tokens.output === 0 ? 0 : event.cost
}

function extractSessionTurns(
  record: SessionRecord,
  messages: ReadonlyArray<SessionMessageInfo>,
  turnRecords: ReadonlyMap<string, TurnRecord>,
  eventsByMessage: Map<string | undefined, Array<TurnEvent>>,
  matchedEvents: Set<TurnEvent>,
): MinedTurn[] {
  const out: MinedTurn[] = []
  let open: { promptId?: string; promptText?: string; started: number; steps: Assistant[] } | undefined

  const close = () => {
    const steps = open?.steps ?? []
    if (open && steps.length > 0) {
      const first = steps[0]!
      const tools = steps.flatMap((step) => step.content.filter((part): part is Tool => part.type === "tool"))
      const ended = Math.max(
        open.started,
        ...steps.map((step) => step.time.completed ?? step.time.created),
        ...tools.map((tool) => tool.time.completed ?? tool.time.created),
      )
      const matchedEvent = open.promptId
        ? eventsByMessage.get(open.promptId)?.find((event) => !matchedEvents.has(event))
        : undefined
      if (matchedEvent) matchedEvents.add(matchedEvent)
      const stepCost = steps.reduce((sum, step) => sum + (step.cost ?? 0), 0)
      const recordedFiles = open.promptId ? turnRecords.get(open.promptId)?.files?.length ?? 0 : 0
      const editToolCalls = tools.filter((tool) => EDIT_TOOLS.has(tool.name.toLowerCase())).length
      out.push({
        session: record,
        ...(open.promptId ? { promptId: open.promptId } : {}),
        ...(open.promptText ? { promptText: open.promptText } : {}),
        started: open.started,
        ended,
        harness: first.model.providerID,
        model: first.model.id,
        tools,
        cost: matchedEvent ? effectiveEventCost(matchedEvent) : stepCost,
        editedFiles: Math.max(recordedFiles, editToolCalls),
        ...(matchedEvent ? { outcome: matchedEvent.outcome } : {}),
      })
    }
    open = undefined
  }

  for (const message of messages) {
    if (message.type === "user") {
      close()
      const text = "text" in message && typeof message.text === "string" ? message.text : undefined
      open = { promptId: message.id, ...(text ? { promptText: text } : {}), started: message.time.created, steps: [] }
    } else if (message.type === "assistant") {
      open ??= { started: message.time.created, steps: [] }
      open.steps.push(message)
    } else if (message.type === "compaction") {
      close()
    }
  }
  close()

  // Spread legacy session-level cost when per-turn cost wasn't recorded.
  const recordedCost = out.reduce((sum, turn) => sum + turn.cost, 0)
  if (out.length > 0 && recordedCost === 0 && record.cost > 0) {
    const perTurn = record.cost / out.length
    return out.map((turn) => ({ ...turn, cost: perTurn }))
  }
  return out
}

const EDIT_TOOLS = new Set(["edit", "write", "patch", "multiedit", "apply_patch", "notebookedit"])

function inferPeriodMs(turns: ReadonlyArray<MinedTurn>, until: number): number {
  if (turns.length === 0) return MONTH_MS
  let earliest = until
  for (const turn of turns) if (turn.started < earliest) earliest = turn.started
  return Math.max(DAY, until - earliest)
}

function inferMostCommonDirectory(turns: ReadonlyArray<MinedTurn>): string | undefined {
  const counts = new Map<string, number>()
  for (const turn of turns) {
    const dir = turn.session.project ?? turn.session.directory
    counts.set(dir, (counts.get(dir) ?? 0) + 1)
  }
  let best: string | undefined
  let bestCount = 0
  for (const [dir, count] of counts) {
    if (count > bestCount) {
      best = dir
      bestCount = count
    }
  }
  return best
}

// ── Analyzer 1: Repeatedly approved permissions ──────────────────────────────────────────────

const DANGEROUS_SHELL_PREFIXES = [
  /^rm\b/i,
  /^sudo\b/i,
  /^dd\b/i,
  /^mkfs\b/i,
  /^chmod\b/i,
  /^chown\b/i,
  /^git\s+push\b.*(?:--force|-f\b)/i,
  /^git\s+reset\b.*--hard/i,
  /^git\s+clean\b.*-[a-z]*f/i,
  /\|\s*(?:sh|bash|zsh)\b/i,
]

function isDangerousCommand(command: string): boolean {
  return DANGEROUS_SHELL_PREFIXES.some((pattern) => pattern.test(command.trim()))
}

function permissionPatternFor(tool: Tool): { action: string; resource: string; display: string } | undefined {
  const input = toolInput(tool)
  if (tool.name === "bash" && typeof input.command === "string") {
    const normalized = normalizeCommand(input.command)
    if (!normalized || isDangerousCommand(normalized)) return undefined
    const prefix = sanitizeCommandPrefix(normalized)
    if (prefix === "other" || prefix === "script") return undefined
    const resource = `${prefix}*`
    return { action: "shell", resource, display: prefix }
  }
  const action = tool.name.trim()
  if (!action) return undefined
  return { action, resource: "*", display: action }
}

function minePermissionProposals(turns: ReadonlyArray<MinedTurn>, scope: ImproveScope, periodMs: number): ImproveProposal[] {
  const stats = new Map<
    string,
    {
      action: string
      resource: string
      display: string
      approved: number
      asked: number
      denied: number
      waitMs: number
      timed: number
      sessions: Set<string>
    }
  >()

  for (const turn of turns) {
    for (const tool of turn.tools) {
      const perm = permissionOf(tool)
      if (!perm) continue
      const target = permissionPatternFor(tool)
      if (!target) continue
      const key = `${target.action}\0${target.resource}`
      const row = stats.get(key) ?? {
        ...target,
        approved: 0,
        asked: 0,
        denied: 0,
        waitMs: 0,
        timed: 0,
        sessions: new Set<string>(),
      }
      if (perm.effect === "deny") row.denied++
      if (!perm.rule) {
        row.asked++
        row.sessions.add(turn.session.id)
        if (perm.effect === "allow") row.approved++
        if (typeof perm.waited === "number" && perm.waited >= 0) {
          row.waitMs += perm.waited
          row.timed++
        }
      }
      stats.set(key, row)
    }
  }

  const proposals: ImproveProposal[] = []
  const sorted = [...stats.values()].toSorted((a, b) => b.approved - a.approved || a.display.localeCompare(b.display))

  for (const row of sorted) {
    if (row.approved < 3 || row.denied > 0) continue
    const ratio = row.asked > 0 ? row.approved / row.asked : 0
    if (ratio < 0.85) continue

    const slug = slugify(row.action === "shell" ? row.display : row.action)
    const id = `perm-allow-${slug}`
    const avgWaitMs = row.timed > 0 ? row.waitMs / row.timed : 5_000
    const monthlyPrompts = Math.max(row.approved, Math.round((row.approved * MONTH_MS) / periodMs))
    const monthlySavedMs = Math.round(monthlyPrompts * avgWaitMs)

    const ruleJson =
      row.resource === "*"
        ? JSON.stringify({ [row.action]: "allow" }, null, 2)
        : JSON.stringify({ [row.action]: { [row.resource]: "allow" } }, null, 2)

    const evidence = [
      `Approved ${row.approved} of ${row.asked} prompts (${Math.round(ratio * 100)}%) across ${plural(row.sessions.size, "session")}`,
      "0 denials recorded for this pattern",
      ...(row.timed > 0
        ? [`Measured prompt wait: ${duration(row.waitMs)} across ${plural(row.timed, "timed prompt")}`]
        : []),
    ]

    proposals.push({
      id,
      kind: "permission",
      scope,
      confidence: "measured",
      title: `Allow \`${row.display}\` without prompting`,
      summary: `Add a permission allow rule for ${row.action} "${row.resource}" so repeated safe runs don't block turns.`,
      evidence,
      targetPath: targetPathFor(scope, "permission", slug),
      content: `${ruleJson}\n`,
      impactEstimate: `Saves ~${duration(monthlySavedMs)}/month of permission waits`,
      source: "heuristic",
      sessionIds: [...row.sessions].slice(0, 5),
    })
    if (proposals.length >= 3) break
  }

  return proposals
}

// ── Analyzer 2: Recurring command failures ───────────────────────────────────────────────────

const READONLY_INSPECTION_CMD_RE =
  /^(?:git\s+(?:status|diff|log|show|branch|rev-parse|remote|tag|stash\s+list)\b|ls\b|ll\b|pwd\b|cat\b|head\b|tail\b|wc\b|rg\b|grep\b|find\b|fd\b|which\b|type\b|command\s+-v\b|echo\b|printf\b|env\b|printenv\b|stat\b|file\b|tree\b)/i

function isRelatedRecoveryCommand(failedCmd: string, candidateCmd: string): boolean {
  if (READONLY_INSPECTION_CMD_RE.test(candidateCmd.trim())) return false
  const tokens = (cmd: string) =>
    cmd
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/^["'`]|["'`]$/g, ""))
      .filter((t) => t.length >= 2 && !t.startsWith("-") && !["run", "exec", "npx", "bunx", "uv", "yarn", "pnpm", "npm", "bun"].includes(t))
  const failedTokens = new Set(tokens(failedCmd))
  const candidateTokens = tokens(candidateCmd)
  if (candidateTokens.some((t) => failedTokens.has(t))) return true
  // Also match test/check runner switches (e.g., vitest -> bun test, jest -> bun test)
  const failedBase = failedCmd.trim().split(/\s+/)[0]?.toLowerCase() ?? ""
  const candidateBase = candidateCmd.trim().split(/\s+/)[0]?.toLowerCase() ?? ""
  return failedBase.length > 0 && failedBase === candidateBase
}

const SEARCH_NO_MATCH_COMMANDS = new Set(["rg", "grep", "egrep", "fgrep"])

function extractExitCode(message: string, metadata?: Record<string, unknown>): number | undefined {
  if (metadata) {
    const raw = metadata.exitCode ?? metadata.exit_code
    if (typeof raw === "number" && Number.isInteger(raw)) return raw
  }
  const match = /\b(?:exit(?:ed)?(?:\s+with)?(?:\s+non-zero)?(?:\s+(?:status|exit))?(?:\s+code)?|exit\s+status|exit_code)\s*[:=]?\s*(\d+)\b/i.exec(
    message,
  )
  return match?.[1] ? Number(match[1]) : undefined
}

function isBenignSearchNoMatch(command: string, prefix: string, errorMessage: string, metadata?: Record<string, unknown>): boolean {
  let targetPrefix = prefix
  if (!SEARCH_NO_MATCH_COMMANDS.has(targetPrefix)) {
    const stages = command.split(/&&|\|\||[;|]/).map((part) => part.trim()).filter(Boolean)
    const lastStage = stages.at(-1)
    if (!lastStage) return false
    targetPrefix = sanitizeCommandPrefix(lastStage)
  }
  if (!SEARCH_NO_MATCH_COMMANDS.has(targetPrefix)) return false
  return extractExitCode(errorMessage, metadata) === 1
}

function collectFailedCommands(turns: ReadonlyArray<MinedTurn>): FailedCommandSummary[] {
  const failures = new Map<string, FailedCommandSummary & { count: number; sampleError?: string }>()

  for (const turn of turns) {
    for (let i = 0; i < turn.tools.length; i++) {
      const tool = turn.tools[i]!
      if (tool.name !== "bash" || tool.state.status !== "error" || tool.state.error.type === "permission") continue
      const input = toolInput(tool)
      if (typeof input.command !== "string") continue
      const normalized = normalizeCommand(input.command)
      const prefix = sanitizeCommandPrefix(normalized)
      const metadata = "metadata" in tool.state && tool.state.metadata && typeof tool.state.metadata === "object"
        ? (tool.state.metadata as Record<string, unknown>)
        : undefined
      if (isBenignSearchNoMatch(normalized, prefix, tool.state.error.message ?? "", metadata)) continue
      const key = prefix !== "other" && prefix !== "script" ? prefix : normalized
      if (!key) continue

      let row = failures.get(key)
      if (!row) {
        row = { command: key, count: 0, sessions: new Set<string>(), recoveries: new Map<string, number>() }
        failures.set(key, row)
      }
      row.count++
      row.sessions.add(turn.session.id)
      if (!row.sampleError && tool.state.error.message) {
        row.sampleError = clipOneLine(tool.state.error.message, 160)
      }

      // Look ahead within the same turn for a subsequent succeeding related bash command as an observed recovery.
      for (let j = i + 1; j < Math.min(turn.tools.length, i + 5); j++) {
        const next = turn.tools[j]!
        if (next.name !== "bash" || next.state.status !== "completed") continue
        const nextInput = toolInput(next)
        if (typeof nextInput.command !== "string") continue
        const nextCmd = normalizeCommand(nextInput.command)
        const nextPrefix = sanitizeCommandPrefix(nextCmd)
        const recoveryKey = nextPrefix !== "other" && nextPrefix !== "script" ? nextPrefix : nextCmd
        if (recoveryKey && recoveryKey !== key && isRelatedRecoveryCommand(normalized, nextCmd)) {
          row.recoveries.set(nextCmd, (row.recoveries.get(nextCmd) ?? 0) + 1)
          break
        }
      }
      failures.set(key, row)
    }
  }

  return [...failures.values()].toSorted(
    (a, b) => b.count - a.count || b.sessions.size - a.sessions.size || a.command.localeCompare(b.command),
  )
}

function mineFailedCommandProposals(failures: ReadonlyArray<FailedCommandSummary>, scope: ImproveScope): ImproveProposal[] {
  const proposals: ImproveProposal[] = []
  const recurring = failures.filter((row) => row.count >= 3 && row.sessions.size >= 2)

  for (const row of recurring.slice(0, 3)) {
    const slug = slugify(row.command)
    const id = `agents-md-failed-cmd-${slug}`
    const topRecovery = [...row.recoveries.entries()].toSorted((a, b) => b[1] - a[1])[0]
    const evidence = [
      `\`${row.command}\` failed ${plural(row.count, "time")} across ${plural(row.sessions.size, "session")}`,
      ...(topRecovery
        ? [`Observed recovery: \`${topRecovery[0]}\` succeeded after failure (${plural(topRecovery[1], "time")})`]
        : []),
      ...(row.sampleError ? [`Sample error: ${row.sampleError}`] : []),
    ]

    const guidanceLines = [
      `<!-- mi-improve:${id} -->`,
      `## Running \`${row.command}\``,
      "",
      ...(topRecovery
        ? [
            `- Prefer \`${topRecovery[0]}\` instead of bare \`${row.command}\` (observed succeeding after repeated \`${row.command}\` failures).`,
          ]
        : [
            `- \`${row.command}\` repeatedly failed across sessions${row.sampleError ? ` (e.g. \`${row.sampleError}\`)` : ""}; verify the required environment, working directory, and runner before invoking it.`,
          ]),
      "- Check project scripts and setup prerequisites before retrying a failed command verbatim.",
    ]

    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: `Document how to run \`${row.command}\` reliably`,
      summary: topRecovery
        ? `Add an AGENTS.md note pointing agents to \`${topRecovery[0]}\` after ${row.count} failed \`${row.command}\` runs.`
        : `Add an AGENTS.md troubleshooting note for \`${row.command}\` after ${row.count} failures across ${row.sessions.size} sessions.`,
      evidence,
      targetPath: targetPathFor(scope, "agents_md", slug),
      content: `${guidanceLines.join("\n")}\n`,
      impactEstimate: `Prevents ~${row.count} failed command retries per period`,
      source: "heuristic",
      sessionIds: [...row.sessions].slice(0, 5),
    })
  }

  return proposals
}

// ── Analyzer 3: Repeatedly re-read files & looping turns ─────────────────────────────────────

function summarizeHotFileFromDisk(relPath: string, baseDir?: string): string | undefined {
  if (!baseDir) return undefined
  const full = path.resolve(baseDir, relPath)
  const resolvedBase = path.resolve(baseDir)
  if (!full.startsWith(resolvedBase + path.sep) || !existsSync(full)) return undefined
  try {
    const raw = readFileSync(full, "utf8")
    const lines = raw.split(/\r?\n/).slice(0, 35)
    // Prefer top-of-file comment summary or exported symbol names.
    const comments: string[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.startsWith("#!")) continue
      if (trimmed.startsWith("//")) {
        const text = trimmed.replace(/^\/\/+\s*/, "")
        if (text) comments.push(text)
      } else if (comments.length > 0 || trimmed !== "") {
        break
      }
    }
    if (comments.length > 0) return clipOneLine(comments.join(" "), 140)
    const exports: string[] = []
    for (const line of lines) {
      const match = /^export\s+(?:async\s+)?(?:function|const|class|type|interface)\s+([A-Za-z0-9_]+)/.exec(line.trim())
      if (match?.[1] && !exports.includes(match[1])) exports.push(match[1])
      if (exports.length >= 4) break
    }
    if (exports.length > 0) return `exports ${exports.map((s) => `\`${s}\``).join(", ")}`
  } catch {
    return undefined
  }
  return undefined
}

function mineRereadAndLoopProposals(
  stats: ImproveMetrics,
  turns: ReadonlyArray<MinedTurn>,
  scope: ImproveScope,
  baseDir?: string,
): ImproveProposal[] {
  const proposals: ImproveProposal[] = []

  // 3a: Repeatedly re-read files -> codebase map in AGENTS.md
  const hotFiles = stats.friction.rereadFiles.filter((item) => item.count >= 4 && item.sessions >= 2)
  const strongSingle = hotFiles.some((item) => item.count >= 5 && item.sessions >= 3)
  if (strongSingle || hotFiles.length >= 2) {
    const hotSet = new Set(hotFiles.map((f) => f.key))
    const rereadSessions = new Set<string>()
    for (const turn of turns) {
      for (const tool of turn.tools) {
        if (tool.name.toLowerCase() !== "read") continue
        const p = toolInput(tool).path
        if (typeof p !== "string") continue
        const rel = baseDir && p.startsWith(baseDir + path.sep) ? path.relative(baseDir, p) : p
        if (hotSet.has(rel) || hotSet.has(p)) rereadSessions.add(turn.session.id)
      }
    }
    const id = "agents-md-codebase-map"
    const lines = [
      `<!-- mi-improve:${id} -->`,
      "## Key files & codebase map",
      "",
      "Agents repeatedly re-read these entrypoints across sessions. Consult this summary before re-scanning them:",
      "",
      ...hotFiles.map((file) => {
        const hint = summarizeHotFileFromDisk(file.key, baseDir)
        return hint
          ? `- \`${file.key}\` — ${hint} (${file.count} reads across ${plural(file.sessions, "session")}).`
          : `- \`${file.key}\` — frequently referenced entrypoint (${file.count} reads across ${plural(file.sessions, "session")}).`
      }),
    ]
    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: "Add a codebase map for frequently re-read files",
      summary: `Summarize ${plural(hotFiles.length, "hot file")} in AGENTS.md so agents stop re-discovering the same entrypoints every session.`,
      evidence: hotFiles.map((file) => `\`${file.key}\` read ${file.count} times across ${plural(file.sessions, "session")}`),
      targetPath: targetPathFor(scope, "agents_md", "codebase-map"),
      content: `${lines.join("\n")}\n`,
      impactEstimate: `Cuts redundant file reads (${hotFiles.reduce((sum, f) => sum + f.count, 0)} reads observed)`,
      source: "heuristic",
      ...(rereadSessions.size > 0 ? { sessionIds: [...rereadSessions].slice(0, 5) } : {}),
    })
  }

  // 3b: Repeated tool loops -> loop-breaking guardrail in AGENTS.md
  if (stats.time.looping >= 2) {
    const loopedTools = new Map<string, number>()
    const loopSessions = new Set<string>()
    for (const turn of turns) {
      let runLen = 0
      let prevSig = ""
      let prevLabel = ""
      let recorded = false
      for (const tool of turn.tools) {
        const input = toolInput(tool)
        const sig = `${tool.name}\0${JSON.stringify(input)}`
        const label = tool.name === "bash" && typeof input.command === "string" ? `bash (${sanitizeCommandPrefix(input.command)})` : tool.name
        if (sig === prevSig) {
          runLen++
          if (runLen >= 3 && !recorded) {
            loopedTools.set(prevLabel, (loopedTools.get(prevLabel) ?? 0) + 1)
            loopSessions.add(turn.session.id)
            recorded = true
          }
        } else {
          runLen = 1
          prevSig = sig
          prevLabel = label
          recorded = false
        }
      }
    }
    const topLooped = [...loopedTools.entries()].toSorted((a, b) => b[1] - a[1]).slice(0, 3)
    const id = "agents-md-avoid-tool-loops"
    const lines = [
      `<!-- mi-improve:${id} -->`,
      "## Avoid repeating identical failing tool calls",
      "",
      "- Never invoke the exact same tool call or command 3+ times in a row without changing inputs or fixing the underlying cause.",
      "- After 2 identical failures, inspect the error output, check configuration/assumptions, or report the blocker concisely.",
      ...(topLooped.length > 0 ? [`- Historically prone to loops in this repo: ${topLooped.map(([name]) => `\`${name}\``).join(", ")}.`] : []),
    ]
    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: "Add loop-breaking guidance for repeated tool calls",
      summary: `${plural(stats.time.looping, "turn")} repeated identical tool calls 3+ times in a row; add an AGENTS.md guardrail.`,
      evidence: [
        `${plural(stats.time.looping, "turn")} executed the same tool call 3+ times consecutively`,
        ...topLooped.map(([name, count]) => `Looped tool: ${name} (${plural(count, "turn")})`),
      ],
      targetPath: targetPathFor(scope, "agents_md", "avoid-tool-loops"),
      content: `${lines.join("\n")}\n`,
      impactEstimate: `Eliminates wasted turns from tool-retry loops (${stats.time.looping} observed)`,
      source: "heuristic",
      ...(loopSessions.size > 0 ? { sessionIds: [...loopSessions].slice(0, 5) } : {}),
    })
  }

  return proposals
}

// ── Analyzer 4: User steering, corrections, undos & interruptions ────────────────────────────

const STEERING_CORRECTION_RE =
  /(?:^\s*(?:no[,!.\s]|nope\b|wait[,!.\s]|stop\b|actually[,!.\s]|wrong\b)|\b(?:don'?t|do not|never|always)\s+(?:use|edit|touch|run|add|change|modify|write|delete|remove|commit|push|create)\b|\b(?:use\s+\S+\s+instead|instead\s+of|not\s+like\s+that|you\s+broke|still\s+(?:fail|broken|error)|why\s+did\s+you|forgot\s+to|should\s+have)\b)/i

function collectSteeringSamples(turns: ReadonlyArray<MinedTurn>, undoSessions: ReadonlyMap<string, number>): SteeringSample[] {
  const samples: SteeringSample[] = []
  const bySession = Map.groupBy(turns, (turn) => turn.session.id)

  for (const [sessionId, sessionTurns] of bySession) {
    const ordered = [...sessionTurns].toSorted((a, b) => a.started - b.started)
    for (let i = 0; i < ordered.length; i++) {
      const turn = ordered[i]!
      const prompt = turn.promptText?.trim() ?? ""
      if (turn.outcome === "interrupted" && prompt) {
        samples.push({
          sessionId,
          kind: "interrupted",
          prompt: clipOneLine(prompt, 180),
          previousContext: summarizeTurnActions(turn),
          time: turn.started,
        })
      }
      if (i === 0 || !prompt) continue
      const prev = ordered[i - 1]!
      if (STEERING_CORRECTION_RE.test(prompt)) {
        samples.push({
          sessionId,
          kind: "correction",
          prompt: clipOneLine(prompt, 180),
          previousContext: summarizeTurnActions(prev),
          time: turn.started,
        })
      }
    }
    const undone = undoSessions.get(sessionId) ?? 0
    if (undone > 0 && ordered.length > 0) {
      const lastWithPrompt = [...ordered].reverse().find((t) => t.promptText?.trim())
      if (lastWithPrompt?.promptText) {
        samples.push({
          sessionId,
          kind: "undo",
          prompt: clipOneLine(lastWithPrompt.promptText, 180),
          previousContext: `${plural(undone, "turn")} undone in session`,
          time: lastWithPrompt.started,
        })
      }
    }
  }

  return samples.toSorted((a, b) => b.time - a.time)
}

function summarizeTurnActions(turn: MinedTurn): string | undefined {
  const parts: string[] = []
  if (turn.editedFiles > 0) parts.push(`edited ${plural(turn.editedFiles, "file")}`)
  const failed = turn.tools.find((t) => t.state.status === "error")
  if (failed) parts.push(`failed ${failed.name}`)
  else if (turn.tools.length > 0) {
    const names = [...new Set(turn.tools.map((t) => t.name.toLowerCase()))].slice(0, 3)
    parts.push(`tools: ${names.join(", ")}`)
  }
  return parts.length > 0 ? parts.join("; ") : undefined
}

function mineSteeringProposals(samples: ReadonlyArray<SteeringSample>, scope: ImproveScope): ImproveProposal[] {
  const corrections = samples.filter((s) => s.kind === "correction")
  const sessions = new Set(corrections.map((s) => s.sessionId))
  if (corrections.length < 3 || sessions.size < 2) return []

  const id = "agents-md-steering-patterns"
  const excerpts = corrections.slice(0, 4).map((sample) => `"${clipOneLine(sample.prompt, 100)}" (${sample.sessionId})`)
  const uniqueBullets: string[] = []
  const seenBullets = new Set<string>()
  for (const sample of corrections) {
    const bullet = clipOneLine(sample.prompt, 140)
    const key = bullet.toLowerCase()
    if (seenBullets.has(key)) continue
    seenBullets.add(key)
    uniqueBullets.push(`- ${bullet}`)
    if (uniqueBullets.length >= 5) break
  }
  const lines = [
    `<!-- mi-improve:${id} -->`,
    "## Recurring user steering & constraints",
    "",
    "Users repeatedly stepped in to steer or correct agent turns across recent sessions. Keep these observed corrections in mind:",
    "",
    ...uniqueBullets,
  ]

  return [
    {
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: "Capture recurring user steering corrections in AGENTS.md",
      summary: `Users stepped in to correct agents ${plural(corrections.length, "time")} across ${plural(sessions.size, "session")}; codify these constraints so agents get them right on the first try.`,
      evidence: [
        `${plural(corrections.length, "correction follow-up")} across ${plural(sessions.size, "session")}`,
        ...excerpts,
      ],
      targetPath: targetPathFor(scope, "agents_md", "steering-patterns"),
      content: `${lines.join("\n")}\n`,
      impactEstimate: `Reduces repeated steering turns (${corrections.length} observed)`,
      source: "heuristic",
      sessionIds: [...sessions].slice(0, 5),
    },
  ]
}

// ── Analyzer 5: Repeated workflow / prompt patterns (skills & agents) ────────────────────────

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "for", "to", "of", "in", "on", "at", "by", "with", "from", "into",
  "this", "that", "these", "those", "it", "its", "is", "are", "be", "was", "were", "can", "could",
  "please", "help", "me", "my", "our", "we", "you", "your", "now", "just", "also", "all", "some",
  "any", "new", "make", "get", "set", "use", "using", "do", "does", "did", "have", "has", "had",
  "not", "no", "but", "if", "then", "when", "where", "how", "what", "why", "about", "after", "before",
  "file", "files", "code", "here", "there", "repo", "project", "change", "changes", "update",
])

const REVIEW_AUDIT_PATTERN = /\b(review|audit|inspect|critique|check\s+(?:this\s+)?(?:diff|pr|pull\s+request|branch)|security\s+check|code\s+review)\b/i

interface SessionWorkflowSummary {
  readonly sessionId: string
  readonly prompt: string
  readonly tokens: ReadonlyArray<string>
  readonly toolSeq: ReadonlyArray<string>
  readonly isReadOnly: boolean
  readonly commands: ReadonlyArray<string>
}

function tokenizeIntent(prompt: string): string[] {
  const cleaned = prompt
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[a-z0-9_.-]+\/[a-z0-9_./-]+/g, " ")
    .replace(/`[^`]+`/g, " ")
    .replace(/[^a-z\s-]/g, " ")
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of cleaned.split(/\s+/)) {
    const word = raw.replace(/^-+|-+$/g, "")
    if (word.length < 3 || STOPWORDS.has(word)) continue
    const stem = simpleStem(word)
    if (stem.length < 3 || STOPWORDS.has(stem) || seen.has(stem)) continue
    seen.add(stem)
    result.push(stem)
    if (result.length >= 6) break
  }
  return result
}

function simpleStem(word: string): string {
  if (word.length > 6 && word.endsWith("ing")) return word.slice(0, -3)
  if (word.length > 5 && word.endsWith("ies")) return `${word.slice(0, -3)}y`
  if (word.length > 5 && word.endsWith("ed")) return word.slice(0, -2)
  if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1)
  return word
}

function summarizeSessionWorkflows(turns: ReadonlyArray<MinedTurn>): SessionWorkflowSummary[] {
  const bySession = Map.groupBy(
    turns.filter((turn) => !turn.session.parent),
    (turn) => turn.session.id,
  )
  const summaries: SessionWorkflowSummary[] = []
  for (const [sessionId, list] of bySession) {
    const firstPrompt = list.find((turn) => turn.promptText?.trim())?.promptText?.trim() ?? ""
    if (!firstPrompt) continue
    const allTools = list.flatMap((turn) => turn.tools)
    const edited = list.some((turn) => turn.editedFiles > 0)
    const toolSeq: string[] = []
    const commands: string[] = []
    for (const tool of allTools) {
      const name = tool.name.toLowerCase()
      if (toolSeq.at(-1) !== name) toolSeq.push(name)
      if (name === "bash") {
        const input = toolInput(tool)
        if (typeof input.command === "string") {
          const prefix = sanitizeCommandPrefix(input.command)
          if (prefix !== "other" && prefix !== "script" && !commands.includes(prefix)) commands.push(prefix)
        }
      }
    }
    summaries.push({
      sessionId,
      prompt: firstPrompt,
      tokens: tokenizeIntent(firstPrompt),
      toolSeq: toolSeq.slice(0, 8),
      isReadOnly: !edited,
      commands: commands.slice(0, 5),
    })
  }
  return summaries
}

function mineWorkflowProposals(summaries: ReadonlyArray<SessionWorkflowSummary>, scope: ImproveScope): ImproveProposal[] {
  if (summaries.length < 3) return []
  const proposals: ImproveProposal[] = []
  const claimedSessions = new Set<string>()

  // 5a: Recurring read-only review/audit sessions -> customize Mi's built-in `reviewer` preset
  const reviewSessions = summaries.filter((s) => s.isReadOnly && REVIEW_AUDIT_PATTERN.test(s.prompt))
  if (reviewSessions.length >= 3) {
    for (const item of reviewSessions) claimedSessions.add(item.sessionId)
    const agentName = "reviewer"
    const id = "agent-repeat-reviewer"
    const content = [
      "---",
      `name: ${agentName}`,
      "description: Project-tuned read-only code review and audit specialist derived from repeated review sessions",
      "mode: plan",
      "permissions:",
      "  edit: deny",
      "  shell:",
      '    "*": deny',
      '    "git diff*": allow',
      '    "git status*": allow',
      '    "git log*": allow',
      '    "git show*": allow',
      "  read: allow",
      "  glob: allow",
      "  grep: allow",
      "---",
      "",
      "You are a focused, read-only code reviewer and auditor.",
      "Inspect diffs, surrounding code, and git history without modifying any files.",
      "Prioritize concrete bugs, regressions, edge cases, security flaws, and missing tests with exact file paths and line numbers.",
      "Keep output concise and ordered by severity.",
      "",
    ].join("\n")

    proposals.push({
      id,
      kind: "agent",
      scope,
      confidence: "measured",
      title: "Customize the `reviewer` read-only subagent preset",
      summary: `${reviewSessions.length} sessions performed read-only code review or audit tasks; customize Mi's \`@reviewer\` preset so reviews run isolated without cluttering main context.`,
      evidence: [
        `${reviewSessions.length} top-level sessions matched read-only review/audit patterns (0 file edits)`,
        `Common tool flow: ${mostCommonToolFlow(reviewSessions) || "read -> grep -> bash"}`,
      ],
      targetPath: targetPathFor(scope, "agent", agentName),
      content,
      impactEstimate: `Standardizes ${reviewSessions.length}+ recurring review sessions`,
      source: "heuristic",
      sessionIds: reviewSessions.slice(0, 5).map((s) => s.sessionId),
    })
  }

  // 5b: Cluster remaining sessions by normalized prompt intent (2-token signature)
  const clusters = new Map<string, { label: string; sessions: SessionWorkflowSummary[] }>()
  for (const summary of summaries) {
    if (claimedSessions.has(summary.sessionId)) continue
    if (summary.tokens.length < 2) continue
    const keyTokens = summary.tokens.slice(0, 2).toSorted()
    const key = keyTokens.join("-")
    const bucket = clusters.get(key) ?? { label: keyTokens.join(" "), sessions: [] }
    bucket.sessions.push(summary)
    clusters.set(key, bucket)
  }

  const rankedClusters = [...clusters.entries()]
    .filter(([, bucket]) => bucket.sessions.length >= 3)
    .toSorted((a, b) => b[1].sessions.length - a[1].sessions.length || a[0].localeCompare(b[0]))

  for (const [key, bucket] of rankedClusters.slice(0, 2)) {
    const slug = slugify(key)
    const id = `skill-repeat-${slug}`
    const flow = mostCommonToolFlow(bucket.sessions)
    const commonCommands = topStrings(bucket.sessions.flatMap((s) => s.commands), 3)
    const skillName = slug
    const content = [
      "---",
      `name: ${skillName}`,
      `description: Reusable workflow for recurring "${bucket.label}" tasks (${bucket.sessions.length} similar sessions observed)`,
      "---",
      "",
      `# ${capitalize(bucket.label)} workflow`,
      "",
      "## When to use",
      `Use this skill when the user asks to perform a "${bucket.label}" task.`,
      "",
      "## Steps",
      ...(flow ? [`1. Follow the observed tool sequence: \`${flow}\`.`] : ["1. Inspect the relevant files before making edits."]),
      "2. Keep edits scoped and consistent with existing codebase conventions.",
      ...(commonCommands.length > 0
        ? [`3. Verify the result with: ${commonCommands.map((cmd) => `\`${cmd}\``).join(", ")}.`]
        : ["3. Run the relevant project checks and tests before finishing."]),
      "",
    ].join("\n")

    proposals.push({
      id,
      kind: "skill",
      scope,
      confidence: "measured",
      title: `Extract a reusable \`${skillName}\` skill`,
      summary: `${bucket.sessions.length} sessions repeated a similar "${bucket.label}" workflow; save it as a skill to reduce prompt repetition.`,
      evidence: [
        `${bucket.sessions.length} distinct sessions shared normalized intent "${bucket.label}"`,
        ...(flow ? [`Observed tool sequence: ${flow}`] : []),
        ...(commonCommands.length > 0 ? [`Recurring verification commands: ${commonCommands.join(", ")}`] : []),
      ],
      targetPath: targetPathFor(scope, "skill", skillName),
      content,
      impactEstimate: `Saves setup prompts across ${bucket.sessions.length}+ recurring sessions`,
      source: "heuristic",
      sessionIds: bucket.sessions.slice(0, 5).map((s) => s.sessionId),
    })
  }

  return proposals
}

function mostCommonToolFlow(sessions: ReadonlyArray<SessionWorkflowSummary>): string {
  const counts = new Map<string, number>()
  for (const session of sessions) {
    if (session.toolSeq.length === 0) continue
    const key = session.toolSeq.slice(0, 5).join(" -> ")
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return [...counts.entries()].toSorted((a, b) => b[1] - a[1])[0]?.[0] ?? ""
}

function topStrings(values: ReadonlyArray<string>, limit: number): string[] {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return [...counts.entries()]
    .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key]) => key)
}

// ── Analyzer 6: Model routing & cost optimization ────────────────────────────────────────────

const FRONTIER_MODEL_RE = /\b(opus|gpt-5|o1|o3|pro)\b/i

function cheapestObservedModel(stats: ImproveMetrics, excludeKey?: string): { harness: string; model?: string; costPerTurn: number } | undefined {
  const candidates = stats.usage
    .filter((row) => row.turns >= 2 && row.cost > 0 && `${row.harness}\0${row.model}` !== excludeKey)
    .map((row) => ({
      harness: row.harness,
      ...(row.model && row.model !== "default" ? { model: row.model } : {}),
      costPerTurn: row.cost / row.turns,
    }))
    .toSorted((a, b) => a.costPerTurn - b.costPerTurn)
  return candidates[0]
}

function mineRoutingProposals(stats: ImproveMetrics, turns: ReadonlyArray<MinedTurn>, scope: ImproveScope): ImproveProposal[] {
  const proposals: ImproveProposal[] = []

  // 6a: Cheaper model matching frontier diff-kept rate -> executable `@worker` preset with harness/model pinned
  const diffKept = stats.quality.diffKept
  if (diffKept && diffKept.byModel.length >= 2) {
    const costPerTurn = new Map<string, number>()
    for (const row of stats.usage) {
      if (row.turns > 0 && row.cost > 0) costPerTurn.set(`${row.harness}\0${row.model}`, row.cost / row.turns)
    }
    const candidates = diffKept.byModel
      .filter((row) => row.checked >= 3)
      .map((row) => ({ ...row, rate: row.kept / row.checked, costPerTurn: costPerTurn.get(`${row.harness}\0${row.model}`) }))
      .filter((row): row is typeof row & { costPerTurn: number } => row.costPerTurn !== undefined && row.costPerTurn > 0)
      .toSorted((a, b) => b.costPerTurn - a.costPerTurn)

    if (candidates.length >= 2) {
      const frontier = candidates[0]!
      const cheaper = [...candidates.slice(1)]
        .reverse()
        .find((item) => item.costPerTurn <= frontier.costPerTurn * 0.7 && item.rate >= frontier.rate - 0.05 && item.rate >= 0.6)
      if (cheaper) {
        const slug = slugify(cheaper.model || cheaper.harness)
        const id = `routing-cheaper-model-${slug}`
        const savingsPct = Math.round((1 - cheaper.costPerTurn / frontier.costPerTurn) * 100)
        const content = [
          "---",
          "name: worker",
          `description: Cost-optimized implementer pinned to ${cheaper.harness}/${cheaper.model || "default"} (~${savingsPct}% cheaper with matching diff-kept rate)`,
          "mode: build",
          `harness: ${cheaper.harness}`,
          ...(cheaper.model && cheaper.model !== "default" ? [`model: ${cheaper.model}`] : []),
          "worktree: true",
          "---",
          "",
          "You are an independent implementer working in an isolated Git worktree on your own branch.",
          "Complete only the bounded task you were given, run the relevant checks or tests, and keep changes focused and clean.",
          "Return a concise summary of what changed, what you verified, and any open follow-ups.",
          "",
        ].join("\n")
        proposals.push({
          id,
          kind: "routing",
          scope,
          confidence: "measured",
          title: `Pin \`@worker\` to \`${cheaper.model || cheaper.harness}\` (${savingsPct}% cheaper)`,
          summary: `${cheaper.harness}/${cheaper.model || "default"} matched ${frontier.harness}/${frontier.model || "default"}'s diff-kept rate at ~${savingsPct}% lower cost per turn; pin Mi's \`@worker\` preset to it.`,
          evidence: [
            `${cheaper.harness}/${cheaper.model || "default"}: ${cheaper.kept}/${cheaper.checked} (${Math.round(cheaper.rate * 100)}%) diff-kept at $${cheaper.costPerTurn.toFixed(2)}/turn`,
            `${frontier.harness}/${frontier.model || "default"}: ${frontier.kept}/${frontier.checked} (${Math.round(frontier.rate * 100)}%) diff-kept at $${frontier.costPerTurn.toFixed(2)}/turn`,
          ],
          targetPath: targetPathFor(scope, "agent", "worker"),
          content,
          impactEstimate: `~${savingsPct}% lower cost on delegated implementation turns`,
          source: "heuristic",
        })
      }
    }
  }

  // 6b: Heavy frontier-model spend on zero-edit / read-only turns -> customize Mi's built-in `scout` preset
  const byModelTurns = Map.groupBy(turns, (turn) => `${turn.harness}\0${turn.model}`)
  for (const [key, list] of byModelTurns) {
    if (list.length < 4) continue
    const [harness, model] = key.split("\0") as [string, string]
    const totalCost = list.reduce((sum, t) => sum + t.cost, 0)
    const avgCost = totalCost / list.length
    if (!FRONTIER_MODEL_RE.test(model) && avgCost < 0.25) continue

    const readOnlyTurns = list.filter((t) => t.editedFiles === 0)
    const readOnlyCost = readOnlyTurns.reduce((sum, t) => sum + t.cost, 0)
    const readOnlyShare = readOnlyTurns.length / list.length
    if (readOnlyTurns.length >= 4 && readOnlyShare >= 0.5 && (readOnlyCost >= 1 || (totalCost > 0 && readOnlyCost / totalCost >= 0.4))) {
      const cheaper = cheapestObservedModel(stats, key)
      const useCheaper = cheaper && cheaper.costPerTurn < avgCost * 0.8 ? cheaper : undefined
      const agentName = "scout"
      const id = "routing-readonly-scout"
      const content = [
        "---",
        `name: ${agentName}`,
        "description: Fast read-only codebase explorer to offload zero-edit lookup turns from frontier models",
        "mode: plan",
        ...(useCheaper ? [`harness: ${useCheaper.harness}`, ...(useCheaper.model ? [`model: ${useCheaper.model}`] : [])] : []),
        "permissions:",
        "  edit: deny",
        "  shell:",
        '    "*": deny',
        '    "rg *": allow',
        '    "git status*": allow',
        '    "git log*": allow',
        '    "git diff*": allow',
        "  read: allow",
        "  glob: allow",
        "  grep: allow",
        "---",
        "",
        "You are a fast, read-only codebase scout.",
        "Locate relevant files, symbols, and log lines quickly without editing files, and return a tight summary with exact paths and line numbers.",
        "",
      ].join("\n")
      proposals.push({
        id,
        kind: "routing",
        scope,
        confidence: "measured",
        title: `Offload read-only turns from \`${model || harness}\` to \`@scout\``,
        summary: `${readOnlyTurns.length} of ${list.length} turns on ${harness}/${model || "default"} made 0 file edits ($${readOnlyCost.toFixed(2)}); customize Mi's \`@scout\` preset${useCheaper ? ` pinned to ${useCheaper.harness}/${useCheaper.model ?? "default"}` : ""} for exploration.`,
        evidence: [
          `${readOnlyTurns.length}/${list.length} (${Math.round(readOnlyShare * 100)}%) turns on ${harness}/${model || "default"} had 0 file edits`,
          `Zero-edit spend on ${harness}/${model || "default"}: $${readOnlyCost.toFixed(2)} of $${totalCost.toFixed(2)}`,
        ],
        targetPath: targetPathFor(scope, "agent", agentName),
        content,
        impactEstimate: `Could reduce ~$${(readOnlyCost * 0.6).toFixed(2)} in exploration spend`,
        source: "heuristic",
        sessionIds: [...new Set(readOnlyTurns.map((t) => t.session.id))].slice(0, 5),
      })
      break
    }
  }

  // 6c: High undo rate on a specific model
  if (stats.quality.undoneByModel?.length) {
    const usageByKey = new Map(stats.usage.map((row) => [`${row.harness}\0${row.model}`, row]))
    for (const row of stats.quality.undoneByModel) {
      const usage = usageByKey.get(`${row.harness}\0${row.model}`)
      if (!usage || usage.turns < 5 || row.undone < 3) continue
      const undoRate = row.undone / usage.turns
      if (undoRate < 0.3) continue
      const label = row.model || row.harness
      const id = `routing-high-undo-${slugify(label)}`
      const matchingSessions = [...new Set(turns.filter((t) => t.harness === row.harness && t.model === row.model).map((t) => t.session.id))]
      const lines = [
        `<!-- mi-improve:${id} -->`,
        `## Guardrails for \`${row.harness}/${label}\``,
        "",
        `- \`${row.harness}/${label}\` had a ${Math.round(undoRate * 100)}% undo rate (${row.undone} of ${usage.turns} turns undone).`,
        "- Prefer smaller, verified steps (or plan mode first) before applying broad edits with this model, or switch to a model with a higher diff-kept rate.",
      ]
      proposals.push({
        id,
        kind: "routing",
        scope,
        confidence: "measured",
        title: `Address high undo rate (${Math.round(undoRate * 100)}%) on \`${label}\``,
        summary: `${row.undone} of ${usage.turns} turns on ${row.harness}/${label} were undone; add verification guardrails or route complex edits elsewhere.`,
        evidence: [
          `${row.undone} undone turns out of ${usage.turns} turns on ${row.harness}/${label} (${Math.round(undoRate * 100)}%)`,
        ],
        targetPath: targetPathFor(scope, "agents_md", id),
        content: `${lines.join("\n")}\n`,
        impactEstimate: `Reduces rework from undone turns (${row.undone} observed)`,
        source: "heuristic",
        ...(matchingSessions.length > 0 ? { sessionIds: matchingSessions.slice(0, 5) } : {}),
      })
      break
    }
  }

  return proposals
}

// ── Analyzer 7: Human PR review comment learning ─────────────────────────────────────────────

const KNOWN_BOT_ACCOUNTS = new Set([
  "dependabot", "dependabot-preview", "renovate", "codecov", "github-actions", "coderabbitai",
  "copilot", "copilot-pull-request-reviewer", "vercel", "netlify", "sonarcloud", "linear",
  "graphite-app", "greptile-apps", "cursor", "mergify", "snyk-bot", "changeset-bot",
])

export function isBotComment(comment: Pick<PrReviewCommentRecord, "author" | "isBot">): boolean {
  if (comment.isBot) return true
  const login = comment.author.trim().toLowerCase()
  if (!login) return true
  if (login.endsWith("[bot]") || login.endsWith("-bot") || login.endsWith("_bot")) return true
  return KNOWN_BOT_ACCOUNTS.has(login)
}

interface PrThemeDefinition {
  readonly id: string
  readonly title: string
  readonly pattern: RegExp
  readonly rule: string
  readonly checklist: string
}

const PR_THEMES: ReadonlyArray<PrThemeDefinition> = [
  {
    id: "error-handling",
    title: "Handle errors and edge cases explicitly",
    pattern: /\b(error\s+handl|catch|throw|fallback|null|undefined|edge\s+case|guard|unwrap|panic|fail\s+gracefully|missing\s+check)\b/i,
    rule: "Handle failure paths, null/undefined values, and boundary inputs explicitly instead of assuming the happy path.",
    checklist: "Check error handling, null/undefined guards, and boundary/edge-case behavior.",
  },
  {
    id: "tests-missing",
    title: "Include targeted tests for behavior changes",
    pattern: /\b(add\s+(?:a\s+)?test|missing\s+test|unit\s+test|regression\s+test|test\s+coverage|test\s+case|assert|spec\s+for)\b/i,
    rule: "Add focused unit or regression tests whenever adding behavior, fixing a bug, or changing edge-case handling.",
    checklist: "Verify behavior changes and bug fixes include targeted unit/regression tests.",
  },
  {
    id: "security-validation",
    title: "Validate and sanitize untrusted inputs",
    pattern: /\b(security|sanitiz|escap|validat|inject|xss|csrf|path\s+traversal|permission|authz|authn|secret|token\s+leak|redac)\b/i,
    rule: "Validate inputs at boundaries, prevent path traversal/injection, and never leak secrets, tokens, or PII.",
    checklist: "Audit input validation, escaping/sanitization, permissions, and secret/PII safety.",
  },
  {
    id: "naming-types",
    title: "Tighten types and clarify naming",
    pattern: /\b(rename|naming|unclear\s+name|type\s+safe|strict\s+type|avoid\s+any|narrow\s+type|typescript|interface|readability)\b/i,
    rule: "Use precise types (avoid loose `any`/casts) and descriptive, domain-accurate names for symbols and parameters.",
    checklist: "Check type precision (no unnecessary `any` or unsafe casts) and symbol naming clarity.",
  },
  {
    id: "docs-changelog",
    title: "Keep documentation and comments in sync",
    pattern: /\b(document|docstring|jsdoc|readme|changelog|help\s+text|comment\s+why|update\s+docs|explain\s+why)\b/i,
    rule: "Update user-facing docs, CLI help text, and 'why' comments whenever public behavior or options change.",
    checklist: "Confirm docs, CLI help text, and non-obvious 'why' comments match the code changes.",
  },
  {
    id: "performance-concurrency",
    title: "Watch async correctness and performance",
    pattern: /\b(race\s+condition|await|promise|memory\s+leak|timeout|n\+1|performance|cache|concurren|deadlock|cleanup)\b/i,
    rule: "Ensure async operations handle cancellation/errors cleanly, avoid N+1 loops, and release resources on all paths.",
    checklist: "Inspect async/await error paths, race conditions, resource cleanup, and hot-path cost.",
  },
  {
    id: "formatting-style",
    title: "Keep diffs clean and avoid dead code",
    pattern: /\b(unused|dead\s+code|duplicat|simplify|extract\s+helper|refactor|format|lint|import\s+order)\b/i,
    rule: "Remove unused code, avoid duplicating logic across call sites, and run the repository's formatter/linter before PRs.",
    checklist: "Flag dead code, unnecessary duplication, and formatting/lint inconsistencies.",
  },
]

const PR_REVIEWS_GRAPHQL = `
query($owner: String!, $name: String!, $limit: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, first: $limit, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        title
        url
        reviews(first: 25) {
          nodes {
            body
            author { __typename login }
          }
        }
        reviewThreads(first: 40) {
          nodes {
            isResolved
            path
            comments(first: 10) {
              nodes {
                body
                diffHunk
                author { __typename login }
              }
            }
          }
        }
      }
    }
  }
}`.trim()

interface GraphQlPrResponse {
  data?: {
    repository?: {
      pullRequests?: {
        nodes?: Array<{
          number?: number
          title?: string
          url?: string
          reviews?: { nodes?: Array<{ body?: string; author?: { __typename?: string; login?: string } | null }> }
          reviewThreads?: {
            nodes?: Array<{
              isResolved?: boolean
              path?: string
              comments?: {
                nodes?: Array<{
                  body?: string
                  diffHunk?: string
                  author?: { __typename?: string; login?: string } | null
                }>
              }
            }>
          }
        }>
      }
    }
  }
}

/** Default `gh`-based fetcher for human PR review comments (inline threads + top-level reviews) via GraphQL with REST fallback. */
export async function fetchPrReviewComments(
  directory: string,
  options?: { readonly limit?: number },
): Promise<PrFetchResult> {
  const limit = options?.limit ?? 20
  try {
    const repoRaw = await run(directory, "gh", ["repo", "view", "--json", "owner,name"])
    const repo = JSON.parse(repoRaw) as { owner?: { login?: string }; name?: string }
    const owner = repo.owner?.login
    const name = repo.name
    if (!owner || !name) return { comments: [], note: "Could not determine GitHub repository owner/name via `gh`." }

    // Primary: single GraphQL call fetching inline threads (with diffHunk/isResolved) AND top-level reviews.
    try {
      const gqlRaw = await run(directory, "gh", [
        "api",
        "graphql",
        "-f",
        `query=${PR_REVIEWS_GRAPHQL}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `limit=${limit}`,
      ])
      const parsed = JSON.parse(gqlRaw) as GraphQlPrResponse
      const prs = parsed.data?.repository?.pullRequests?.nodes
      if (Array.isArray(prs)) {
        if (prs.length === 0) return { comments: [], note: "No merged pull requests found via `gh`." }
        const comments: PrReviewCommentRecord[] = []
        for (const pr of prs) {
          if (typeof pr.number !== "number") continue
          const prTitle = pr.title ?? ""
          for (const thread of pr.reviewThreads?.nodes ?? []) {
            for (const item of thread.comments?.nodes ?? []) {
              const body = typeof item.body === "string" ? item.body.trim() : ""
              const author = item.author?.login ?? ""
              if (!body || !author) continue
              const isBot = item.author?.__typename === "Bot" || isBotComment({ author })
              if (isBot) continue
              comments.push({
                prNumber: pr.number,
                prTitle,
                ...(pr.url ? { prUrl: pr.url } : {}),
                author,
                body,
                ...(typeof thread.path === "string" && thread.path ? { path: thread.path } : {}),
                ...(typeof item.diffHunk === "string" && item.diffHunk ? { diffHunk: item.diffHunk } : {}),
                kind: "inline",
                ...(typeof thread.isResolved === "boolean" ? { isResolved: thread.isResolved } : {}),
                isBot: false,
              })
            }
          }
          for (const review of pr.reviews?.nodes ?? []) {
            const body = typeof review.body === "string" ? review.body.trim() : ""
            const author = review.author?.login ?? ""
            if (!body || !author) continue
            const isBot = review.author?.__typename === "Bot" || isBotComment({ author })
            if (isBot) continue
            comments.push({
              prNumber: pr.number,
              prTitle,
              ...(pr.url ? { prUrl: pr.url } : {}),
              author,
              body,
              kind: "review",
              isBot: false,
            })
          }
        }
        return { comments }
      }
    } catch {
      // Fall back to REST calls below if GraphQL isn't available or errors.
    }

    const prsRaw = await run(directory, "gh", [
      "pr",
      "list",
      "--state",
      "merged",
      "--limit",
      String(limit),
      "--json",
      "number,title,url",
    ])
    const prs = JSON.parse(prsRaw) as Array<{ number: number; title: string; url?: string }>
    if (!Array.isArray(prs) || prs.length === 0) {
      return { comments: [], note: "No merged pull requests found via `gh`." }
    }

    const comments: PrReviewCommentRecord[] = []
    const batchSize = 5
    for (let start = 0; start < prs.length; start += batchSize) {
      const batch = prs.slice(start, start + batchSize)
      const batchResults = await Promise.all(
        batch.map(async (pr) => {
          const out: PrReviewCommentRecord[] = []
          const [inlineRes, reviewRes] = await Promise.allSettled([
            run(directory, "gh", ["api", `repos/${owner}/${name}/pulls/${pr.number}/comments`]),
            run(directory, "gh", ["api", `repos/${owner}/${name}/pulls/${pr.number}/reviews`]),
          ])
          if (inlineRes.status === "fulfilled") {
            const parsed = JSON.parse(inlineRes.value) as Array<{
              body?: string
              path?: string
              diff_hunk?: string
              user?: { login?: string; type?: string } | null
            }>
            if (Array.isArray(parsed)) {
              for (const item of parsed) {
                const body = typeof item.body === "string" ? item.body.trim() : ""
                const author = item.user?.login ?? ""
                if (!body || !author) continue
                if (item.user?.type === "Bot" || isBotComment({ author })) continue
                out.push({
                  prNumber: pr.number,
                  prTitle: pr.title,
                  ...(pr.url ? { prUrl: pr.url } : {}),
                  author,
                  body,
                  ...(typeof item.path === "string" && item.path ? { path: item.path } : {}),
                  ...(typeof item.diff_hunk === "string" && item.diff_hunk ? { diffHunk: item.diff_hunk } : {}),
                  kind: "inline",
                  isBot: false,
                })
              }
            }
          }
          if (reviewRes.status === "fulfilled") {
            const parsed = JSON.parse(reviewRes.value) as Array<{
              body?: string
              user?: { login?: string; type?: string } | null
            }>
            if (Array.isArray(parsed)) {
              for (const item of parsed) {
                const body = typeof item.body === "string" ? item.body.trim() : ""
                const author = item.user?.login ?? ""
                if (!body || !author) continue
                if (item.user?.type === "Bot" || isBotComment({ author })) continue
                out.push({
                  prNumber: pr.number,
                  prTitle: pr.title,
                  ...(pr.url ? { prUrl: pr.url } : {}),
                  author,
                  body,
                  kind: "review",
                  isBot: false,
                })
              }
            }
          }
          return out
        }),
      )
      for (const items of batchResults) comments.push(...items)
    }
    return { comments }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return { comments: [], note: `Skipped PR review mining: ${msg}` }
  }
}

function minePrReviewProposals(comments: ReadonlyArray<PrReviewCommentRecord>, scope: ImproveScope): ImproveProposal[] {
  if (comments.length === 0) return []
  const proposals: ImproveProposal[] = []
  const matchedThemes: Array<{ theme: PrThemeDefinition; comments: PrReviewCommentRecord[]; prs: number[] }> = []

  for (const theme of PR_THEMES) {
    const hits = comments.filter((comment) => theme.pattern.test(comment.body))
    if (hits.length < 2) continue
    const prs = [...new Set(hits.map((c) => c.prNumber))].toSorted((a, b) => a - b)
    matchedThemes.push({ theme, comments: hits, prs })
  }

  matchedThemes.sort((a, b) => b.prs.length - a.prs.length || b.comments.length - a.comments.length)

  for (const { theme, comments: hits, prs } of matchedThemes.slice(0, 4)) {
    const id = `pr-review-${theme.id}`
    const prRefs = prs.map((n) => `#${n}`).join(", ")
    const excerpts = hits.slice(0, 3).map((hit) => `"${clipOneLine(hit.body, 90)}" (PR #${hit.prNumber})`)
    const confidence: ImproveConfidence = prs.length >= 2 ? "measured" : "hypothesis"
    const lines = [
      `<!-- mi-improve:${id} -->`,
      `## PR review convention: ${theme.title}`,
      "",
      `- ${theme.rule}`,
      `- Recurring reviewer feedback observed in ${plural(hits.length, "comment")} across PRs ${prRefs}.`,
    ]

    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence,
      title: `Encode PR review theme: ${theme.title}`,
      summary: `Human reviewers repeatedly flagged ${theme.id.replaceAll("-", " ")} (${hits.length} comments across ${plural(prs.length, "PR")}: ${prRefs}).`,
      evidence: [
        `${plural(hits.length, "human review comment")} across ${plural(prs.length, "merged PR")} (${prRefs})`,
        ...excerpts,
      ],
      targetPath: targetPathFor(scope, "agents_md", id),
      content: `${lines.join("\n")}\n`,
      impactEstimate: `Prevents recurring review round-trips on ${theme.id.replaceAll("-", " ")}`,
      source: "heuristic",
    })
  }

  // Repeated file-path / directory review hotspots
  const byDir = new Map<string, { comments: PrReviewCommentRecord[]; prs: Set<number> }>()
  for (const comment of comments) {
    if (!comment.path) continue
    const parts = comment.path.replaceAll("\\", "/").split("/").filter(Boolean)
    if (parts.length < 2) continue
    const dir = parts.slice(0, Math.min(2, parts.length - 1)).join("/")
    const entry = byDir.get(dir) ?? { comments: [], prs: new Set<number>() }
    entry.comments.push(comment)
    entry.prs.add(comment.prNumber)
    byDir.set(dir, entry)
  }
  const hotDir = [...byDir.entries()]
    .filter(([, entry]) => entry.comments.length >= 3 && entry.prs.size >= 2)
    .toSorted((a, b) => b[1].comments.length - a[1].comments.length || a[0].localeCompare(b[0]))[0]
  if (hotDir) {
    const [dir, entry] = hotDir
    const prs = [...entry.prs].toSorted((a, b) => a - b)
    const prRefs = prs.map((n) => `#${n}`).join(", ")
    const id = `pr-review-area-${slugify(dir)}`
    const lines = [
      `<!-- mi-improve:${id} -->`,
      `## Extra review care in \`${dir}/\``,
      "",
      `- Changes under \`${dir}/\` frequently attract human review feedback (${entry.comments.length} comments across PRs ${prRefs}).`,
      "- Double-check invariants, edge cases, and tests before opening a PR touching this area.",
    ]
    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: `Add review checklist note for \`${dir}/\``,
      summary: `\`${dir}/\` received ${entry.comments.length} human review comments across ${plural(prs.length, "PR")} (${prRefs}).`,
      evidence: [`${entry.comments.length} human comments in \`${dir}/\` across PRs ${prRefs}`],
      targetPath: targetPathFor(scope, "agents_md", id),
      content: `${lines.join("\n")}\n`,
      source: "heuristic",
    })
  }

  // Generate a project-tuned `reviewer` subagent preset when recurring themes are found
  const allPrs = [...new Set(comments.map((c) => c.prNumber))].toSorted((a, b) => a - b)
  if (matchedThemes.length >= 2 || (comments.length >= 3 && allPrs.length >= 2)) {
    const id = "pr-review-agent-reviewer"
    const prRefs = allPrs.map((n) => `#${n}`).join(", ")
    const checklist = matchedThemes.length
      ? matchedThemes.map((item) => `- ${item.theme.checklist} (PRs ${item.prs.map((n) => `#${n}`).join(", ")})`)
      : ["- Check correctness, edge cases, tests, and adherence to repository conventions."]
    const content = [
      "---",
      "name: reviewer",
      "description: Project-tuned read-only reviewer checking the team's recurring PR review criteria",
      "mode: plan",
      "permissions:",
      "  edit: deny",
      "  shell:",
      '    "*": deny',
      '    "git diff*": allow',
      '    "git status*": allow',
      '    "git log*": allow',
      '    "git show*": allow',
      "  read: allow",
      "  glob: allow",
      "  grep: allow",
      "---",
      "",
      "You are a focused, read-only code reviewer tuned to this repository's real PR review history.",
      "Inspect the diff without modifying files and check these team-specific criteria first:",
      "",
      ...checklist,
      "",
      "Report concrete findings ordered by severity with exact file paths and line numbers. Skip praise and nitpicks.",
      "",
    ].join("\n")

    proposals.push({
      id,
      kind: "agent",
      scope,
      confidence: allPrs.length >= 2 ? "measured" : "hypothesis",
      title: "Customize the `reviewer` subagent with team PR review lessons",
      summary: `Encode ${plural(matchedThemes.length || 1, "recurring PR review theme")} from PRs ${prRefs} into a reusable \`reviewer\` subagent preset.`,
      evidence: [
        `Derived from ${plural(comments.length, "human review comment")} across PRs ${prRefs}`,
        ...matchedThemes.slice(0, 4).map((item) => `Theme "${item.theme.id}": ${item.comments.length} comments`),
      ],
      targetPath: targetPathFor(scope, "agent", "reviewer"),
      content,
      impactEstimate: "Catches recurring PR feedback before opening pull requests",
      source: "heuristic",
    })
  }

  return proposals
}

// ── Stage 2a: Hybrid LLM writer synthesis ────────────────────────────────────────────────────

function buildSynthesisContext(input: {
  scope: ImproveScope
  baseDir: string
  homeDir: string
  stats: ImproveMetrics
  sessionCount: number
  turnCount: number
  failedCommands: ReadonlyArray<FailedCommandSummary>
  steeringSamples: ReadonlyArray<SteeringSample>
  workflows: ReadonlyArray<SessionWorkflowSummary>
  prComments: ReadonlyArray<PrReviewCommentRecord>
  baselineProposals: ReadonlyArray<ImproveProposal>
}): Array<[string, string]> {
  const sections: Array<[string, string]> = []

  sections.push([
    "scope_and_targets",
    [
      `Scope: ${input.scope}`,
      `Base directory: ${input.baseDir}`,
      input.scope === "developer"
        ? "Allowed targets: ~/.config/mi/AGENTS.md, ~/.config/mi/config.json (permissions), ~/.agents/skills/<slug>/SKILL.md, ~/.config/mi/agents/<name>.md"
        : "Allowed targets: AGENTS.md, .mi/permissions.json, .agents/skills/<slug>/SKILL.md, .mi/agents/<name>.md",
      "Mi built-in subagent presets you can override: reviewer, scout, worker.",
    ].join("\n"),
  ])

  const usageLines = input.stats.usage
    .slice(0, 8)
    .map((u) => `- ${u.harness}/${u.model || "default"}: ${u.turns} turns, $${u.cost.toFixed(2)}`)
  sections.push([
    "stats_summary",
    [
      `Sessions analyzed: ${input.sessionCount}, turns analyzed: ${input.turnCount}, looping turns: ${input.stats.time.looping}`,
      ...(usageLines.length ? ["Usage by model:", ...usageLines] : []),
      ...(input.stats.quality.diffKept?.byModel.length
        ? [
            "Diff-kept by model:",
            ...input.stats.quality.diffKept.byModel.map(
              (m) => `- ${m.harness}/${m.model || "default"}: ${m.kept}/${m.checked} (${Math.round((m.kept / Math.max(1, m.checked)) * 100)}%)`,
            ),
          ]
        : []),
      ...(input.stats.quality.undoneByModel?.length
        ? [
            "Undone turns by model:",
            ...input.stats.quality.undoneByModel.map((m) => `- ${m.harness}/${m.model || "default"}: ${m.undone} undone`),
          ]
        : []),
    ].join("\n"),
  ])

  if (input.failedCommands.length > 0) {
    sections.push([
      "failed_commands",
      input.failedCommands
        .slice(0, 8)
        .map((f) => {
          const topRecovery = [...f.recoveries.entries()].toSorted((a, b) => b[1] - a[1])[0]
          return [
            `- command: ${f.command} (${f.count} failures across ${f.sessions.size} sessions; sessions: ${[...f.sessions].slice(0, 4).join(", ")})`,
            ...(f.sampleError ? [`  error: ${f.sampleError}`] : []),
            ...(topRecovery ? [`  observed recovery: ${topRecovery[0]} (${topRecovery[1]}x)`] : []),
          ].join("\n")
        })
        .join("\n"),
    ])
  }

  const hotFiles = input.stats.friction.rereadFiles.filter((f) => f.count >= 3).slice(0, 6)
  if (hotFiles.length > 0) {
    sections.push([
      "reread_files",
      hotFiles
        .map((file) => {
          const snippet = readSnippetFromDisk(file.key, input.baseDir, 25, 1_000)
          return snippet
            ? `### ${file.key} (${file.count} reads across ${file.sessions} sessions)\n${snippet}`
            : `### ${file.key} (${file.count} reads across ${file.sessions} sessions)`
        })
        .join("\n\n"),
    ])
  }

  if (input.steeringSamples.length > 0) {
    sections.push([
      "steering_and_undo",
      input.steeringSamples
        .slice(0, 12)
        .map(
          (s) =>
            `- [${s.kind}] (${s.sessionId}) "${s.prompt}"${s.previousContext ? ` (after: ${s.previousContext})` : ""}`,
        )
        .join("\n"),
    ])
  }

  if (input.workflows.length > 0) {
    sections.push([
      "session_workflows",
      input.workflows
        .slice(0, 12)
        .map(
          (w) =>
            `- (${w.sessionId}) ${w.isReadOnly ? "[read-only] " : ""}"${clipOneLine(w.prompt, 120)}" | tools: ${w.toolSeq.join("->")} | cmds: ${w.commands.join(", ") || "none"}`,
        )
        .join("\n"),
    ])
  }

  if (input.prComments.length > 0) {
    sections.push([
      "pr_review_comments",
      input.prComments
        .slice(0, 25)
        .map((c) => {
          const header = `- PR #${c.prNumber} (${c.prTitle}) by ${c.author}${c.path ? ` on ${c.path}` : ""}${c.kind ? ` [${c.kind}]` : ""}:`
          const body = `  ${clipOneLine(c.body, 240)}`
          const hunk = c.diffHunk ? `\n  diff:\n  ${clipBlock(c.diffHunk, 220).replaceAll("\n", "\n  ")}` : ""
          return `${header}\n${body}${hunk}`
        })
        .join("\n"),
    ])
  }

  const existingContext = readExistingRepoContext(input.baseDir, input.homeDir, input.scope)
  if (existingContext) sections.push(["existing_repo_context", existingContext])

  if (input.baselineProposals.length > 0) {
    sections.push([
      "baseline_proposals",
      JSON.stringify(
        input.baselineProposals.map((p) => ({
          id: p.id,
          kind: p.kind,
          confidence: p.confidence,
          title: p.title,
          summary: p.summary,
          evidence: p.evidence,
          targetPath: p.targetPath,
          content: clipBlock(p.content, 600),
          ...(p.impactEstimate ? { impactEstimate: p.impactEstimate } : {}),
          ...(p.sessionIds?.length ? { sessionIds: p.sessionIds } : {}),
        })),
        null,
        2,
      ),
    ])
  }

  return sections
}

function readExistingRepoContext(baseDir: string, homeDir: string, scope: ImproveScope): string {
  const parts: string[] = []
  const agentsMd = scope === "developer" ? path.join(homeDir, ".config/mi/AGENTS.md") : path.join(baseDir, "AGENTS.md")
  if (existsSync(agentsMd)) {
    try {
      const content = readFileSync(agentsMd, "utf8").trim()
      if (content) parts.push(`### Existing AGENTS.md (${agentsMd})\n${clipBlock(content, 3_500)}`)
    } catch {}
  }
  const pkgPath = path.join(baseDir, "package.json")
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string>; packageManager?: string }
      if (pkg.scripts && Object.keys(pkg.scripts).length > 0) {
        parts.push(
          `### package.json scripts${pkg.packageManager ? ` (${pkg.packageManager})` : ""}\n${JSON.stringify(pkg.scripts, null, 2)}`,
        )
      }
    } catch {}
  }
  const existingPerms = loadExistingPermissionRules(baseDir, homeDir)
  if (existingPerms.length > 0) {
    parts.push(
      `### Existing permission rules\n${existingPerms.slice(0, 30).map((r) => `- ${r.action} "${r.resource}" = ${r.effect}`).join("\n")}`,
    )
  }
  const agentDirs = [path.join(baseDir, ".mi/agents"), path.join(homeDir, ".config/mi/agents")]
  const existingAgents = listBasenames(agentDirs, ".md")
  if (existingAgents.length > 0) parts.push(`### Existing custom agents\n${existingAgents.join(", ")}`)

  const skillDirs = [path.join(baseDir, ".agents/skills"), path.join(homeDir, ".agents/skills")]
  const existingSkills = listSubdirs(skillDirs)
  if (existingSkills.length > 0) parts.push(`### Existing custom skills\n${existingSkills.join(", ")}`)

  return parts.join("\n\n")
}

function readSnippetFromDisk(relPath: string, baseDir: string, maxLines: number, maxChars: number): string | undefined {
  const full = path.resolve(baseDir, relPath)
  const resolvedBase = path.resolve(baseDir)
  if (!full.startsWith(resolvedBase + path.sep) || !existsSync(full)) return undefined
  try {
    const raw = readFileSync(full, "utf8")
    const lines = raw.split(/\r?\n/).slice(0, maxLines).join("\n").trim()
    return lines ? clipBlock(lines, maxChars) : undefined
  } catch {
    return undefined
  }
}

function listBasenames(dirs: ReadonlyArray<string>, ext: string): string[] {
  const out = new Set<string>()
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    try {
      for (const entry of readdirSync(dir)) {
        if (entry.endsWith(ext)) out.add(entry.slice(0, -ext.length))
      }
    } catch {}
  }
  return [...out].toSorted()
}

function listSubdirs(dirs: ReadonlyArray<string>): string[] {
  const out = new Set<string>()
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) out.add(entry.name)
      }
    } catch {}
  }
  return [...out].toSorted()
}

/** Parses the JSON object `{ proposals: [...] }` returned by the improve writer turn. */
export function parseImproveSynthesisReply(reply: string): ReadonlyArray<Record<string, unknown>> {
  const text = reply.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1]
  const braceStart = text.indexOf("{")
  const braceEnd = text.lastIndexOf("}")
  const sliced = braceStart >= 0 && braceEnd > braceStart ? text.slice(braceStart, braceEnd + 1) : undefined
  const candidates = [text, fenced, sliced].filter((item): item is string => !!item?.trim())

  for (const candidate of candidates) {
    let value: unknown
    try {
      value = JSON.parse(candidate)
    } catch {
      continue
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue
    const proposals = (value as { proposals?: unknown }).proposals
    if (!Array.isArray(proposals)) continue
    return proposals.filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item))
  }
  throw new Error(`Writer reply did not contain a valid proposals JSON object: ${text.slice(0, 160) || "(empty)"}`)
}

function validateSynthesizedProposals(
  rawList: ReadonlyArray<Record<string, unknown>>,
  scope: ImproveScope,
  baseDir: string,
  homeDir: string,
): ImproveProposal[] {
  const out: ImproveProposal[] = []
  const seen = new Set<string>()

  for (const item of rawList.slice(0, 10)) {
    const kind = typeof item.kind === "string" && VALID_KINDS.includes(item.kind as ImproveProposalKind)
      ? (item.kind as ImproveProposalKind)
      : undefined
    const title = typeof item.title === "string" ? item.title.trim() : ""
    const summary = typeof item.summary === "string" ? item.summary.trim() : ""
    const content = typeof item.content === "string" ? item.content : ""
    if (!kind || !title || !summary || !content.trim()) continue

    const rawId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `${kind}-${title}`
    const id = slugify(rawId)
    if (seen.has(id)) continue

    const confidence: ImproveConfidence =
      typeof item.confidence === "string" && VALID_CONFIDENCES.includes(item.confidence as ImproveConfidence)
        ? (item.confidence as ImproveConfidence)
        : "measured"

    const evidence = Array.isArray(item.evidence)
      ? item.evidence.filter((e): e is string => typeof e === "string" && e.trim().length > 0).map((e) => e.trim())
      : []

    const sessionIds = Array.isArray(item.sessionIds)
      ? item.sessionIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0).slice(0, 5)
      : undefined

    const rawTarget = typeof item.targetPath === "string" ? item.targetPath.trim() : ""
    const targetPath = normalizeTargetPath(rawTarget, kind, scope, id, content)
    if (!targetPath) continue

    // Verify path safety against baseDir / homeDir.
    try {
      resolveDestination(targetPath, baseDir, homeDir)
    } catch {
      continue
    }

    // Kind-specific structural & safety checks.
    if (kind === "permission") {
      try {
        const parsed = parseRules(JSON.parse(content))
        if (parsed.rules.length === 0) continue
        if (parsed.rules.some((r) => r.action === "shell" && isDangerousCommand(r.resource.replace(/\*$/, "")))) continue
      } catch {
        continue
      }
    } else if (kind === "agent" || (kind === "routing" && targetPath.includes("/agents/"))) {
      const parsed = parseAgent(content, targetPath, scope === "developer" ? "user" : "project")
      if (!("agent" in parsed)) continue
    }

    seen.add(id)
    out.push({
      id,
      kind,
      scope,
      confidence,
      title,
      summary,
      evidence: evidence.length > 0 ? evidence : [summary],
      targetPath,
      content: content.endsWith("\n") ? content : `${content}\n`,
      ...(typeof item.impactEstimate === "string" && item.impactEstimate.trim()
        ? { impactEstimate: item.impactEstimate.trim() }
        : {}),
      source: "synthesized",
      ...(sessionIds?.length ? { sessionIds } : {}),
    })
  }
  return out
}

function normalizeTargetPath(
  raw: string,
  kind: ImproveProposalKind,
  scope: ImproveScope,
  id: string,
  content: string,
): string | undefined {
  if (kind === "permission") return targetPathFor(scope, "permission", id)
  if (kind === "agents_md") return targetPathFor(scope, "agents_md", id)
  if (kind === "agent") {
    const nameMatch = /^name:\s*([A-Za-z0-9][A-Za-z0-9_-]*)/m.exec(content)
    const agentName = nameMatch?.[1] ?? slugify(id)
    return targetPathFor(scope, "agent", agentName)
  }
  if (kind === "skill") {
    const nameMatch = /^name:\s*([A-Za-z0-9][A-Za-z0-9_-]*)/m.exec(content)
    const skillName = nameMatch?.[1] ?? slugify(id)
    return targetPathFor(scope, "skill", skillName)
  }
  // routing can target either an agent preset or AGENTS.md
  if (raw.includes("agents/") || /^---\r?\n[\s\S]*?\r?\n---/.test(content)) {
    const nameMatch = /^name:\s*([A-Za-z0-9][A-Za-z0-9_-]*)/m.exec(content)
    const agentName = nameMatch?.[1] ?? slugify(id)
    return targetPathFor(scope, "agent", agentName)
  }
  return targetPathFor(scope, "agents_md", id)
}

function mergeWithMeasuredPermissions(
  synthesized: ReadonlyArray<ImproveProposal>,
  baseline: ReadonlyArray<ImproveProposal>,
): ImproveProposal[] {
  const out = [...synthesized]
  const coveredRules: Rule[] = []
  for (const p of synthesized) {
    if (p.kind !== "permission") continue
    try {
      coveredRules.push(...parseRules(JSON.parse(p.content)).rules)
    } catch {}
  }
  for (const p of baseline) {
    if (p.kind !== "permission" || p.confidence !== "measured") continue
    try {
      const rules = parseRules(JSON.parse(p.content)).rules
      const alreadyIncluded = rules.every((rule) => coveredRules.some((existing) => ruleCovers(existing, rule)))
      if (!alreadyIncluded) out.push(p)
    } catch {}
  }
  return out
}

// ── Stage 2b: Agentic investigation prompt builder ───────────────────────────────────────────

export interface InvestigationPromptOptions {
  readonly proposalId?: string
  readonly scope?: ImproveScope
  readonly directory?: string
  readonly crossProject?: boolean
}

/** Builds a focused prompt to launch an interactive Mi agent session backed by `session_read`. */
export function buildInvestigationPrompt(report: ImproveReport, options: InvestigationPromptOptions = {}): string {
  const scope = options.scope ?? "project"
  const selected = options.proposalId
    ? report.proposals.find((p) => p.id === options.proposalId)
    : undefined

  const proposals = selected ? [selected] : report.proposals
  const allSessionIds = [...new Set(proposals.flatMap((p) => p.sessionIds ?? []))].slice(0, 12)

  const lines: string[] = [
    selected
      ? `Investigate and implement the following workflow improvement for this ${scope === "developer" ? "developer setup" : "repository"}: **${selected.title}** (\`${selected.id}\`).`
      : `Investigate the measured workflow friction below and craft clean, repo-specific improvements (${scope} scope).`,
    "",
    "## How to investigate",
    "1. Use `session_read` to inspect the actual past transcripts behind these findings instead of guessing:",
    ...(allSessionIds.length > 0
      ? [`   - Relevant session IDs: ${allSessionIds.map((id) => `\`${id}\``).join(", ")} (call \`session_read({ session_id: "<id>" })\`).`]
      : [`   - Call \`session_read({ list: true })\` to find recent sessions, then \`session_read({ session_id: "<id>" })\` to inspect them.`]),
    ...(options.crossProject ? ["   - Cross-project `session_read` is enabled for this investigation session."] : []),
    scope === "developer"
      ? "2. Inspect the existing setup files first (`~/.config/mi/AGENTS.md`, `~/.config/mi/config.json`, `~/.config/mi/agents/`, `~/.agents/skills/`, plus repository files like `package.json` and any hot files referenced below) so your edits are grounded, non-duplicative, and match conventions."
      : "2. Inspect the actual repository files first (`AGENTS.md`, `package.json`, `.mi/permissions.json`, `.mi/agents/`, `.agents/skills/`, and any hot files referenced below) so your edits are grounded, non-duplicative, and match project conventions.",
    "3. Diagnose root causes (why commands failed, why files were reread, what users kept correcting) and propose or apply concise, high-signal updates. Summarize what you verified and what you changed.",
    "",
    "## Mined telemetry summary",
    `- Sessions analyzed: ${report.sessionsAnalyzed} | Turns analyzed: ${report.turnsAnalyzed} | Steering/undo signals: ${report.steeringTurnsAnalyzed}${report.prCommentsAnalyzed > 0 ? ` | Human PR review comments: ${report.prCommentsAnalyzed}` : ""}`,
    ...(options.directory ? [`- Target directory: \`${options.directory}\``] : []),
    `- Target scope: \`${scope}\``,
  ]

  if (proposals.length > 0) {
    lines.push("", selected ? "## Selected finding" : `## Findings (${proposals.length})`)
    for (const p of proposals) {
      lines.push(
        "",
        `### [${p.kind}] ${p.title} (\`${p.id}\`)`,
        `- Target: \`${p.targetPath}\` | Confidence: ${p.confidence}${p.impactEstimate ? ` | Impact: ${p.impactEstimate}` : ""}`,
        `- Summary: ${p.summary}`,
        ...(p.sessionIds?.length ? [`- Sessions: ${p.sessionIds.map((s) => `\`${s}\``).join(", ")}`] : []),
        "- Evidence:",
        ...p.evidence.map((e) => `  - ${e}`),
      )
    }
  } else {
    lines.push(
      "",
      "## Findings",
      scope === "developer"
        ? "No threshold-crossing heuristic proposals were triggered automatically. Use `session_read({ list: true })` to review recent sessions, look for repeated friction, failures, or steering corrections, and suggest concrete improvements to `~/.config/mi/AGENTS.md`, `~/.config/mi/config.json`, `~/.agents/skills/`, or `~/.config/mi/agents/`."
        : "No threshold-crossing heuristic proposals were triggered automatically. Use `session_read({ list: true })` to review recent sessions, look for repeated friction, failures, or steering corrections, and suggest concrete improvements to `AGENTS.md`, `.mi/permissions.json`, `.agents/skills/`, or `.mi/agents/`.",
    )
  }

  return lines.join("\n")
}

// ── Context-aware duplicate checking & safe idempotent applying ──────────────────────────────

function resolveDestination(targetPath: string, baseDir: string, homeDir: string): string {
  if (targetPath.startsWith("~/")) {
    return path.resolve(homeDir, targetPath.slice(2))
  }
  const resolvedBase = path.resolve(baseDir)
  const resolvedDest = path.resolve(resolvedBase, targetPath)
  if (resolvedDest !== resolvedBase && !resolvedDest.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Proposal target path escapes base directory: ${targetPath}`)
  }
  return resolvedDest
}

function rulesEqual(a: Rule, b: Rule): boolean {
  return a.action === b.action && a.resource === b.resource && a.effect === b.effect
}

function ruleCovers(existing: Rule, proposed: Rule): boolean {
  if (existing.effect !== proposed.effect) return false
  if (existing.action !== "*" && existing.action !== proposed.action) return false
  if (existing.resource === proposed.resource || existing.resource === "*") return true
  const probe = proposed.resource.endsWith("*") ? proposed.resource.slice(0, -1) : proposed.resource
  return matches(probe, existing.resource)
}

function loadExistingPermissionRules(baseDir?: string, homeDir = os.homedir()): Rule[] {
  const rules: Rule[] = []
  const envForDirs =
    homeDir !== os.homedir() && !process.env.MI_HOME && process.env.XDG_CONFIG_HOME === path.join(os.homedir(), ".config")
      ? { ...process.env, XDG_CONFIG_HOME: undefined }
      : process.env
  const files = [
    resolveConfigFile(miDirs(envForDirs, homeDir).config),
    ...(baseDir ? [path.join(baseDir, ".mi/permissions.json"), path.join(baseDir, ".mi/permissions.local.json")] : []),
  ]
  for (const file of files) {
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown
      const raw = path.basename(file) === "config.json" && parsed && typeof parsed === "object" ? (parsed as { permissions?: unknown }).permissions : parsed
      if (raw) rules.push(...parseRules(raw).rules)
    } catch {}
  }
  return rules
}

/** Returns true when a proposal's rules, marker, or file content are already present on disk. */
export function isProposalAlreadyApplied(
  proposal: ImproveProposal,
  baseDir?: string,
  homeDir = os.homedir(),
): boolean {
  if (!baseDir && !proposal.targetPath.startsWith("~/")) return false
  let dest: string
  try {
    dest = resolveDestination(proposal.targetPath, baseDir ?? process.cwd(), homeDir)
  } catch {
    return false
  }

  if (proposal.kind === "permission") {
    try {
      const proposed = parseRules(JSON.parse(proposal.content)).rules
      if (proposed.length === 0) return false
      const existing = loadExistingPermissionRules(baseDir, homeDir)
      return proposed.every((rule) => existing.some((item) => ruleCovers(item, rule)))
    } catch {
      return false
    }
  }

  if (!existsSync(dest)) return false
  try {
    const existing = readFileSync(dest, "utf8")
    const isMarkdownAppend =
      proposal.kind === "agents_md" || (proposal.kind === "routing" && path.basename(dest).toUpperCase() === "AGENTS.MD")
    if (isMarkdownAppend) {
      const marker = `<!-- mi-improve:${proposal.id} -->`
      const snippet = proposal.content.includes(marker)
        ? proposal.content.trim()
        : `${marker}\n${proposal.content.trim()}`
      return existing.includes(marker) || existing.includes(snippet)
    }
    const nextContent = proposal.content.endsWith("\n") ? proposal.content : `${proposal.content}\n`
    return existing === nextContent
  } catch {
    return false
  }
}

function filterAppliedProposals(
  proposals: ReadonlyArray<ImproveProposal>,
  baseDir: string | undefined,
  homeDir: string,
  includeApplied?: boolean,
): { proposals: ImproveProposal[]; skipped: number } {
  if (includeApplied) return { proposals: [...proposals], skipped: 0 }
  const kept: ImproveProposal[] = []
  let skipped = 0
  for (const proposal of proposals) {
    if (isProposalAlreadyApplied(proposal, baseDir, homeDir)) {
      skipped++
      continue
    }
    kept.push(proposal)
  }
  return { proposals: kept, skipped }
}

/** Safely and idempotently applies a proposal to disk. */
export function applyImproveProposal(
  proposal: ImproveProposal,
  baseDir: string,
  options?: { readonly homeDir?: string },
): ApplyProposalResult {
  const homeDir = options?.homeDir ?? os.homedir()
  const dest = resolveDestination(proposal.targetPath, baseDir, homeDir)
  const existed = existsSync(dest)

  if (proposal.kind === "permission") {
    const parsed = parseRules(JSON.parse(proposal.content))
    if (parsed.rules.length === 0) throw new Error(`Permission proposal "${proposal.id}" contains no valid rules`)
    if (existed) {
      const existingRaw = readFileSync(dest, "utf8")
      const existingJson = JSON.parse(existingRaw) as unknown
      const raw = path.basename(dest) === "config.json" && existingJson && typeof existingJson === "object"
        ? (existingJson as { permissions?: unknown }).permissions
        : existingJson
      const existing = raw ? parseRules(raw).rules : []
      const allPresent = parsed.rules.every((rule) => existing.some((item) => rulesEqual(item, rule)))
      if (allPresent) return { path: dest, action: "unchanged" }
    }
    const wrapped = path.basename(dest) === "config.json"
    persistRules(dest, parsed.rules, { wrapped })
    return { path: dest, action: existed ? "updated" : "created" }
  }

  const isMarkdownAppend =
    proposal.kind === "agents_md" || (proposal.kind === "routing" && path.basename(dest).toUpperCase() === "AGENTS.MD")

  if (isMarkdownAppend) {
    const marker = `<!-- mi-improve:${proposal.id} -->`
    const snippet = proposal.content.includes(marker)
      ? proposal.content.trim()
      : `${marker}\n${proposal.content.trim()}`
    if (!existed) {
      mkdirSync(path.dirname(dest), { recursive: true })
      writeFileSync(dest, `# AGENTS.md\n\n${snippet}\n`)
      return { path: dest, action: "created" }
    }
    const existing = readFileSync(dest, "utf8")
    if (existing.includes(marker) || existing.includes(snippet)) {
      return { path: dest, action: "unchanged" }
    }
    const separator = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n"
    writeFileSync(dest, `${existing}${separator}${snippet}\n`)
    return { path: dest, action: "updated" }
  }

  // `skill`, `agent`, or agent-file `routing`
  const nextContent = proposal.content.endsWith("\n") ? proposal.content : `${proposal.content}\n`
  if (existed) {
    const existing = readFileSync(dest, "utf8")
    if (existing === nextContent) return { path: dest, action: "unchanged" }
  }
  mkdirSync(path.dirname(dest), { recursive: true })
  writeFileSync(dest, nextContent)
  return { path: dest, action: existed ? "updated" : "created" }
}

// ── Formatting ───────────────────────────────────────────────────────────────────────────────

export function formatImproveReport(report: ImproveReport, format: ImproveFormat = "text"): string {
  const md = format === "md"
  const out: string[] = []
  const period =
    report.since === undefined ? "all time" : `last ${Math.max(1, Math.round((report.until - report.since) / DAY))} days`
  const modeLabel =
    report.mode === "hybrid" && report.synthesizedBy
      ? `hybrid via ${report.synthesizedBy.harness}${report.synthesizedBy.model ? `/${report.synthesizedBy.model}` : ""}`
      : "deterministic"

  if (md) {
    out.push(`# Mi improve: ${period} (${modeLabel})`)
    if (report.directory) out.push("", `Project: \`${report.directory}\``)
  } else {
    out.push(`Mi improve: ${period}${report.directory ? ` in ${report.directory}` : ""} (${modeLabel})`)
  }

  const analyzed = [
    `${plural(report.sessionsAnalyzed, "session")}`,
    `${plural(report.turnsAnalyzed, "turn")}`,
    ...(report.steeringTurnsAnalyzed > 0 ? [`${plural(report.steeringTurnsAnalyzed, "steering signal")}`] : []),
    ...(report.prCommentsAnalyzed > 0 ? [`${plural(report.prCommentsAnalyzed, "human PR comment")}`] : []),
  ].join(", ")
  out.push("", `Analyzed ${analyzed}.${report.skippedApplied ? ` (${plural(report.skippedApplied, "already-applied proposal")} hidden)` : ""}`)
  if (report.synthesisNote) out.push(md ? `> ${report.synthesisNote}` : `Note: ${report.synthesisNote}`)
  if (report.prSourceNote) out.push(md ? `> ${report.prSourceNote}` : `Note: ${report.prSourceNote}`)

  if (report.proposals.length === 0) {
    out.push("", "No recurring high-signal improvements found in this period. Try `--period all`, `--pr`, or `--agent` to investigate interactively.")
    return out.join("\n") + "\n"
  }

  out.push("", md ? `## Proposals (${report.proposals.length})` : `PROPOSALS (${report.proposals.length})`)

  for (const proposal of report.proposals) {
    if (md) {
      out.push(
        "",
        `### ${proposal.title} (\`${proposal.id}\`)`,
        "",
        `- **Kind:** \`${proposal.kind}\` | **Scope:** \`${proposal.scope}\` | **Confidence:** \`${proposal.confidence}\` | **Target:** \`${proposal.targetPath}\`${proposal.source ? ` | **Source:** \`${proposal.source}\`` : ""}`,
        ...(proposal.impactEstimate ? [`- **Estimated impact:** ${proposal.impactEstimate}`] : []),
        "",
        proposal.summary,
        "",
        "**Evidence:**",
        ...proposal.evidence.map((item) => `- ${item}`),
        "",
        `\`\`\`${fenceLang(proposal)}`,
        proposal.content.trimEnd(),
        "```",
      )
    } else {
      out.push(
        "",
        `  [${proposal.id}] ${proposal.title}`,
        `    kind: ${proposal.kind}  |  scope: ${proposal.scope}  |  confidence: ${proposal.confidence}  |  target: ${proposal.targetPath}${proposal.source === "synthesized" ? "  |  synthesized" : ""}`,
        ...(proposal.impactEstimate ? [`    impact: ${proposal.impactEstimate}`] : []),
        `    ${proposal.summary}`,
        "    evidence:",
        ...proposal.evidence.map((item) => `      • ${item}`),
      )
    }
  }

  if (!md) {
    out.push("", "Apply one: mi improve --apply <id>  |  Apply all: mi improve --apply all  |  Investigate: mi improve --agent")
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n"
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────

function targetPathFor(
  scope: ImproveScope,
  kind: "agents_md" | "permission" | "skill" | "agent",
  slug: string,
): string {
  if (scope === "developer") {
    if (kind === "agents_md") return "~/.config/mi/AGENTS.md"
    if (kind === "permission") return "~/.config/mi/config.json"
    if (kind === "skill") return `~/.agents/skills/${slug}/SKILL.md`
    return `~/.config/mi/agents/${slug}.md`
  }
  if (kind === "agents_md") return "AGENTS.md"
  if (kind === "permission") return ".mi/permissions.json"
  if (kind === "skill") return `.agents/skills/${slug}/SKILL.md`
  return `.mi/agents/${slug}.md`
}

function dedupeProposals(proposals: ReadonlyArray<ImproveProposal>): ImproveProposal[] {
  const seen = new Set<string>()
  const result: ImproveProposal[] = []
  for (const proposal of proposals) {
    if (seen.has(proposal.id)) continue
    seen.add(proposal.id)
    result.push(proposal)
  }
  return result
}

function toolInput(tool: Tool): Record<string, unknown> {
  return "input" in tool.state && typeof tool.state.input === "object" && tool.state.input !== null
    ? (tool.state.input as Record<string, unknown>)
    : {}
}

function permissionOf(tool: Tool): { effect?: string; rule?: string; waited?: number } | undefined {
  const metadata = "metadata" in tool.state ? tool.state.metadata : undefined
  const permission = metadata?.permission
  return permission && typeof permission === "object" && !Array.isArray(permission)
    ? (permission as { effect?: string; rule?: string; waited?: number })
    : undefined
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
  return slug || "item"
}

function clipOneLine(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

function clipBlock(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed
}

function capitalize(text: string): string {
  return text ? text[0]!.toUpperCase() + text.slice(1) : text
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`
}

function fenceLang(proposal: ImproveProposal): string {
  if (proposal.kind === "permission") return "json"
  return "markdown"
}

// ── Self-contained mining metrics & formatting helpers ───────────────────────────────────────

const READ_TOOLS = new Set(["read", "read_file", "readfile"])
const LOOP_RUN = 3
const TOP_REREADS = 5

/** `7d`, `30d`, `all`… → the start of the period, or undefined for all of it. */
export function parsePeriod(period: string, now = Date.now()): number | undefined {
  if (period === "all") return undefined
  const match = /^(\d+)([dw])$/.exec(period)
  if (!match || Number(match[1]) === 0) throw new Error(`unknown period: ${period} (use 7d, 30d, 4w or all)`)
  return now - Number(match[1]) * (match[2] === "w" ? 7 : 1) * DAY
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = minutes / 60
  return hours < 10 ? `${hours.toFixed(1)}h` : `${Math.round(hours)}h`
}

function normalizeCommand(command: string): string {
  const line = command.trim().split("\n")[0]!.replace(/\s+/g, " ").trim()
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

const WRAPPER_COMMANDS = new Set(["sudo", "env", "time", "nice", "nohup", "command", "exec", "timeout"])
const SUBCOMMAND_COMMANDS = new Set([
  "git", "gh", "bun", "npm", "pnpm", "yarn", "uv", "pip", "pip3", "poetry", "cargo", "go",
  "docker", "kubectl", "helm", "terraform", "mise", "nix", "systemctl", "brew",
  "apt", "pacman", "dotnet", "swift", "gradle", "mvn", "bazel", "turbo", "nx", "prisma", "aws",
  "gcloud", "az", "fly", "vercel", "stripe", "supabase",
])
const SYSTEM_BIN_PREFIX = /^\/(?:usr|bin|sbin|opt|nix|homebrew)\b/i

function sanitizeCommandPrefix(raw: string): string {
  const firstSegment = raw.trim().split(/&&|\|\||[;|]/)[0]?.trim() ?? ""
  if (!firstSegment) return "other"
  const parts = firstSegment.split(/\s+/).filter(Boolean)
  let index = 0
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

function filePathFromInput(input: Record<string, unknown>): string | undefined {
  const value = input.path ?? input.filePath ?? input.file_path
  return typeof value === "string" && value ? value : undefined
}

function relativeToDir(file: string, directory: string): string {
  if (!path.isAbsolute(file)) return file
  const inside = path.relative(directory, file)
  return inside && !inside.startsWith("..") && !path.isAbsolute(inside) ? inside : file
}

function isSkillFile(file: string): boolean {
  const normalized = file.replaceAll("\\", "/")
  return /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/i.test(normalized) || /(?:^|\/)([^/]+)\/SKILL\.md$/i.test(normalized)
}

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
    const file = normalizeGitPath(parts.length >= 3 ? parts[2]! : parts[1]!)
    if (file) current.files.set(file, status)
    if (parts.length >= 3 && status.startsWith("R")) {
      const oldFile = normalizeGitPath(parts[1]!)
      if (oldFile) current.files.set(oldFile, "D")
    }
  }
  return commits
}

function loadGitRepoSnapshot(directory: string, gitRunner: ImproveGitRunner): GitRepoSnapshot | undefined {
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
  const clockSkewMs = 5_000
  for (const commit of snapshot.commits) {
    if (commit.timeMs < turnStartedMs - clockSkewMs) break
    for (const candidate of candidates) {
      const status = commit.files.get(candidate)
      if (!status) continue
      if (commit.isRevert) return false
      if (status === "D") return candidates.some((c) => snapshot.dirty.has(c))
      return !candidates.some((c) => snapshot.deletedWorking.has(c))
    }
  }
  if (candidates.some((c) => snapshot.deletedWorking.has(c))) return false
  return candidates.some((c) => snapshot.dirty.has(c))
}

function computeDiffKept(
  turns: ReadonlyArray<MinedTurn>,
  turnRecordsBySession: ReadonlyMap<string, ReadonlyMap<string, TurnRecord>>,
  gitRunner: ImproveGitRunner,
): NonNullable<ImproveMetrics["quality"]["diffKept"]> | undefined {
  const repoCache = new Map<string, GitRepoSnapshot | undefined>()
  const snapshotFor = (dir: string) => {
    if (!repoCache.has(dir)) repoCache.set(dir, loadGitRepoSnapshot(dir, gitRunner))
    return repoCache.get(dir)
  }

  let kept = 0
  let checked = 0
  const byModel = new Map<string, { harness: string; model: string; kept: number; checked: number }>()

  for (const turn of turns) {
    if (!turn.promptId) continue
    const files = turnRecordsBySession.get(turn.session.id)?.get(turn.promptId)?.files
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

  if (checked === 0) return undefined
  return {
    kept,
    checked,
    byModel: [...byModel.values()].toSorted(
      (a, b) => b.checked - a.checked || b.kept - a.kept || a.harness.localeCompare(b.harness) || a.model.localeCompare(b.model),
    ),
  }
}

function computeImproveMetrics(
  turns: ReadonlyArray<MinedTurn>,
  lostTurnEvents: ReadonlyArray<TurnEvent>,
  turnRecordsBySession: ReadonlyMap<string, ReadonlyMap<string, TurnRecord>>,
  undoneByModel: ReadonlyArray<{ readonly harness: string; readonly model: string; readonly undone: number }> | undefined,
  options: { readonly checkDiffKept: boolean; readonly gitRunner?: ImproveGitRunner },
): ImproveMetrics {
  const usageMap = new Map<string, { harness: string; model: string; turns: number; cost: number }>()
  const addUsage = (harness: string, model: string, cost: number) => {
    const key = `${harness}\0${model}`
    const row = usageMap.get(key) ?? { harness, model, turns: 0, cost: 0 }
    row.turns++
    row.cost += cost
    usageMap.set(key, row)
  }

  let looping = 0
  const reads = new Map<string, { count: number; sessions: Set<string> }>()

  for (const turn of turns) {
    addUsage(turn.harness, turn.model, turn.cost)
    let runLen = 0
    let prevName: string | undefined
    let prevInput: unknown
    let prevSig: string | undefined
    let loops = false

    for (const tool of turn.tools) {
      const input = toolInput(tool)
      if (tool.name === prevName) {
        prevSig ??= JSON.stringify(prevInput)
        const sig = JSON.stringify(input)
        runLen = sig === prevSig ? runLen + 1 : 1
        prevSig = sig
      } else {
        runLen = 1
        prevName = tool.name
        prevSig = undefined
      }
      prevInput = input
      if (runLen >= LOOP_RUN) loops = true

      if (READ_TOOLS.has(tool.name.toLowerCase())) {
        const file = filePathFromInput(input)
        if (file && !isSkillFile(file)) {
          const rel = relativeToDir(file, turn.session.directory)
          const item = reads.get(rel) ?? { count: 0, sessions: new Set<string>() }
          item.count++
          item.sessions.add(turn.session.id)
          reads.set(rel, item)
        }
      }
    }
    if (loops) looping++
  }

  for (const event of lostTurnEvents) {
    addUsage(event.harness, event.model, effectiveEventCost(event))
  }

  const rereadFiles = [...reads]
    .map(([key, item]) => ({ key, count: item.count, sessions: item.sessions.size }))
    .filter((item) => item.count > item.sessions)
    .toSorted((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .slice(0, TOP_REREADS)

  const diffKept = options.checkDiffKept
    ? computeDiffKept(turns, turnRecordsBySession, options.gitRunner ?? defaultGitRunner)
    : undefined

  return {
    usage: [...usageMap.values()].toSorted(
      (a, b) => b.cost - a.cost || b.turns - a.turns || a.harness.localeCompare(b.harness) || a.model.localeCompare(b.model),
    ),
    time: { looping },
    friction: { rereadFiles },
    quality: {
      ...(undoneByModel ? { undoneByModel } : {}),
      ...(diffKept ? { diffKept } : {}),
    },
  }
}
