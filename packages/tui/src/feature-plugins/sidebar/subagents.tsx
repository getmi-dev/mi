import type { SessionInfo } from "@opencode/client"
import { Plugin } from "@opencode/plugin/tui"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { createMemo, createSignal, For, Show } from "solid-js"
import { useRoute } from "../../context/route"
import { Locale } from "../../util/locale"
import { sessionCustomAgent, sessionFamily } from "../../util/session"
import { useSidebarWidth } from "../../util/sidebar"
import { stringWidth } from "../../util/string-width"

const MAX_VISIBLE = 5

type SubagentRow = {
  readonly sessionID: string
  readonly label: string
  readonly status: "running" | "interrupted" | "done"
  readonly current: boolean
}

export function SidebarSubagents(props: {
  context: Plugin.Context
  sessionID: string
  onOpen?: (sessionID: string) => void
}) {
  const theme = props.context.theme
  const width = useSidebarWidth()
  const route = props.onOpen ? undefined : useRoute()
  const navigate = (sessionID: string) => {
    if (props.onOpen) return props.onOpen(sessionID)
    route?.navigate({ type: "session", sessionID })
  }
  const [hovered, setHovered] = createSignal<string>()

  const entries = createMemo<SubagentRow[]>(() => {
    const family = sessionFamily<SessionInfo>(props.context.data.session.list(), props.sessionID)
    const rows = family.map(({ session }): SubagentRow => {
      const title = withTimestampedFallback(session)
      const agentMatch = title.match(/@(\w+) subagent/)
      const customAgent = sessionCustomAgent(session)
      const label = customAgent
        ? customAgent
        : session.agent
          ? session.agent
          : agentMatch
            ? agentMatch[1]!
            : title
      const raw = props.context.data.session.status(session.id)
      const status: SubagentRow["status"] =
        raw === "running"
          ? "running"
          : session.outcome === "interrupted"
            ? "interrupted"
            : "done"
      return {
        sessionID: session.id,
        label,
        status,
        current: session.id === props.sessionID,
      }
    })
    // Show running subagents first, then most recent completed ones.
    return rows.toSorted((a, b) => Number(b.status === "running") - Number(a.status === "running"))
  })

  const visible = createMemo(() => entries().slice(0, MAX_VISIBLE))
  const overflow = createMemo(() => Math.max(0, entries().length - MAX_VISIBLE))
  const runningCount = createMemo(() => entries().filter((item) => item.status === "running").length)

  const iconColor = (status: SubagentRow["status"], current: boolean) => {
    if (current || status === "running") return theme.hue?.accent?.[200] ?? theme.text.base
    if (status === "interrupted") return theme.text.feedback?.warning?.base ?? theme.text.muted
    return theme.text.feedback?.success?.base ?? theme.text.muted
  }

  const statusColor = (status: SubagentRow["status"]) => {
    if (status === "running") return theme.hue?.accent?.[200] ?? theme.text.base
    if (status === "interrupted") return theme.text.feedback?.warning?.base ?? theme.text.muted
    return theme.text.feedback?.success?.base ?? theme.text.muted
  }

  return (
    <Show when={entries().length > 0}>
      <box flexDirection="column">
        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={theme.text.muted} flexShrink={0}>
            SUBAGENTS
          </text>
          <text
            fg={runningCount() > 0 ? (theme.hue?.accent?.[200] ?? theme.text.base) : theme.text.muted}
            flexShrink={0}
            wrapMode="none"
          >
            {runningCount() > 0 ? `${runningCount()} live` : `${entries().length}`}
          </text>
        </box>
        <For each={visible()}>
          {(entry) => {
            const badge = entry.status === "running" ? "live" : entry.status === "interrupted" ? "stopped" : "done"
            const labelWidth = () => Math.max(4, width() - 2 - stringWidth(badge) - 1)
            const isHovered = () => hovered() === entry.sessionID
            return (
              <box
                flexDirection="row"
                justifyContent="space-between"
                gap={1}
                backgroundColor={isHovered() ? theme.background?.raised?.high : undefined}
                onMouseOver={() => setHovered(entry.sessionID)}
                onMouseOut={() => setHovered((current) => (current === entry.sessionID ? undefined : current))}
                onMouseUp={() => navigate(entry.sessionID)}
              >
                <text wrapMode="none">
                  <span style={{ fg: iconColor(entry.status, entry.current) }}>◆ </span>
                  <span style={{ fg: isHovered() || entry.current ? theme.text.base : theme.text.muted }}>
                    {Locale.truncateWidth(entry.label, labelWidth())}
                  </span>
                </text>
                <text fg={statusColor(entry.status)} flexShrink={0} wrapMode="none">
                  {badge}
                </text>
              </box>
            )
          }}
        </For>
        <Show when={overflow() > 0}>
          <text
            fg={theme.text.muted}
            onMouseUp={() => props.context.keymap?.dispatch("session.child.first")}
          >
            +{overflow()} more
          </text>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "mi.sidebar.subagents",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <SidebarSubagents context={context} sessionID={props.sessionID} />,
    })
  },
})
