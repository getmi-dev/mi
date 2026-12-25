import { Plugin } from "@opencode/plugin/tui"
import { createMemo, For, Show } from "solid-js"
import { useUsageLimits } from "../../component/usage"
import { useLocal } from "../../context/local"
import { Locale } from "../../util/locale"
import { formatLimitGroup, progressBar, useSidebarWidth } from "../../util/sidebar"
import { stringWidth } from "../../util/string-width"
import { formatLeft, harnessBudget, usageLevel } from "../../util/usage-limits"

/** What the workspace's limits leave for the selected model; hidden when no limit applies to it. */
export function SidebarLimit(props: { context: Plugin.Context }) {
  const theme = props.context.theme
  const width = useSidebarWidth()
  const local = useLocal()
  const limits = useUsageLimits()
  const state = createMemo(() => {
    const selected = local.model.current()
    const model = limits
      .models()
      .find((item) => item.providerID === selected?.providerID && item.id === selected?.modelID)
    const usage = model && limits.usage(model)
    if (!model || !usage) return
    const level = usageLevel(usage, model)
    const binding = usage.limits[0]!
    const bindingShare = binding.left / (binding.budget.limit || 1)
    // Mi: each plan window a harness reports ("Codex · Session", "Codex · Weekly") gets its own line.
    const windows = usage.limits.flatMap((item) => {
      const label = harnessBudget(item.budget).label
      if (!label) return []
      const share = item.left / (item.budget.limit || 1)
      return [{ label, left: formatLeft(item), share, danger: share < 0.05, low: share < 0.2 }]
    })
    return {
      left: formatLeft(binding),
      share: bindingShare,
      danger: level === "out" || level === "reached",
      low: level === "low",
      windows,
    }
  })

  const valueColor = (danger: boolean, low: boolean) => {
    if (danger) return theme.text.feedback?.error?.base ?? theme.text.base
    if (low) return theme.text.feedback?.warning?.base ?? theme.text.base
    return theme.text.base
  }

  const barColor = (danger: boolean, low: boolean) => {
    if (danger) return theme.text.feedback?.error?.base ?? theme.text.base
    if (low) return theme.text.feedback?.warning?.base ?? theme.text.base
    return theme.hue?.accent?.[200] ?? theme.text.base
  }

  const grouped = createMemo(() => {
    const value = state()
    if (!value || value.windows.length === 0) return undefined
    return formatLimitGroup(value.windows, width())
  })

  return (
    <Show when={state()}>
      {(value) => (
        <box flexDirection="column">
          <Show
            when={grouped()}
            fallback={
              <box flexDirection="column">
                <box flexDirection="row" justifyContent="space-between" gap={1}>
                  <text fg={theme.text.muted} flexShrink={0}>
                    LIMIT
                  </text>
                  <text fg={valueColor(value().danger, value().low)} flexShrink={0} wrapMode="none">
                    {value().left} left
                  </text>
                </box>
                {(() => {
                  const meter = progressBar(value().share, Math.max(4, width()))
                  return (
                    <text flexShrink={0} wrapMode="none">
                      <span style={{ fg: barColor(value().danger, value().low) }}>{meter.filled}</span>
                      <span style={{ fg: theme.border?.base ?? theme.text.muted }}>{meter.empty}</span>
                    </text>
                  )
                })()}
              </box>
            }
          >
            {(group) => (
              <>
                <text fg={theme.text.muted} wrapMode="none">
                  {Locale.truncateWidth(group().heading, width())}
                </text>
                <For each={group().rows}>
                  {(item) => {
                    const right = `${item.left} left`
                    const labelWidth = () => Math.max(4, width() - stringWidth(right) - 1)
                    const meter = () => progressBar(item.share, Math.max(4, width()))
                    return (
                      <box flexDirection="column">
                        <box flexDirection="row" justifyContent="space-between" gap={1}>
                          <text fg={theme.text.muted} wrapMode="none">
                            {Locale.truncateWidth(item.label, labelWidth())}
                          </text>
                          <text fg={valueColor(item.danger, item.low)} flexShrink={0} wrapMode="none">
                            {right}
                          </text>
                        </box>
                        <text flexShrink={0} wrapMode="none">
                          <span style={{ fg: barColor(item.danger, item.low) }}>{meter().filled}</span>
                          <span style={{ fg: theme.border?.base ?? theme.text.muted }}>{meter().empty}</span>
                        </text>
                      </box>
                    )
                  }}
                </For>
              </>
            )}
          </Show>
        </box>
      )}
    </Show>
  )
}

export default Plugin.define({
  id: "mi.sidebar.limit",
  setup(context) {
    context.ui.slot({
      append: "sidebar.footer",
      render: () => <SidebarLimit context={context} />,
    })
  },
})
