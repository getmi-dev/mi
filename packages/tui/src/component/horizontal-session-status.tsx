import type { SessionInfo } from "../client"
import { TextAttributes, type BoxRenderable, type RGBA } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createContext, createMemo, createSignal, For, Match, Show, Switch, useContext, type Accessor, type JSX } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useInteractivity } from "../context/interactivity"
import { Keymap } from "../context/keymap"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useTuiApp } from "../context/runtime"
import { useTheme } from "../context/theme"
import { useStyle } from "../style/context"
import { useDialog } from "../ui/dialog"
import { useWorkingDirectoryActions } from "../ui/working-directory-actions"
import { Locale } from "../util/locale"
import { contextUsage, sessionFamily } from "../util/session"
import { formatWorkspaceFooter, useSessionDiffSummary } from "../util/sidebar"
import { stringWidth } from "../util/string-width"
import { sessionTodos } from "../util/todo"
import { formatLeft, usageLevel } from "../util/usage-limits"
import { DialogFiles } from "./dialog-files"
import { DialogTodo } from "./dialog-todo"
import { useUsageLimits } from "./usage"

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

export type StatusSegment = {
  readonly id: string
  readonly text: string
  readonly width: number
  readonly color: "base" | "muted" | "accent" | "warning" | "error" | "diff" | "shortcut"
  readonly shortcutKey?: string
  readonly shortcutLabel?: string
  readonly additions?: number
  readonly deletions?: number
  readonly onClick?: () => void
}

const StatusBarEdgeContext = createContext<Accessor<"top" | "bottom">>(() => "bottom" as const)

export const StatusBarEdgeProvider = StatusBarEdgeContext.Provider

export function useStatusBarEdge() {
  return useContext(StatusBarEdgeContext)
}

const SEPARATOR = " · "
const SEPARATOR_WIDTH = stringWidth(SEPARATOR)

/** Select highest-priority status segments that fit within `maxWidth` (including horizontal padding). */
export function fitStatusSegments(segments: readonly StatusSegment[], maxWidth: number, padding = 1): {
  items: StatusSegment[]
  width: number
} {
  const pad = padding * 2
  if (segments.length === 0 || maxWidth < pad + 2) return { items: [], width: 0 }
  const budget = maxWidth - pad
  const items: StatusSegment[] = []
  let used = 0
  for (const segment of segments) {
    const extra = items.length > 0 ? SEPARATOR_WIDTH + segment.width : segment.width
    if (used + extra > budget) continue
    items.push(segment)
    used += extra
  }
  return items.length > 0 ? { items, width: used + pad } : { items: [], width: 0 }
}

function buildPromptHintSegments(
  shortcuts: ReturnType<typeof Keymap.useShortcuts>,
  agentID: string | undefined,
  includeModeHint: boolean,
): StatusSegment[] {
  const result: StatusSegment[] = []
  if (includeModeHint) {
    const modeKey = shortcuts.list("mode.cycle")[0]
    if (modeKey) {
      const modeLabel = agentID === "plan" ? "build" : "plan"
      const text = `${modeKey} ${modeLabel}`
      result.push({
        id: "mode-hint",
        text,
        width: stringWidth(text),
        color: "shortcut",
        shortcutKey: modeKey,
        shortcutLabel: modeLabel,
      })
    }
  }
  const paletteKey = shortcuts.list("command.palette.show")[0]
  if (paletteKey) {
    const text = `${paletteKey} commands`
    result.push({
      id: "commands-hint",
      text,
      width: stringWidth(text),
      color: "shortcut",
      shortcutKey: paletteKey,
      shortcutLabel: "commands",
    })
  }
  return result
}

/** Reactive hook computing unified one-line status bar segments for both session and home views. */
export function useHorizontalSessionStatus(
  sessionID: () => string | undefined,
  maxWidth: () => number,
  options?: { padding?: number; includeHints?: boolean },
) {
  const padding = options?.padding ?? 1
  const includeHints = options?.includeHints ?? true
  const data = useData()
  const client = useClient()
  const local = useLocal()
  const limits = useUsageLimits()
  const keymap = Keymap.use()
  const shortcuts = Keymap.useShortcuts()
  const dialog = useDialog()
  const style = useStyle().style
  const app = useTuiApp()
  const diffs = useSessionDiffSummary(client.api, data, sessionID)

  const segments = createMemo<StatusSegment[]>(() => {
    const id = sessionID()
    const session = id ? data.session.get(id) : undefined
    const statusItems = style.prompt.status
    const showModel = statusItems.includes("model")
    const showUsage = statusItems.includes("usage")
    const showHints = statusItems.includes("hints")
    const result: StatusSegment[] = []

    // 1. Optional active model (used by presets with hidden prompt metadata, e.g. pi and fx)
    if (showModel) {
      const modelName = local.model.parsed().model
      if (modelName) {
        result.push({ id: "model", text: modelName, width: stringWidth(modelName), color: "muted" })
      }
    }

    let hasSessionMetrics = false

    if (id && session) {
      const messages = data.session.message.list(id)

      // 2. Context tokens + %
      if (showUsage) {
        const usage = contextUsage(messages, data.location.model.list(session.location), session.revert?.messageID)
        if (usage) {
          hasSessionMetrics = true
          const text =
            usage.percent !== undefined ? `${Locale.number(usage.tokens)} ${usage.percent}%` : Locale.number(usage.tokens)
          const color =
            usage.percent !== undefined && usage.percent >= 90
              ? "error"
              : usage.percent !== undefined && usage.percent >= 75
                ? "warning"
                : "muted"
          result.push({ id: "context", text, width: stringWidth(text), color })
        }
      }

      // 3. Subagents (live highlighted in accent, finished/total shown muted; click opens subagent picker)
      const family = sessionFamily<SessionInfo>(data.session.list(), id)
      if (family.length > 0) {
        hasSessionMetrics = true
        const liveSubagents = family.filter(({ session: child }) => data.session.status(child.id) === "running").length
        const text =
          liveSubagents > 0
            ? liveSubagents < family.length
              ? `◆${liveSubagents}/${family.length}`
              : `◆${liveSubagents}`
            : `◆${family.length}`
        result.push({
          id: "subagents",
          text,
          width: stringWidth(text),
          color: liveSubagents > 0 ? "accent" : "muted",
          onClick: () => keymap.dispatch("session.child.first"),
        })
      }

      // 4. Modified files delta (click opens modified files modal)
      const diff = diffs()
      if (diff.files.length > 0) {
        hasSessionMetrics = true
        const parts = [
          diff.additions > 0 ? `+${diff.additions}` : "",
          diff.deletions > 0 ? `-${diff.deletions}` : "",
        ].filter(Boolean)
        const text = parts.length > 0 ? parts.join(" ") : `${diff.files.length}f`
        const files = diff.files
        result.push({
          id: "files",
          text,
          width: stringWidth(text),
          color: "diff",
          additions: diff.additions,
          deletions: diff.deletions,
          onClick: () => dialog.replace(() => <DialogFiles sessionID={id} initial={files} />),
        })
      }

      // 5. Todos (open count ☐N, or ✓N when all done; click opens todo modal)
      const todos = sessionTodos(messages, session.revert?.messageID)
      if (todos.length > 0) {
        hasSessionMetrics = true
        const remainingTodos = todos.filter((item) => item.status === "pending" || item.status === "in_progress").length
        const completedTodos = todos.filter((item) => item.status === "completed").length
        const text =
          remainingTodos > 0
            ? `☐${remainingTodos}`
            : completedTodos === todos.length
              ? `✓${todos.length}`
              : `✓${completedTodos}/${todos.length}`
        result.push({
          id: "todos",
          text,
          width: stringWidth(text),
          color: "muted",
          onClick: () => dialog.replace(() => <DialogTodo sessionID={id} />),
        })
      }

      // 6. Cost
      if (showUsage) {
        const cost = data.session.cost(id)
        if (cost > 0) {
          hasSessionMetrics = true
          const text = money.format(cost)
          result.push({ id: "cost", text, width: stringWidth(text), color: "muted" })
        }
      }
    }

    // 7. Binding plan limit
    if (showUsage) {
      const selected = local.model.current()
      const model = limits
        .models()
        .find((item) => item.providerID === selected?.providerID && item.id === selected?.modelID)
      const modelUsage = model && limits.usage(model)
      if (model && modelUsage && modelUsage.limits[0]) {
        const level = usageLevel(modelUsage, model)
        const text = `${formatLeft(modelUsage.limits[0])} left`
        const color = level === "out" || level === "reached" ? "error" : level === "low" ? "warning" : "muted"
        result.push({ id: "limit", text, width: stringWidth(text), color })
      }
    }

    // 8. Shortcut hints (mode toggle when no session metrics yet, plus command palette)
    if (includeHints && showHints) {
      result.push(...buildPromptHintSegments(shortcuts, local.agent.current()?.id, !hasSessionMetrics))
    }

    // 9. App version on the Home screen when wide enough
    if (!id && app.version && maxWidth() >= 64) {
      result.push({ id: "version", text: app.version, width: stringWidth(app.version), color: "muted" })
    }

    return result
  })

  return createMemo(() => fitStatusSegments(segments(), maxWidth(), padding))
}

export function HorizontalSessionStatus(props: {
  items: readonly StatusSegment[]
  width: number
  padding?: number
  backgroundColor?: RGBA
}) {
  const theme = useTheme()
  const interactive = useInteractivity()
  const resolveColor = (color: StatusSegment["color"]) => {
    if (color === "accent") return theme.hue.accent[200]
    if (color === "warning") return theme.text.feedback.warning.base
    if (color === "error") return theme.text.feedback.error.base
    if (color === "base") return theme.text.base
    return theme.text.muted
  }

  const pad = () => props.padding ?? 1

  return (
    <Show when={props.items.length > 0 && props.width > 0}>
      <box
        height={1}
        width={props.width}
        flexShrink={0}
        flexDirection="row"
        alignItems="center"
        paddingLeft={pad()}
        paddingRight={pad()}
        backgroundColor={props.backgroundColor ?? theme.background.base}
      >
        <For each={props.items}>
          {(item, index) => (
            <>
              <Show when={index() > 0}>
                <text fg={theme.text.faint} selectable={false} wrapMode="none">
                  {SEPARATOR}
                </text>
              </Show>
              <Switch
                fallback={
                  <text
                    fg={resolveColor(item.color)}
                    selectable={false}
                    wrapMode="none"
                    onMouseUp={(event) => {
                      if (!item.onClick) return
                      event.stopPropagation()
                      item.onClick()
                    }}
                  >
                    {item.text}
                  </text>
                }
              >
                <Match when={item.color === "diff" && ((item.additions ?? 0) > 0 || (item.deletions ?? 0) > 0)}>
                  <text
                    selectable={false}
                    wrapMode="none"
                    onMouseUp={(event) => {
                      if (!item.onClick) return
                      event.stopPropagation()
                      item.onClick()
                    }}
                  >
                    <Show when={(item.additions ?? 0) > 0}>
                      <span style={{ fg: theme.diff.text.added }}>+{item.additions}</span>
                    </Show>
                    <Show when={(item.additions ?? 0) > 0 && (item.deletions ?? 0) > 0}> </Show>
                    <Show when={(item.deletions ?? 0) > 0}>
                      <span style={{ fg: theme.diff.text.removed }}>-{item.deletions}</span>
                    </Show>
                  </text>
                </Match>
                <Match when={item.color === "shortcut" && item.shortcutKey}>
                  <text
                    fg={interactive() ? theme.text.base : theme.text.action.primary.disabled}
                    attributes={interactive() ? 0 : TextAttributes.DIM}
                    selectable={false}
                    wrapMode="none"
                  >
                    {item.shortcutKey}{" "}
                    <span style={interactive() ? { fg: theme.text.muted } : {}}>{item.shortcutLabel}</span>
                  </text>
                </Match>
              </Switch>
            </>
          )}
        </For>
      </box>
    </Show>
  )
}

/** Unified one-line status bar placed at the top edge of the terminal when `sidebar.inspector` is `"top"`. */
export function SessionStatusBar(props: { sessionID?: string; width: number }) {
  const data = useData()
  const location = useLocation()
  const theme = useTheme()
  const style = useStyle().style
  const session = createMemo(() => (props.sessionID ? data.session.get(props.sessionID) : undefined))
  const showLocation = () => style.prompt.status.includes("location")
  const currentLocation = createMemo(() => session()?.location ?? location.ref ?? data.location.default())
  const locationActions = useWorkingDirectoryActions({
    directory: () => currentLocation()?.directory,
  })
  const pad = () => Math.min(props.width < 44 ? 1 : 8, style.spacing.transcript_padding)
  const innerWidth = () => Math.max(0, props.width - pad() * 2)
  const status = useHorizontalSessionStatus(
    () => props.sessionID,
    () => (showLocation() && innerWidth() >= 36 ? innerWidth() - 14 : innerWidth()),
    { padding: 0, includeHints: false },
  )
  const workspace = createMemo(() => {
    if (!showLocation()) return
    const loc = currentLocation()
    if (!loc?.directory) return
    const leftBudget = innerWidth() - status().width - (status().items.length > 0 ? 2 : 0)
    if (leftBudget < 6) return
    const branch = data.location.vcs.info(loc)?.branch?.current
    return formatWorkspaceFooter(loc.directory, branch, leftBudget)
  })

  return (
    <Show when={workspace() || status().items.length > 0}>
      <box
        id="session.status.bar"
        height={1}
        width={props.width}
        marginBottom={1}
        paddingLeft={pad()}
        paddingRight={pad()}
        gap={2}
        flexShrink={0}
        flexDirection="row"
        alignItems="center"
        justifyContent="space-between"
        backgroundColor={theme.background.base}
      >
        <box flexDirection="row" flexShrink={1} minWidth={0}>
          <Show when={workspace()}>
            {(ws) => (
              <text
                id="status.bar.location"
                fg={locationActions.hovered() ? theme.text.base : theme.text.muted}
                selectable={false}
                wrapMode="none"
                onMouseOver={locationActions.onMouseOver}
                onMouseOut={locationActions.onMouseOut}
                onMouseUp={locationActions.onMouseUp}
              >
                {ws().name}
                <Show when={ws().branch}>
                  {(branch) => <span style={{ fg: theme.text.faint }}> {branch()}</span>}
                </Show>
              </text>
            )}
          </Show>
        </box>
        <HorizontalSessionStatus
          items={status().items}
          width={status().width}
          padding={0}
          backgroundColor={theme.background.base}
        />
      </box>
    </Show>
  )
}

/**
 * Under-prompt bar shown when `sidebar.inspector` is `"top"`: keeps the working spinner on the left
 * and mode/command hints (`shift+tab plan · ctrl+p commands`, or shell exit hint) on the right.
 */
export function PromptHintsBar(props: {
  sessionID?: string
  running?: boolean
  shell?: boolean
  left?: JSX.Element
  right?: JSX.Element
}) {
  const local = useLocal()
  const shortcuts = Keymap.useShortcuts()
  const theme = useTheme()
  const style = useStyle().style
  const dimensions = useTerminalDimensions()
  const [measured, setMeasured] = createSignal<number>()
  const width = createMemo(() => {
    const w = measured()
    if (w && w > 0) return w
    const inner = Math.max(0, dimensions().width - (dimensions().width < 44 ? 2 : 4))
    return !props.sessionID && style.splash.show && style.splash.align === "center" ? Math.min(75, inner) : inner
  })
  const hints = createMemo(() => {
    if (props.shell || !style.prompt.status.includes("hints")) return { items: [] as StatusSegment[], width: 0 }
    const budget = props.running ? Math.max(0, width() - 26) : width()
    const segments = buildPromptHintSegments(shortcuts, local.agent.current()?.id, true)
    return fitStatusSegments(segments, budget, 0)
  })

  return (
    <Show when={props.running || props.shell || hints().items.length > 0}>
      <box
        width="100%"
        height={1}
        flexShrink={0}
        flexDirection="row"
        alignItems="center"
        justifyContent="space-between"
        gap={2}
        onSizeChange={function (this: BoxRenderable) {
          if (this.width > 0) setMeasured(this.width)
        }}
      >
        <box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0}>
          <Show when={props.running}>{props.left}</Show>
        </box>
        <Show
          when={props.shell}
          fallback={
            <HorizontalSessionStatus
              items={hints().items}
              width={hints().width}
              padding={0}
              backgroundColor={theme.background.base}
            />
          }
        >
          {props.right}
        </Show>
      </box>
    </Show>
  )
}

/**
 * Unified one-line status bar rendered directly beneath the prompt when `sidebar.inspector` is `"bottom"` (default),
 * aligned flush with the prompt box on a transparent background and sharing the row with the running spinner.
 */
export function PromptStatusBar(props: {
  sessionID?: string
  running?: boolean
  shell?: boolean
  left?: JSX.Element
  right?: JSX.Element
}) {
  const data = useData()
  const location = useLocation()
  const theme = useTheme()
  const style = useStyle().style
  const dimensions = useTerminalDimensions()
  const [measured, setMeasured] = createSignal<number>()
  const width = createMemo(() => {
    const w = measured()
    if (w && w > 0) return w
    const inner = Math.max(0, dimensions().width - (dimensions().width < 44 ? 2 : 4))
    return !props.sessionID && style.splash.show && style.splash.align === "center" ? Math.min(75, inner) : inner
  })
  const session = createMemo(() => (props.sessionID ? data.session.get(props.sessionID) : undefined))
  const showLocation = () => !props.running && style.prompt.status.includes("location")
  const currentLocation = createMemo(() => session()?.location ?? location.ref ?? data.location.default())
  const locationActions = useWorkingDirectoryActions({
    directory: () => currentLocation()?.directory,
  })
  const status = useHorizontalSessionStatus(
    () => props.sessionID,
    () => {
      const total = width()
      if (props.running) return Math.max(0, total - 26)
      return showLocation() && total >= 36 ? total - 14 : total
    },
    { padding: 0, includeHints: true },
  )
  const workspace = createMemo(() => {
    if (!showLocation()) return
    const loc = currentLocation()
    if (!loc?.directory) return
    const rightWidth = props.shell ? 20 : status().width
    const leftBudget = width() - rightWidth - 2
    if (leftBudget < 6) return
    const branch = data.location.vcs.info(loc)?.branch?.current
    return formatWorkspaceFooter(loc.directory, branch, leftBudget)
  })

  return (
    <box
      id="session.status.bar"
      width="100%"
      height={1}
      flexShrink={0}
      flexDirection="row"
      alignItems="center"
      justifyContent="space-between"
      gap={2}
      onSizeChange={function (this: BoxRenderable) {
        if (this.width > 0) setMeasured(this.width)
      }}
    >
      <box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={0}>
        <Show
          when={props.running}
          fallback={
            <Show when={workspace()}>
              {(ws) => (
                <text
                  id="status.bar.location"
                  fg={locationActions.hovered() ? theme.text.base : theme.text.muted}
                  selectable={false}
                  wrapMode="none"
                  onMouseOver={locationActions.onMouseOver}
                  onMouseOut={locationActions.onMouseOut}
                  onMouseUp={locationActions.onMouseUp}
                >
                  {ws().name}
                  <Show when={ws().branch}>
                    {(branch) => <span style={{ fg: theme.text.faint }}> {branch()}</span>}
                  </Show>
                </text>
              )}
            </Show>
          }
        >
          {props.left}
        </Show>
      </box>
      <Show
        when={props.shell}
        fallback={
          <HorizontalSessionStatus
            items={status().items}
            width={status().width}
            padding={0}
            backgroundColor={theme.background.base}
          />
        }
      >
        {props.right}
      </Show>
    </box>
  )
}
