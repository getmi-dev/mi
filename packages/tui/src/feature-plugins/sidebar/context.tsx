import { Plugin } from "@opencode/plugin/tui"
import { createMemo, Show } from "solid-js"
import { Locale } from "../../util/locale"
import { contextUsage } from "../../util/session"
import { progressBar, useSidebarWidth } from "../../util/sidebar"

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

export function SidebarContext(props: { context: Plugin.Context; sessionID: string }) {
  const theme = props.context.theme
  const width = useSidebarWidth()
  const msg = createMemo(() => props.context.data.session.message.list(props.sessionID))
  const session = createMemo(() => props.context.data.session.get(props.sessionID))
  const cost = createMemo(() => props.context.data.session.cost(props.sessionID))

  const state = createMemo(() =>
    contextUsage(msg(), props.context.data.location.model.list(session()?.location), session()?.revert?.messageID),
  )

  const costText = createMemo(() => (cost() > 0 ? money.format(cost()) : undefined))
  const tokenText = createMemo(() => {
    const value = state()
    return value ? Locale.number(value.tokens) : undefined
  })
  const barColor = createMemo(() => {
    const pct = state()?.percent
    if (pct === undefined) return theme.text.base
    if (pct >= 90) return theme.text.feedback?.error?.base ?? theme.text.base
    if (pct >= 75) return theme.text.feedback?.warning?.base ?? theme.text.base
    return theme.hue?.accent?.[200] ?? theme.text.base
  })
  const metricColor = createMemo(() => {
    const pct = state()?.percent
    if (pct === undefined) return theme.text.base
    if (pct >= 90) return theme.text.feedback?.error?.base ?? theme.text.base
    if (pct >= 75) return theme.text.feedback?.warning?.base ?? theme.text.base
    return theme.text.base
  })
  const bar = createMemo(() => {
    const pct = state()?.percent
    if (pct === undefined) return undefined
    return progressBar(pct / 100, Math.max(4, width()))
  })
  const headerMetric = createMemo(() => {
    const value = state()
    if (!value) return costText()
    if (value.percent !== undefined) return `${value.percent}%`
    return [tokenText(), costText()].filter(Boolean).join(" · ")
  })
  const detailLeft = createMemo(() => {
    const value = state()
    if (!value || value.percent === undefined) return undefined
    return `${tokenText()} tokens`
  })

  return (
    <Show when={state() || cost() > 0}>
      <box flexDirection="column">
        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={theme.text.muted} flexShrink={0}>
            CONTEXT
          </text>
          <text fg={metricColor()} flexShrink={0} wrapMode="none">
            {headerMetric()}
          </text>
        </box>
        <Show when={bar()}>
          {(meter) => (
            <>
              <text flexShrink={0} wrapMode="none">
                <span style={{ fg: barColor() }}>{meter().filled}</span>
                <span style={{ fg: theme.border?.base ?? theme.text.muted }}>{meter().empty}</span>
              </text>
              <Show when={detailLeft() || costText()}>
                <box flexDirection="row" justifyContent="space-between" gap={1}>
                  <text fg={theme.text.muted} flexShrink={0} wrapMode="none">
                    {detailLeft() ?? ""}
                  </text>
                  <Show when={costText()}>
                    {(spent) => (
                      <text fg={theme.text.muted} flexShrink={0} wrapMode="none">
                        {spent()}
                      </text>
                    )}
                  </Show>
                </box>
              </Show>
            </>
          )}
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "mi.sidebar.context",
  setup(context) {
    context.ui.slot({
      append: "sidebar.footer",
      render: (props) => <SidebarContext context={context} sessionID={props.sessionID} />,
    })
  },
})
