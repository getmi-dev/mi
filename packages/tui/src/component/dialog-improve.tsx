// Mi: `/improve`, instant local session & PR mining with live-streaming on-demand AI refinement and investigation.
// Defaults to the current session's agent (harness + model) and lets the user pick any connected harness/model
// before refining with AI or launching an interactive investigation session.
import type { ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import { useConfig } from "../config"
import { useClient } from "../context/client"
import { useClipboard } from "../context/clipboard"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useRoute } from "../context/route"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { getScrollAcceleration } from "../util/scroll"
import { useHarnesses } from "./dialog-harness"
import { Spinner } from "./spinner"

const PERIODS = ["7d", "30d", "all"] as const
const PERIOD_NAMES: Record<(typeof PERIODS)[number], string> = { "7d": "7 days", "30d": "30 days", all: "all time" }
const SCOPES = ["project", "developer"] as const

type ImproveProgressPhase =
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

interface ImproveProgressPayload {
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

interface ImproveProposal {
  readonly id: string
  readonly kind: string
  readonly scope: string
  readonly confidence: "measured" | "hypothesis"
  readonly title: string
  readonly summary: string
  readonly evidence: ReadonlyArray<string>
  readonly targetPath: string
  readonly content: string
  readonly impactEstimate?: string
  readonly source?: "heuristic" | "synthesized"
  readonly sessionIds?: ReadonlyArray<string>
}

interface ImproveReport {
  readonly mode?: "deterministic" | "hybrid"
  readonly sessionsAnalyzed: number
  readonly turnsAnalyzed: number
  readonly steeringTurnsAnalyzed?: number
  readonly prCommentsAnalyzed: number
  readonly synthesizedBy?: { readonly harness: string; readonly model?: string }
  readonly synthesisNote?: string
  readonly prSourceNote?: string
  readonly skippedApplied?: number
  readonly proposals: ReadonlyArray<ImproveProposal>
}

interface ImproveResponse {
  readonly report: ImproveReport
  readonly text: string
  readonly markdown: string
}

interface AgentSelection {
  readonly harness: string
  readonly model: string
}

type PickerState =
  | { readonly kind: "select" }
  | { readonly kind: "investigate"; readonly proposalId?: string; readonly title: string }

interface RefineState {
  readonly runId: string
  readonly agentLabel: string
  readonly startedAt: number
  readonly phase: ImproveProgressPhase
  readonly message: string
  readonly reasoning?: string
  readonly output?: string
  readonly detectedTitles: ReadonlyArray<string>
  readonly tool?: string
  readonly chars: number
  readonly tokens?: { readonly input: number; readonly output: number; readonly reasoning?: number }
  readonly detail?: string
  readonly cancelling: boolean
}

const REFINE_STAGES = [
  { id: "mine", label: "mine" },
  { id: "context", label: "context" },
  { id: "connect", label: "connect" },
  { id: "think", label: "think" },
  { id: "draft", label: "draft" },
  { id: "validate", label: "validate" },
] as const

function phaseStageIndex(phase: ImproveProgressPhase): number {
  switch (phase) {
    case "mining":
    case "prs":
      return 0
    case "context":
      return 1
    case "starting":
      return 2
    case "thinking":
      return 3
    case "streaming":
      return 4
    case "validating":
      return 5
    case "done":
      return REFINE_STAGES.length
    default:
      return 0
  }
}

function formatElapsed(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000))
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return `${mins}m ${String(rem).padStart(2, "0")}s`
}

function formatCount(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function formatMetrics(state: RefineState): string {
  const parts: string[] = []
  if (state.tokens) {
    parts.push(`${formatCount(state.tokens.input)} in`)
    parts.push(`${formatCount(state.tokens.output)} out`)
    if (state.tokens.reasoning) parts.push(`${formatCount(state.tokens.reasoning)} think`)
  } else if (state.chars > 0) {
    parts.push(`${formatCount(state.chars)} chars`)
  }
  return parts.join(" · ")
}

function previewTailLines(text: string, maxLines = 4, maxLineLen = 96): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trimEnd()
  if (!normalized) return []
  const chunks: string[] = []
  for (const rawLine of normalized.split("\n")) {
    const trimmed = rawLine.trimEnd()
    if (!trimmed) continue
    if (trimmed.length <= maxLineLen) {
      chunks.push(trimmed)
    } else {
      for (let i = 0; i < trimmed.length; i += maxLineLen) {
        chunks.push(trimmed.slice(i, i + maxLineLen))
      }
    }
  }
  return chunks.slice(-maxLines)
}

function nextRunId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function DialogImproveAgentPicker(props: {
  title: string
  current: AgentSelection | undefined
  showModeToggle?: boolean
  onPick: (choice: AgentSelection & { agent: "build" | "plan" }) => void
  onCancel: () => void
}) {
  const local = useLocal()
  const data = useData()
  const location = useLocation()
  const harnesses = useHarnesses()
  const [agentMode, setAgentMode] = createSignal<"build" | "plan">("build")

  const providers = createMemo(
    () => new Map((data.location.provider.list(location.ref) ?? []).map((item) => [item.id, item])),
  )
  const blockedHarnesses = createMemo(() => {
    const blocked = new Set<string>()
    for (const h of harnesses.list() ?? []) {
      if (h.status === "not-installed" || h.status === "signed-out" || h.status === "error") {
        blocked.add(h.id)
      }
    }
    return blocked
  })
  const models = createMemo(() => data.location.model.list(location.ref) ?? [])
  const sessionModel = createMemo(() => local.model.current())

  const options = createMemo<DialogSelectOption<AgentSelection>[]>(() => {
    const out: DialogSelectOption<AgentSelection>[] = []
    const blocked = blockedHarnesses()
    const seen = new Set<string>()
    const addOption = (
      harness: string,
      modelID: string,
      extra: { title?: string; description?: string; category?: string },
    ) => {
      const key = `${harness}\0${modelID}`
      if (seen.has(key)) return
      seen.add(key)
      const provider = providers().get(harness)
      const model = models().find((m) => m.providerID === harness && m.id === modelID)
      out.push({
        value: { harness, model: modelID },
        title: extra.title ?? model?.name ?? modelID,
        description: extra.description ?? provider?.name ?? harness,
        category: extra.category ?? provider?.name ?? harness,
      })
    }

    // Selected or current session's agent goes first so pressing Enter uses it immediately.
    const preferred =
      props.current ?? (sessionModel() ? { harness: sessionModel()!.providerID, model: sessionModel()!.modelID } : undefined)
    if (preferred) {
      const provider = providers().get(preferred.harness)
      const model = models().find((m) => m.providerID === preferred.harness && m.id === preferred.model)
      const isCurrentSession =
        sessionModel()?.providerID === preferred.harness && sessionModel()?.modelID === preferred.model
      addOption(preferred.harness, preferred.model, {
        title: `${provider?.name ?? preferred.harness} · ${model?.name ?? preferred.model}`,
        description: isCurrentSession ? "Current session agent (default)" : "Selected agent",
        category: "Default",
      })
    }

    const cur = sessionModel()
    if (cur && (!preferred || preferred.harness !== cur.providerID || preferred.model !== cur.modelID)) {
      const provider = providers().get(cur.providerID)
      const model = models().find((m) => m.providerID === cur.providerID && m.id === cur.modelID)
      addOption(cur.providerID, cur.modelID, {
        title: `${provider?.name ?? cur.providerID} · ${model?.name ?? cur.modelID}`,
        description: "Current session agent",
        category: "Default",
      })
    }

    for (const model of models()) {
      if (model.status === "deprecated") continue
      if (blocked.has(model.providerID)) continue
      addOption(model.providerID, model.id, {})
    }
    return out
  })

  return (
    <DialogSelect<AgentSelection>
      title={props.title}
      searchInTitle
      titlePlaceholder={
        props.showModeToggle
          ? `Pick harness/model (Enter for default · mode: ${agentMode()})`
          : "Pick harness/model for /improve"
      }
      options={options()}
      actions={
        props.showModeToggle
          ? [
              {
                command: "improve.agent.mode",
                selection: "none",
                bind: "tab",
                title: () => `mode: ${agentMode()}`,
                group: "secondary",
                onTrigger: () => setAgentMode((cur) => (cur === "build" ? "plan" : "build")),
              },
            ]
          : undefined
      }
      onSelect={(option) => {
        props.onPick({ ...option.value, agent: agentMode() })
      }}
      onCancel={props.onCancel}
    />
  )
}

export function DialogImprove() {
  const client = useClient()
  const clipboard = useClipboard()
  const data = useData()
  const dialog = useDialog()
  const local = useLocal()
  const location = useLocation()
  const route = useRoute()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const config = useConfig().data
  const dimensions = useTerminalDimensions()

  const [period, setPeriod] = createSignal<(typeof PERIODS)[number]>("30d")
  const [scope, setScope] = createSignal<(typeof SCOPES)[number]>("project")
  const [projectOnly, setProjectOnly] = createSignal(true)
  const [includePr, setIncludePr] = createSignal(false)

  const [result, setResult] = createSignal<ImproveResponse | undefined>(undefined)
  const [mining, setMining] = createSignal(true)
  const [miningStatus, setMiningStatus] = createSignal("Mining local sessions…")
  const [miningError, setMiningError] = createSignal<string | undefined>(undefined)

  const [refining, setRefining] = createSignal<RefineState | undefined>(undefined)
  const [refineError, setRefineError] = createSignal<string | undefined>(undefined)
  const [showLiveOutput, setShowLiveOutput] = createSignal(true)
  const [now, setNow] = createSignal(Date.now())

  const [chosenAgent, setChosenAgent] = createSignal<AgentSelection | undefined>(undefined)
  const [picker, setPicker] = createSignal<PickerState | undefined>(undefined)
  const [selected, setSelected] = createSignal(0)
  const [applied, setApplied] = createSignal<Record<string, string>>({})
  const [applying, setApplying] = createSignal(false)
  const [launching, setLaunching] = createSignal(false)
  const [copied, setCopied] = createSignal(false)

  let scroll: ScrollBoxRenderable | undefined
  let activeMiningRunId: string | undefined
  let baselineSeq = 0
  const cancelledRuns = new Set<string>()

  dialog.setSize("xlarge")

  // Active agent defaults to the current session's harness & model unless the user picked another one.
  const activeAgent = createMemo<AgentSelection | undefined>(() => {
    const picked = chosenAgent()
    if (picked) return picked
    const cur = local.model.current()
    return cur ? { harness: cur.providerID, model: cur.modelID } : undefined
  })

  const activeAgentLabel = createMemo(() => {
    const agent = activeAgent()
    if (!agent) return "pick agent"
    const providers = data.location.provider.list(location.ref) ?? []
    const models = data.location.model.list(location.ref) ?? []
    const providerName = providers.find((p) => p.id === agent.harness)?.name ?? agent.harness
    const modelName = models.find((m) => m.providerID === agent.harness && m.id === agent.model)?.name ?? agent.model
    return `${providerName} · ${modelName}`
  })

  const cancelActiveRefine = (silent = false) => {
    const active = refining()
    if (!active) return
    cancelledRuns.add(active.runId)
    setRefining((prev) => (prev && prev.runId === active.runId ? { ...prev, cancelling: true, message: "Cancelling refinement…" } : prev))
    void client.api.rpc
      .call({ rpcID: "mi.host", method: "improve.cancel", input: { runId: active.runId } as never })
      .catch(() => undefined)
      .finally(() => {
        setRefining((prev) => (prev?.runId === active.runId ? undefined : prev))
        if (!silent) {
          toast.show({ variant: "info", message: "Cancelled AI refinement" })
        }
      })
  }

  onMount(() => {
    const onEvent = client.event.on as (type: string, cb: (event: { data?: unknown }) => void) => () => void
    const unsub = onEvent("mi.improve.progress", (event) => {
      const payload = event.data as ImproveProgressPayload | undefined
      if (!payload?.runId) return
      if (refining()?.runId === payload.runId) {
        setRefining((prev) => {
          if (!prev || prev.runId !== payload.runId || prev.cancelling) return prev
          return {
            ...prev,
            phase: payload.phase,
            message: payload.message || prev.message,
            ...(payload.reasoning !== undefined ? { reasoning: payload.reasoning } : {}),
            ...(payload.output !== undefined ? { output: payload.output } : {}),
            detectedTitles: payload.detectedTitles ?? prev.detectedTitles,
            tool: payload.tool,
            chars: payload.chars ?? prev.chars,
            tokens: payload.tokens ?? prev.tokens,
            detail: payload.detail ?? prev.detail,
          }
        })
        return
      }
      if (activeMiningRunId === payload.runId && payload.message) {
        setMiningStatus(payload.message)
      }
    })
    onCleanup(() => {
      unsub()
      cancelActiveRefine(true)
    })
  })

  createEffect(() => {
    if (!refining()) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })

  // Load deterministic baseline whenever filters change (never triggered by AI refinement).
  createEffect(() => {
    const input = {
      period: period(),
      project: projectOnly(),
      includePr: includePr(),
      scope: scope(),
      synthesize: false,
    }
    const seq = ++baselineSeq
    const runId = nextRunId("imp_mine")
    activeMiningRunId = runId
    setMining(true)
    setMiningError(undefined)
    setMiningStatus(
      input.includePr ? "Mining local sessions and recent merged PR review comments…" : "Mining local sessions…",
    )

    void client.api.rpc
      .call({ rpcID: "mi.host", method: "improve.run", input: { ...input, runId } as never })
      .then((response) => {
        if (seq !== baselineSeq) return
        setResult(response.output as ImproveResponse)
        setMining(false)
      })
      .catch((error) => {
        if (seq !== baselineSeq) return
        setMiningError(error instanceof Error ? error.message : String(error))
        setMining(false)
      })
  })

  const proposals = () => result()?.report.proposals ?? []
  const current = () => proposals()[selected()]

  createEffect(() => {
    const count = proposals().length
    if (count === 0) setSelected(0)
    else if (selected() >= count) setSelected(count - 1)
  })

  const resetFilters = () => {
    setCopied(false)
    setRefineError(undefined)
    if (refining()) cancelActiveRefine(true)
  }

  const cyclePeriod = () => {
    resetFilters()
    setPeriod((cur) => PERIODS[(PERIODS.indexOf(cur) + 1) % PERIODS.length]!)
  }

  const cycleScope = () => {
    resetFilters()
    setScope((cur) => SCOPES[(SCOPES.indexOf(cur) + 1) % SCOPES.length]!)
  }

  const toggleProject = () => {
    resetFilters()
    setProjectOnly((cur) => !cur)
  }

  const togglePr = () => {
    resetFilters()
    setIncludePr((cur) => !cur)
  }

  const triggerRefine = () => {
    if (refining() || mining()) return
    const agent = activeAgent()
    if (!agent) {
      setPicker({ kind: "select" })
      return
    }
    const runId = nextRunId("imp_ai")
    const agentLabel = activeAgentLabel()
    const startedAt = Date.now()
    setCopied(false)
    setRefineError(undefined)
    setNow(startedAt)
    setRefining({
      runId,
      agentLabel,
      startedAt,
      phase: "mining",
      message: `Starting refinement with ${agentLabel}…`,
      detectedTitles: [],
      chars: 0,
      cancelling: false,
    })

    const seqAtStart = baselineSeq
    void client.api.rpc
      .call({
        rpcID: "mi.host",
        method: "improve.run",
        input: {
          runId,
          period: period(),
          project: projectOnly(),
          includePr: includePr(),
          scope: scope(),
          synthesize: true,
          writer: `${agent.harness}/${agent.model}`,
        } as never,
      })
      .then((response) => {
        if (cancelledRuns.has(runId) || seqAtStart !== baselineSeq) return
        const next = response.output as ImproveResponse
        setResult(next)
        setRefining(undefined)
        const elapsed = formatElapsed(Date.now() - startedAt)
        if (next.report.mode === "hybrid") {
          toast.show({
            variant: "success",
            message: `Refined ${next.report.proposals.length} proposal(s) with ${agentLabel} in ${elapsed}`,
          })
        } else if (next.report.synthesisNote) {
          toast.show({
            variant: "info",
            message: next.report.synthesisNote,
          })
        }
      })
      .catch((error) => {
        if (cancelledRuns.has(runId) || seqAtStart !== baselineSeq) return
        setRefining(undefined)
        const msg = error instanceof Error ? error.message : String(error)
        setRefineError(msg)
      })
      .finally(() => {
        cancelledRuns.delete(runId)
      })
  }

  const copyMarkdown = () => {
    const markdown = result()?.markdown
    if (!markdown) return
    void clipboard
      .write(markdown)
      .then(() => setCopied(true))
      .catch(toast.error)
  }

  const applySelected = async () => {
    const proposal = current()
    if (!proposal || applying()) return
    setApplying(true)
    try {
      const response = await client.api.rpc.call({
        rpcID: "mi.host",
        method: "improve.apply",
        input: { proposal } as never,
      })
      const out = response.output as { path: string; action: string }
      setApplied((prev) => ({ ...prev, [proposal.id]: `${out.action}: ${out.path}` }))
      toast.show({
        variant: "success",
        message: `${out.action === "unchanged" ? "Already applied" : `Applied (${out.action})`}: ${out.path}`,
      })
    } catch (error) {
      toast.error(error)
    } finally {
      setApplying(false)
    }
  }

  const launchInvestigation = (choice: AgentSelection & { agent: "build" | "plan" }, proposalId?: string) => {
    if (launching()) return
    setChosenAgent({ harness: choice.harness, model: choice.model })
    setLaunching(true)
    const snapshot = result()?.report
    cancelActiveRefine(true)
    dialog.clear()
    void client.api.rpc
      .call({
        rpcID: "mi.host",
        method: "improve.investigate",
        input: {
          period: period(),
          projectOnly: projectOnly(),
          includePr: includePr(),
          scope: scope(),
          ...(proposalId ? { proposalId } : {}),
          ...(snapshot ? { report: snapshot } : {}),
          harness: choice.harness,
          model: choice.model,
          agent: choice.agent,
        } as never,
      })
      .then((response) => {
        const out = response.output as { sessionID: string; harness: string; model: string }
        toast.show({
          variant: "success",
          message: `Started investigation on ${out.harness}/${out.model}`,
        })
        route.navigate({ type: "session", sessionID: out.sessionID })
      })
      .catch(toast.error)
      .finally(() => setLaunching(false))
  }

  const openInvestigatePicker = (proposalId?: string) => {
    if (launching()) return
    const targetProposal = proposalId ? proposals().find((p) => p.id === proposalId) : undefined
    setPicker({
      kind: "investigate",
      ...(proposalId ? { proposalId } : {}),
      title: targetProposal ? `Investigate "${targetProposal.title}"` : "Investigate all findings",
    })
  }

  const closeDialog = () => {
    cancelActiveRefine(true)
    dialog.clear()
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: picker()
      ? []
      : [
          { bind: "escape", title: "Close", group: "Dialog", run: closeDialog },
          { bind: "tab", title: "Next period", group: "Dialog", run: cyclePeriod },
          { bind: "s", title: "Cycle scope", group: "Dialog", run: cycleScope },
          { bind: "p", title: "This project or all", group: "Dialog", run: toggleProject },
          { bind: "r", title: "Toggle PR reviews", group: "Dialog", run: togglePr },
          { bind: "m", title: "Pick agent", group: "Dialog", run: () => setPicker({ kind: "select" }) },
          { bind: "w", title: "Refine with AI", group: "Dialog", run: triggerRefine },
          { bind: "x", title: "Cancel AI refinement", group: "Dialog", run: () => cancelActiveRefine(false) },
          {
            bind: "o",
            title: "Toggle live output",
            group: "Dialog",
            run: () => setShowLiveOutput((cur) => !cur),
          },
          { bind: "e", title: "Investigate with agent", group: "Dialog", run: () => openInvestigatePicker(current()?.id) },
          {
            bind: "shift+e",
            title: "Investigate all with agent",
            group: "Dialog",
            run: () => openInvestigatePicker(undefined),
          },
          { bind: "a", title: "Apply selected", group: "Dialog", run: () => void applySelected() },
          { bind: "return", title: "Apply selected", group: "Dialog", run: () => void applySelected() },
          { bind: "c", title: "Copy Markdown", group: "Dialog", run: copyMarkdown },
        ],
  }))

  useKeyboard((event) => {
    if (picker()) return
    const count = proposals().length
    if (event.name === "up" || event.name === "k") {
      if (count > 0) setSelected((idx) => (idx - 1 + count) % count)
      return
    }
    if (event.name === "down" || event.name === "j") {
      if (count > 0) setSelected((idx) => (idx + 1) % count)
      return
    }
    if (event.name === "pageup") return scroll?.scrollBy(-12)
    if (event.name === "pagedown") return scroll?.scrollBy(12)
  })

  const actions = () => {
    const active = refining()
    if (active) {
      return [
        {
          title: active.cancelling ? "cancelling…" : "cancel",
          key: "x",
          color: theme.text.feedback.warning.base,
          onTrigger: () => cancelActiveRefine(false),
        },
        {
          title: showLiveOutput() ? "hide output" : "show output",
          key: "o",
          onTrigger: () => setShowLiveOutput((cur) => !cur),
        },
        {
          title: launching() ? "launching…" : current() ? "investigate" : "investigate all",
          key: "e",
          onTrigger: () => openInvestigatePicker(current()?.id),
        },
        ...(current()
          ? [
              {
                title: applying() ? "applying…" : "apply",
                key: "a",
                color: theme.text.feedback.success.base,
                onTrigger: () => void applySelected(),
              },
            ]
          : []),
        copied()
          ? { title: "✓ copied", color: theme.text.feedback.success.base, onTrigger: copyMarkdown }
          : { title: "copy md", key: "c", onTrigger: copyMarkdown },
      ]
    }
    return [
      { title: PERIOD_NAMES[period()], key: "tab", onTrigger: cyclePeriod },
      { title: `scope: ${scope()}`, key: "s", onTrigger: cycleScope },
      { title: projectOnly() ? "this project" : "all projects", key: "p", onTrigger: toggleProject },
      { title: includePr() ? "PRs: on" : "PRs: off", key: "r", onTrigger: togglePr },
      { title: "agent", key: "m", onTrigger: () => setPicker({ kind: "select" }) },
      { title: "refine AI", key: "w", onTrigger: triggerRefine },
      {
        title: launching() ? "launching…" : current() ? "investigate" : "investigate all",
        key: "e",
        onTrigger: () => openInvestigatePicker(current()?.id),
      },
      ...(current()
        ? [
            {
              title: applying() ? "applying…" : "apply",
              key: "a",
              color: theme.text.feedback.success.base,
              onTrigger: () => void applySelected(),
            },
          ]
        : []),
      copied()
        ? { title: "✓ copied", color: theme.text.feedback.success.base, onTrigger: copyMarkdown }
        : { title: "copy md", key: "c", onTrigger: copyMarkdown },
    ]
  }

  const headerTitle = () => {
    const active = refining()
    if (active) return `Improve (Refining · ${active.agentLabel})`
    const report = result()?.report
    if (report?.mode === "hybrid" && report.synthesizedBy) {
      const by = `${report.synthesizedBy.harness}${report.synthesizedBy.model ? `/${report.synthesizedBy.model}` : ""}`
      return `Improve (Refined · ${by})`
    }
    return "Improve (Local Session & PR Mining)"
  }

  const scrollMaxHeight = () => {
    const available = Math.floor(dimensions().height * 0.75)
    if (!refining()) return Math.max(6, Math.min(26, available - 11))
    return showLiveOutput()
      ? Math.max(4, Math.min(18, available - 20))
      : Math.max(6, Math.min(22, available - 15))
  }

  return (
    <Switch>
      <Match when={picker()}>
        {(state) => (
          <DialogImproveAgentPicker
            title={
              state().kind === "select"
                ? "Pick default agent for /improve"
                : (state() as Extract<PickerState, { kind: "investigate" }>).title
            }
            current={activeAgent()}
            showModeToggle={state().kind === "investigate"}
            onCancel={() => setPicker(undefined)}
            onPick={(choice) => {
              const currentState = state()
              setPicker(undefined)
              if (currentState.kind === "select") {
                setChosenAgent({ harness: choice.harness, model: choice.model })
                return
              }
              launchInvestigation(choice, currentState.proposalId)
            }}
          />
        )}
      </Match>
      <Match when={true}>
        <DialogLayout
          header={<DialogHeader title={headerTitle()} onClose={closeDialog} />}
          footer={{ actions: { primary: actions() } }}
        >
          <box flexDirection="column" gap={1}>
            {/* Live AI refinement progress & streaming output panel (keeps proposals visible below). */}
            <Show when={refining()}>
              {(active) => {
                const elapsed = () => formatElapsed(now() - active().startedAt)
                const metrics = () => formatMetrics(active())
                const stageIdx = () => phaseStageIndex(active().phase)
                const streamKind = () =>
                  active().output
                    ? ("output" as const)
                    : active().reasoning
                      ? ("reasoning" as const)
                      : undefined
                const previewLines = () => {
                  const text = streamKind() === "output" ? active().output : active().reasoning
                  return text ? previewTailLines(text, active().detectedTitles.length > 0 ? 2 : 3) : []
                }

                return (
                  <box
                    flexDirection="column"
                    gap={0}
                    border={["left"]}
                    borderColor={theme.text.feedback.info.base}
                    paddingLeft={1}
                    paddingRight={1}
                  >
                    <box flexDirection="row" justifyContent="space-between" gap={2}>
                      <Spinner color={theme.text.feedback.info.base}>{active().message}</Spinner>
                      <text fg={theme.text.muted} flexShrink={0}>
                        {metrics() ? `${elapsed()} · ${metrics()}` : elapsed()}
                      </text>
                    </box>

                    <box flexDirection="row" gap={1}>
                      <For each={REFINE_STAGES}>
                        {(stage, index) => {
                          const done = () => index() < stageIdx()
                          const currentStage = () => index() === stageIdx()
                          const color = () =>
                            done()
                              ? theme.text.feedback.success.base
                              : currentStage()
                                ? theme.text.feedback.info.base
                                : theme.text.muted
                          const glyph = () => (done() ? "✓" : currentStage() ? "●" : "○")
                          return (
                            <>
                              <Show when={index() > 0}>
                                <text fg={theme.text.muted}>→</text>
                              </Show>
                              <text fg={color()}>{`${glyph()} ${stage.label}`}</text>
                            </>
                          )
                        }}
                      </For>
                    </box>

                    <Show when={active().detail}>
                      {(detail) => (
                        <text fg={theme.text.feedback.warning.base} wrapMode="word">
                          {`Note: ${detail()}`}
                        </text>
                      )}
                    </Show>

                    <Show when={showLiveOutput()}>
                      <Show when={active().detectedTitles.length > 0}>
                        <box flexDirection="column">
                          <text fg={theme.text.feedback.success.base}>
                            {`Drafted so far (${active().detectedTitles.length}):`}
                          </text>
                          <For each={active().detectedTitles.slice(-3)}>
                            {(title) => (
                              <text fg={theme.text.base} wrapMode="word">
                                {`  + ${title}`}
                              </text>
                            )}
                          </For>
                        </box>
                      </Show>

                      <Show
                        when={previewLines().length > 0}
                        fallback={
                          <text fg={theme.text.muted} wrapMode="word">
                            {active().tool
                              ? `Tool: ${active().tool}`
                              : `Waiting for stream from ${active().agentLabel}… ([o] toggle output · [x] cancel)`}
                          </text>
                        }
                      >
                        <box flexDirection="column">
                          <text fg={theme.text.muted}>
                            {streamKind() === "reasoning" ? "Thinking:" : "Live stream:"}
                          </text>
                          <For each={previewLines()}>
                            {(line) => (
                              <text fg={theme.text.muted} wrapMode="none">
                                {`  │ ${line}`}
                              </text>
                            )}
                          </For>
                        </box>
                      </Show>
                    </Show>
                  </box>
                )
              }}
            </Show>

            <Show when={refineError()}>
              {(err) => (
                <text fg={theme.text.feedback.error.base} wrapMode="word">
                  {`AI refinement failed: ${err()} (showing deterministic findings · [w] retry · [m] change agent)`}
                </text>
              )}
            </Show>

            <Show when={mining() && result()}>
              <Spinner color={theme.text.muted}>{miningStatus()}</Spinner>
            </Show>

            <Show
              when={result()}
              fallback={
                <Show
                  when={miningError()}
                  fallback={<Spinner color={theme.text.muted}>{miningStatus()}</Spinner>}
                >
                  {(err) => (
                    <text fg={theme.text.feedback.error.base} wrapMode="word">
                      {`Improve failed: ${err()}`}
                    </text>
                  )}
                </Show>
              }
            >
              {(data) => (
                <box flexDirection="column" gap={1}>
                  <text fg={theme.text.muted} wrapMode="word">
                    {refining()
                      ? `Showing current findings while ${refining()!.agentLabel} refines…  ·  ${data().report.sessionsAnalyzed} sessions, ${data().report.turnsAnalyzed} turns → ${proposals().length} proposal(s).`
                      : `Agent: ${activeAgentLabel()} ([m] change)  ·  Analyzed ${data().report.sessionsAnalyzed} sessions, ${data().report.turnsAnalyzed} turns${(data().report.steeringTurnsAnalyzed ?? 0) > 0 ? `, ${data().report.steeringTurnsAnalyzed} steering signals` : ""}${data().report.prCommentsAnalyzed > 0 ? `, ${data().report.prCommentsAnalyzed} human PR comments` : ""} → ${proposals().length} proposal(s)${data().report.skippedApplied ? ` (${data().report.skippedApplied} already applied hidden)` : ""}.`}
                    {!refining() && data().report.synthesisNote ? ` ${data().report.synthesisNote}` : ""}
                    {!refining() && data().report.prSourceNote ? ` ${data().report.prSourceNote}` : ""}
                  </text>
                  <Show
                    when={proposals().length > 0}
                    fallback={
                      <text fg={theme.text.muted} wrapMode="word">
                        No new high-confidence improvements detected for this window. Press [e] to investigate with{" "}
                        {activeAgentLabel()}, [m] to switch agent, [tab] for a wider period, [p] for all projects, or
                        [r] to include merged PR reviews.
                      </text>
                    }
                  >
                    <scrollbox
                      ref={(element: ScrollBoxRenderable) => (scroll = element)}
                      maxHeight={scrollMaxHeight()}
                      contentOptions={{ minHeight: 0 }}
                      scrollbarOptions={{ visible: false }}
                      scrollAcceleration={getScrollAcceleration(config)}
                    >
                      <box flexDirection="column" gap={1}>
                        <For each={proposals()}>
                          {(proposal, index) => {
                            const isSelected = () => index() === selected()
                            const status = () => applied()[proposal.id]
                            return (
                              <box
                                flexDirection="column"
                                paddingLeft={1}
                                paddingRight={1}
                                backgroundColor={isSelected() ? theme.background.selection : undefined}
                              >
                                <text fg={isSelected() ? theme.text.selection : theme.text.base} wrapMode="word">
                                  {`${isSelected() ? "▸ " : "  "}[${proposal.kind}] ${proposal.title}  (${proposal.confidence} · ${proposal.scope}${proposal.source === "synthesized" ? " · AI" : ""})`}
                                  {status() ? `  ✓ ${status()}` : ""}
                                </text>
                                <text fg={theme.text.muted} wrapMode="word">
                                  {`    Target: ${proposal.targetPath}${proposal.impactEstimate ? ` · ${proposal.impactEstimate}` : ""}`}
                                </text>
                                <Show when={isSelected()}>
                                  <text fg={theme.text.base} wrapMode="word">
                                    {`    ${proposal.summary}`}
                                  </text>
                                  <For each={proposal.evidence}>
                                    {(item) => (
                                      <text fg={theme.text.muted} wrapMode="word">
                                        {`    • ${item}`}
                                      </text>
                                    )}
                                  </For>
                                  <text fg={theme.text.muted} wrapMode="none">
                                    {proposal.content
                                      .split("\n")
                                      .slice(0, 8)
                                      .map((line) => `    │ ${line}`)
                                      .join("\n")}
                                  </text>
                                </Show>
                              </box>
                            )
                          }}
                        </For>
                      </box>
                    </scrollbox>
                  </Show>
                </box>
              )}
            </Show>

            <text fg={theme.text.muted}>
              {refining()
                ? `Refining in background: [x] cancel, [o] ${showLiveOutput() ? "hide" : "show"} live output, [↑/↓] browse current findings.`
                : `On-demand AI: [a] apply, [w] refine with ${activeAgentLabel()}, [e]/[E] pick agent & investigate, [m] change agent.`}
            </text>
          </box>
        </DialogLayout>
      </Match>
    </Switch>
  )
}
