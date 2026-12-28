import type { ModelInfo, SessionMessageAssistant } from "../client"
import { TextAttributes } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useTheme } from "../context/theme"
import { SplitBorder } from "../ui/border"
import { Link } from "../ui/link"
import { DIALOG_LIST_INSET, DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import {
  formatLeft,
  formatUsed,
  harnessBudget,
  formatReset,
  limitScope,
  modelUsage,
  refusalReset,
  retryReset,
  usageLevel,
  type ModelLimit,
  type ModelUsage,
} from "../util/usage-limits"

/**
 * The plan limits harnesses report on this location's models. Limits load once; `refresh` reloads them, since spend moves
 * with every request, and keeps showing the ones already loaded meanwhile.
 */
export function useUsageLimits() {
  const data = useData()
  const location = useLocation()
  const ref = () => location.ref ?? data.location.default()
  const info = () => data.location.usage.limits(ref())
  const usage = (model: ModelInfo) => {
    const value = info()
    return value ? modelUsage(value, model) : undefined
  }
  return {
    /** Undefined until loaded, and null when no harness reports limits. */
    info,
    load: (refresh = false) => {
      const task = refresh ? data.location.usage.refresh(ref()) : data.location.usage.sync(ref())
      void task.catch(() => undefined)
    },
    models: () => data.location.model.list(ref()) ?? [],
    usage,
    /** The harness's display name, from the provider list. */
    providerName: (providerID: string) =>
      data.location.provider.list(ref())?.find((item) => item.id === providerID)?.name ?? providerID,
  }
}

/** How a model's limits read where they are short on space: nothing while there's plenty left. */
export function limitLabel(usage: ModelUsage | undefined, model: ModelInfo) {
  if (!usage) return undefined
  const level = usageLevel(usage, model)
  if (level === "plenty") return undefined
  if (level === "reached") return { text: "Limit reached", danger: true }
  return { text: `${formatLeft(usage.limits[0]!)} left`, danger: level === "out" }
}

/** `/usage`: the models the current harness limits, with what each has left. */
export function DialogUsage() {
  const limits = useUsageLimits()
  const local = useLocal()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  dialog.setSize("large")
  onMount(() => limits.load(true))
  const key = (model: ModelInfo) => `${model.providerID}/${model.id}`
  // Mi: the harness of the current model, which is the current session's.
  const harness = () => local.model.current()?.providerID
  const models = createMemo(() =>
    limits.models().filter((model) => !harness() || model.providerID === harness()),
  )
  // Mi: a labeled budget is one plan window of a harness ("Codex · Weekly"), listed as its own row with what it
  // leaves. Unlabeled budgets keep upstream's rows per model.
  const windows = createMemo(() => {
    const seen = new Map<string, { model: ModelInfo; limit: ModelLimit; label: string }>()
    for (const model of models())
      for (const limit of limits.usage(model)?.limits ?? []) {
        const label = harnessBudget(limit.budget).label
        if (label && !seen.has(limit.budget.id)) seen.set(limit.budget.id, { model, limit, label })
      }
    return [...seen.values()]
  })
  const rows = createMemo(() => {
    const info = limits.info()
    if (!info) return []
    const unlabeled = { ...info, budgets: info.budgets.filter((budget) => !harnessBudget(budget).label) }
    return models()
      .flatMap((model) => {
        const usage = modelUsage(unlabeled, model)
        return usage ? [{ model, usage, level: usageLevel(usage, model) }] : []
      })
      .toSorted((a, b) => a.model.name.localeCompare(b.model.name))
  })
  // Spend shared between models would look counted twice on every row, so only the selected one shows it.
  const [active, setActive] = createSignal<string>()
  const selected = () => active() ?? (rows()[0] ? key(rows()[0].model) : undefined)
  const resets = () => {
    // Mi: ignore unknown reset times (0) so the header omits "Resets ..." instead of formatting Unix epoch.
    const times = [
      ...rows().map((row) => row.usage.resetsAt),
      ...windows().map((item) => item.limit.budget.resetsAt),
    ].filter((at) => at > 0)
    return times.length > 0 ? Math.min(...times) : undefined
  }

  return (
    <Switch>
      <Match when={limits.info()?.budgets.length ? limits.info() : undefined}>
        {(info) => (
          <DialogSelect
            title="Usage"
            description={[
              harness() ? limits.providerName(harness()!) : undefined,
              resets() !== undefined ? `Resets ${formatReset(resets()!)}` : undefined,
            ]
              .filter(Boolean)
              .join(" · ")}
            placeholder="Search usage"
            options={[
              ...windows().map((item) => {
                const left = item.limit.budget.limit > 0 ? item.limit.left / item.limit.budget.limit : 1
                return {
                  title: item.label,
                  value: `window:${item.limit.budget.id}`,
                  description:
                    item.limit.budget.resetsAt > 0 ? `resets ${formatReset(item.limit.budget.resetsAt)}` : undefined,
                  footer: `${formatLeft(item.limit)} left`,
                  footerColor: left < 0.05 ? theme.text.feedback.error.base : undefined,
                  onSelect: () => dialog.replace(() => <DialogUsageModel model={item.model} />),
                }
              }),
              ...rows().map((row) => ({
                title: row.model.name,
                value: key(row.model),
                footer: selected() === key(row.model) ? `${formatLeft(row.usage.limits[0]!)} left` : undefined,
                footerColor:
                  row.level === "out" || row.level === "reached" ? theme.text.feedback.error.base : undefined,
                onSelect: () => dialog.replace(() => <DialogUsageModel model={row.model} />),
              })),
            ]}
            onMove={(option) => setActive(option.value)}
            emptyView={
              <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
                <text fg={theme.text.muted} wrapMode="word">
                  {harness() ? `${limits.providerName(harness()!)} reports no plan limits.` : "No plan limits apply to your models."}
                </text>
              </box>
            }
          />
        )}
      </Match>
      <Match when={limits.info() !== undefined}>
        <DialogLayout header={<DialogHeader title="Usage" />}>
          <text fg={theme.text.muted} wrapMode="word">
            None of your harnesses report plan limits.
          </text>
        </DialogLayout>
      </Match>
      <Match when={true}>
        <DialogLayout header={<DialogHeader title="Usage" />}>
          <text fg={theme.text.muted}>Loading…</text>
        </DialogLayout>
      </Match>
    </Switch>
  )
}

/** Every limit on one model, the one setting what's left marked. */
export function DialogUsageModel(props: { model: ModelInfo }) {
  const limits = useUsageLimits()
  const theme = useTheme().surface("dialog")
  const usage = () => limits.usage(props.model)
  const short = () => {
    const value = usage()
    if (!value) return false
    const level = usageLevel(value, props.model)
    return level === "out" || level === "reached"
  }
  const workspace = () => limits.info()?.workspace.name

  return (
    <DialogLayout
      header={
        <DialogHeader
          titleView={
            <text fg={theme.text.base}>
              <span style={{ fg: theme.text.muted }}>Usage › </span>
              {props.model.name}
            </text>
          }
        />
      }
    >
      <Show when={usage()} fallback={<text fg={theme.text.muted}>No limits apply to {props.model.name}.</text>}>
        {(value) => (
          <box gap={1}>
            <box>
              <text fg={short() ? theme.text.feedback.error.base : theme.text.base} attributes={TextAttributes.BOLD}>
                {formatLeft(value().limits[0]!)} remaining
              </text>
              <Show when={value().resetsAt > 0}>
                <text fg={theme.text.muted}>Resets {formatReset(value().resetsAt)}</text>
              </Show>
            </box>
            <box>
              <text fg={theme.text.muted}>Limits</text>
              <For each={value().limits}>
                {(item, index) => (
                  <box>
                    <text fg={theme.text.base}>
                      <span
                        style={{
                          fg:
                            index() > 0
                              ? theme.text.muted
                              : value().reached
                                ? theme.text.feedback.error.base
                                : theme.text.feedback.warning.base,
                        }}
                      >
                        {index() === 0 ? "•" : "-"}{" "}
                      </span>
                      {formatUsed(item)}
                    </text>
                    <box paddingLeft={2}>
                      <text fg={theme.text.muted} wrapMode="word">
                        {harnessBudget(item.budget).label ?? limitScope(item.budget, workspace())}
                      </text>
                    </box>
                  </box>
                )}
              </For>
            </box>
          </box>
        )}
      </Show>
    </DialogLayout>
  )
}

// Each warning shows once per model per window while Mi runs, however many sessions use the model.
// Scoped per DataContext so separate windows in a shared `mi ui` daemon stay isolated and GC cleanly.
const warnedByWindow = new WeakMap<object, Map<string, number>>()

function windowWarned(scope: object): Map<string, number> {
  let map = warnedByWindow.get(scope)
  if (!map) {
    map = new Map()
    warnedByWindow.set(scope, map)
  }
  const now = Date.now()
  for (const [key, resetsAt] of map) {
    if (resetsAt > 0 && resetsAt <= now) map.delete(key)
  }
  return map
}

/** Reloads limits as the session's turns end, and warns once as the selected model runs low and once at its limit. */
export function useUsageAlerts(sessionID: () => string) {
  const data = useData()
  const local = useLocal()
  const toast = useToast()
  const keymap = Keymap.use()
  const limits = useUsageLimits()
  onCleanup(
    data.on("session.execution.succeeded", (event) => {
      if (event.data.sessionID === sessionID() && limits.info()) limits.load(true)
    }),
  )
  createEffect(() => {
    const selected = local.model.current()
    const model = limits
      .models()
      .find((item) => item.providerID === selected?.providerID && item.id === selected?.modelID)
    const usage = model && limits.usage(model)
    if (!model || !usage) return
    const level = usageLevel(usage, model)
    if (level === "plenty") return
    // Mi: key warnings by reset window so a subsequent reset window can warn again.
    const warned = windowWarned(data)
    const key = `${model.providerID}/${model.id}:${level === "reached" ? "reached" : "low"}:${usage.resetsAt}`
    if (warned.has(key)) return
    warned.set(key, usage.resetsAt)
    if (level === "reached") {
      toast.show({
        title: `${model.name} limit reached`,
        message: usage.resetsAt > 0 ? `Resets ${formatReset(usage.resetsAt)}` : "Switch models to continue",
        variant: "error",
        action: { label: "Switch model", run: () => keymap.dispatch("model.list") },
      })
      return
    }
    toast.show({
      title: `Running low on ${model.name}`,
      message:
        usage.resetsAt > 0
          ? `${formatLeft(usage.limits[0]!)} left · resets ${formatReset(usage.resetsAt)}`
          : `${formatLeft(usage.limits[0]!)} left`,
      variant: "warning",
      action: { label: "View usage", run: () => keymap.dispatch("usage.show") },
    })
  })
}

/** Why a turn stopped at a usage limit or for lack of credits, and how to keep going; nothing for other errors. */
export function useLimitNotice(message: () => SessionMessageAssistant) {
  const limits = useUsageLimits()
  const shortcut = Keymap.useShortcut("model.list")
  return createMemo(() => {
    const value = message()
    const error = value.error
    if (!error) return
    const reset = refusalReset(error) ?? retryReset(error, value.time.completed ?? value.time.created)
    const resets = reset === undefined ? "" : `Resets ${formatReset(reset)}. `
    const name =
      limits.models().find((item) => item.providerID === value.model.providerID && item.id === value.model.id)?.name ??
      value.model.id
    if (error.type === "provider.model-budget-limit")
      return { title: `${name} usage limit reached`, body: `${resets}Switch model with`, key: shortcut() ?? "/models" }
    if (error.type === "provider.budget-limit")
      return { title: "Usage limit reached", body: `${resets}Switch model with`, key: shortcut() ?? "/models" }
    return undefined
  })
}

export function UsageLimitNotice(props: {
  notice: { title: string; body: string; key?: string; link?: { label: string; href: string } }
}) {
  const theme = useTheme()
  return (
    <box
      marginLeft={2}
      border={["left"]}
      customBorderChars={SplitBorder.customBorderChars}
      borderColor={theme.border.base}
      paddingLeft={1}
      paddingTop={1}
      paddingBottom={1}
    >
      <text fg={theme.text.base}>{props.notice.title}</text>
      <text fg={theme.text.muted} wrapMode="word">
        {props.notice.body}
        <Show when={props.notice.key}>
          {(key) => (
            <>
              {" "}
              <span style={{ fg: theme.text.base }}>{key()}</span> to continue.
            </>
          )}
        </Show>
      </text>
      <Show when={props.notice.link}>
        {(link) => (
          <box paddingTop={1}>
            <text fg={theme.text.muted} wrapMode="word">
              {link().label}
            </text>
            <Link href={link().href} fg={theme.text.base} />
          </box>
        )}
      </Show>
    </box>
  )
}
