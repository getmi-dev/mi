import type { UsageLimitsBudget, UsageLimitsInfo } from "@opencode/client"

/** A model as the usage limits read it: its OpenCode IDs, its price and context window, and its provider. */
export type LimitedModel = {
  readonly id: string
  readonly providerID: string
  readonly cost: ReadonlyArray<{ readonly input: number }>
  readonly limit: { readonly context: number }
}

/** One limit on a model: what has been spent against it and what is left. */
export type ModelLimit = {
  readonly budget: UsageLimitsBudget
  readonly spent: number
  readonly left: number
}

/** What a model has left: the limit closest to running out sets it, since any limit that runs out stops the model. */
export type ModelUsage = {
  readonly left: number
  readonly reached: boolean
  readonly resetsAt: number
  /** Every limit on the model, the one that sets `left` first. */
  readonly limits: readonly ModelLimit[]
}

/**
 * `low` means what's left won't cover three requests that fill the model's context, `out` that it won't cover one. Both
 * depend on the model: a few dollars is plenty for a cheap model and almost nothing for an expensive one.
 */
export type UsageLevel = "plenty" | "low" | "out" | "reached"

/**
 * Mi: the limits a harness reports on a model. The bridge keys budgets by harness provider ID (T3's instance ID,
 * e.g. `codex`): a budget covering all models applies to every model of the harness named by its `id` or by any of its
 * `models`; one covering some models applies to those it lists. Upstream applied "all" budgets only to OpenCode
 * Console's models and skipped free ones; a harness plan limits every model, whatever it costs.
 */
export function modelUsage(info: UsageLimitsInfo, model: LimitedModel): ModelUsage | undefined {
  const limits = info.budgets
    .flatMap((budget): ModelLimit[] => {
      if (budget.coverage === "all")
        return covers(budget, model.providerID) ? [limit(budget, budget.spent)] : []
      const entry = budget.models.find((item) => item.providerID === model.providerID && item.modelID === model.id)
      if (!entry) return []
      return [limit(budget, budget.per === "model" ? (entry.spent ?? 0) : budget.spent)]
    })
    .toSorted((a, b) => a.left - b.left)
  const binding = limits[0]
  if (!binding) return undefined
  // Mi: ignore unknown reset times (0) so a window without a reset timestamp does not format as Unix epoch.
  const resets = limits.map((item) => item.budget.resetsAt).filter((at) => at > 0)
  return {
    left: binding.left,
    reached: limits.some((item) => item.spent >= item.budget.limit),
    resetsAt: resets.length > 0 ? Math.min(...resets) : 0,
    limits,
  }
}

function covers(budget: UsageLimitsBudget, providerID: string) {
  return budget.id === providerID || budget.models.some((item) => item.providerID === providerID)
}

/**
 * Mi: harness plan windows the bridge adds to OpenCode's budget shape. A `percent` budget has a limit of 100 and
 * spends the used percentage; `label` names the window, e.g. "Codex · Weekly". Neither is in the generated client type.
 */
export function harnessBudget(budget: UsageLimitsBudget): { unit?: "percent"; label?: string } {
  const value: Record<string, unknown> = budget
  return {
    unit: value.unit === "percent" ? "percent" : undefined,
    label: typeof value.label === "string" && value.label ? value.label : undefined,
  }
}

/** What's left of a limit as it reads: "12%" for a percent window, dollars otherwise. */
export function formatLeft(item: Pick<ModelLimit, "budget" | "left">) {
  return harnessBudget(item.budget).unit === "percent" ? `${Math.round(item.left)}%` : formatDollars(item.left)
}

/** How much of a limit is used: "88% used" for a percent window, "$44 used of $50" otherwise. */
export function formatUsed(item: Pick<ModelLimit, "budget" | "spent">) {
  if (harnessBudget(item.budget).unit === "percent") return `${Math.round(item.spent)}% used`
  return `${formatDollars(item.spent)} used of ${formatDollars(item.budget.limit)}`
}

export function usageLevel(usage: ModelUsage, model: LimitedModel): UsageLevel {
  if (usage.reached || usage.left <= 0) return "reached"
  const request = (model.limit.context / 1_000_000) * (model.cost[0]?.input ?? 0)
  // Mi: harness models carry no price and percent windows are no money, so what's left of the binding limit sets
  // the level instead.
  const binding = usage.limits[0]?.budget
  if (request === 0 || (binding && harnessBudget(binding).unit === "percent")) {
    const share = usage.left / (usage.limits[0]?.budget.limit || 1)
    return share < 0.05 ? "out" : share < 0.2 ? "low" : "plenty"
  }
  if (usage.left < request) return "out"
  if (usage.left < request * 3) return "low"
  return "plenty"
}

/** Dollars as limits read: whole amounts without cents, and a sliver as "<$0.01" rather than "$0.00". */
export function formatDollars(value: number) {
  if (value > 0 && value < 0.01) return "<$0.01"
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(value)
}

/** When limits reset: the day, with the time unless it is midnight here, or just the time when that is today. */
export function formatReset(at: number) {
  const date = new Date(at)
  // ICU puts a narrow no-break space before AM/PM, which terminals may draw at the wrong width.
  const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\u202f/g, " ")
  if (date.toDateString() === new Date().toDateString()) return `${time} today`
  const day = date.toLocaleDateString("en-US", { month: "short", day: "numeric" })
  return date.getHours() === 0 && date.getMinutes() === 0 ? day : `${day}, ${time}`
}

/** When a refused request's limit resets: OpenCode Console names it `resetsAt` in every protocol's error envelope. */
export function refusalReset(error: { readonly response?: { readonly body: string } } | undefined) {
  const at = Date.parse(/"resetsAt"\s*:\s*"([^"]+)"/.exec(error?.response?.body ?? "")?.[1] ?? "")
  return Number.isNaN(at) ? undefined : at
}

/** When a refused request may retry, from its `retry-after` counted from `base`; nothing past 45 days, as a bad header. */
export function retryReset(error: { readonly retryAfterMs?: number } | undefined, base: number) {
  const delay = error?.retryAfterMs
  if (delay === undefined || !Number.isFinite(delay) || delay < 0 || delay > 45 * 86_400_000) return undefined
  const at = base + delay
  return Number.isNaN(new Date(at).getTime()) ? undefined : at
}

/**
 * Who spends from a limit and, when it pools spend across models, which ones. A limit on each model separately names
 * only who spends from it.
 */
export function limitScope(budget: UsageLimitsBudget, workspace: string | undefined) {
  const who =
    budget.scope === "each"
      ? "Only you"
      : budget.shared
        ? `Everyone in ${workspace ?? "the workspace"}`
        : "You and others"
  if (budget.per === "model") return who
  return `${who} · ${limitModels(budget)}`
}

function limitModels(budget: UsageLimitsBudget) {
  if (budget.coverage === "all") return "All models"
  const vendors = budget.vendors.length > 0 ? list(budget.vendors) : undefined
  const price = budget.inputPriceAtLeast === undefined ? undefined : `${formatDollars(budget.inputPriceAtLeast)} per 1M`
  if (vendors && price) return `${vendors} models over ${price}`
  if (vendors) return `All ${vendors} models`
  if (price) return `Models over ${price}`
  const names = budget.models.map((model) => model.name)
  if (names.length > 3) return `${names.slice(0, 3).join(", ")} +${names.length - 3} more`
  return names.join(", ")
}

function list(items: readonly string[]) {
  return new Intl.ListFormat("en-US", { style: "long", type: "conjunction" }).format(items)
}

function limit(budget: UsageLimitsBudget, spent: number): ModelLimit {
  return { budget, spent, left: Math.max(0, budget.limit - spent) }
}
