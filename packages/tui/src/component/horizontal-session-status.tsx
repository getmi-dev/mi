import type { SessionInfo } from "@opencode/client"
import { createMemo, For, Show } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { useLocal } from "../context/local"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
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
  readonly color: "base" | "muted" | "accent" | "warning" | "error" | "diff"
  readonly additions?: number
  readonly deletions?: number
  readonly onClick?: () => void
}

const SEPARATOR = " · "
const SEPARATOR_WIDTH = stringWidth(SEPARATOR)

/** Select highest-priority status segments that fit within `maxWidth` (including outer 1-cell padding). */
export function fitStatusSegments(segments: readonly StatusSegment[], maxWidth: number): {
  items: StatusSegment[]
  width: number
} {
  if (segments.length === 0 || maxWidth < 4) return { items: [], width: 0 }
  const budget = maxWidth - 2 // 1 cell left, 1 cell right padding
  const items: StatusSegment[] = []
  let used = 0
  for (const segment of segments) {
    const extra = items.length > 0 ? SEPARATOR_WIDTH + segment.width : segment.width
    if (used + extra > budget) continue
    items.push(segment)
    used += extra
  }
  return items.length > 0 ? { items, width: used + 2 } : { items: [], width: 0 }
}

/** Reactive hook computing compact session status segments for the one-line status bar. */
export function useHorizontalSessionStatus(sessionID: () => string | undefined, maxWidth: () => number) {
  const data = useData()
  const client = useClient()
  const local = useLocal()
  const limits = useUsageLimits()
  const keymap = Keymap.use()
  const dialog = useDialog()
  const diffs = useSessionDiffSummary(client.api, data, sessionID)

  const segments = createMemo<StatusSegment[]>(() => {
    const id = sessionID()
    if (!id) return []
    const session = data.session.get(id)
    if (!session) return []
    const messages = data.session.message.list(id)
    const result: StatusSegment[] = []

    // 1. Context tokens + %
    const usage = contextUsage(messages, data.location.model.list(session.location), session.revert?.messageID)
    if (usage) {
      const text = usage.percent !== undefined ? `${Locale.number(usage.tokens)} ${usage.percent}%` : Locale.number(usage.tokens)
      const color =
        usage.percent !== undefined && usage.percent >= 90
          ? "error"
          : usage.percent !== undefined && usage.percent >= 75
            ? "warning"
            : "muted"
      result.push({ id: "context", text, width: stringWidth(text), color })
    }

    // 2. Subagents (live highlighted in accent, finished/total shown muted; click opens subagent picker)
    const family = sessionFamily<SessionInfo>(data.session.list(), id)
    if (family.length > 0) {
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

    // 3. Modified files delta (click opens modified files modal)
    const diff = diffs()
    if (diff.files.length > 0) {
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

    // 4. Todos (open count ☐N, or ✓N when all done; click opens todo modal)
    const todos = sessionTodos(messages, session.revert?.messageID)
    if (todos.length > 0) {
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

    // 5. Cost
    const cost = data.session.cost(id)
    if (cost > 0) {
      const text = money.format(cost)
      result.push({ id: "cost", text, width: stringWidth(text), color: "muted" })
    }

    // 6. Binding plan limit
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

    return result
  })

  return createMemo(() => fitStatusSegments(segments(), maxWidth()))
}

export function HorizontalSessionStatus(props: {
  items: readonly StatusSegment[]
  width: number
  backgroundColor?: ReturnType<typeof useTheme>["background"]["base"]
}) {
  const theme = useTheme()
  const resolveColor = (color: StatusSegment["color"]) => {
    if (color === "accent") return theme.hue.accent[200]
    if (color === "warning") return theme.text.feedback.warning.base
    if (color === "error") return theme.text.feedback.error.base
    if (color === "base") return theme.text.base
    return theme.text.muted
  }

  return (
    <Show when={props.items.length > 0 && props.width > 0}>
      <box
        height={1}
        width={props.width}
        flexShrink={0}
        flexDirection="row"
        alignItems="center"
        paddingLeft={1}
        paddingRight={1}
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
              <Show
                when={item.color === "diff" && ((item.additions ?? 0) > 0 || (item.deletions ?? 0) > 0)}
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
              </Show>
            </>
          )}
        </For>
      </box>
    </Show>
  )
}

/** Minimal one-line session status bar placed at the top or bottom edge of the terminal. */
export function SessionStatusBar(props: { sessionID: string; width: number }) {
  const data = useData()
  const theme = useTheme()
  const session = createMemo(() => data.session.get(props.sessionID))
  const status = useHorizontalSessionStatus(
    () => props.sessionID,
    () => props.width,
  )
  const workspace = createMemo(() => {
    const current = session()
    if (!current) return
    const leftBudget = props.width - status().width - 2
    if (leftBudget < 6) return
    const branch = data.location.vcs.info(current.location)?.branch?.current
    return formatWorkspaceFooter(current.location.directory, branch, leftBudget)
  })

  return (
    <Show when={session() && (workspace() || status().items.length > 0)}>
      <box
        id="session.status.bar"
        height={1}
        width={props.width}
        flexShrink={0}
        flexDirection="row"
        alignItems="center"
        justifyContent="space-between"
        backgroundColor={theme.background.raised.base}
      >
        <box flexDirection="row" flexShrink={1} minWidth={0} paddingLeft={1}>
          <Show when={workspace()}>
            {(ws) => (
              <text fg={theme.text.muted} selectable={false} wrapMode="none">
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
          backgroundColor={theme.background.raised.base}
        />
      </box>
    </Show>
  )
}
