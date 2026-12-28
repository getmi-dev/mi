import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import type { UsageLimitsBudget, UsageLimitsInfo } from "../../src/client"
import {
  formatDollars,
  formatLeft,
  formatReset,
  formatUsed,
  harnessBudget,
  limitScope,
  modelUsage,
  refusalReset,
  retryReset,
  usageLevel,
} from "../../src/util/usage-limits"

const RESET = Date.UTC(2026, 10, 1)

const budget = (input: Partial<UsageLimitsBudget> & Pick<UsageLimitsBudget, "id">): UsageLimitsBudget => ({
  limit: 100,
  spent: 0,
  scope: "each",
  per: "set",
  coverage: "all",
  models: [],
  vendors: [],
  picked: false,
  shared: false,
  resetsAt: RESET,
  ...input,
})

const info = (...budgets: UsageLimitsBudget[]): UsageLimitsInfo => ({
  workspace: { id: "wrk_1", name: "Acme", usageURL: "https://opencode.ai/wrk_1/activity/overview" },
  budgets,
})

// One request that fills GPT-5's context costs $4, so $12 covers three.
const primary = { id: "gpt-5", providerID: "codex", cost: [{ input: 4 }], limit: { context: 1_000_000 } }

afterEach(() => setSystemTime())

describe("util.usage-limits", () => {
  test("the limit closest to running out sets what a model has left", () => {
    const limits = info(
      budget({ id: "codex", limit: 500, spent: 100 }),
      budget({
        id: "each",
        coverage: "models",
        per: "model",
        limit: 50,
        spent: 50,
        models: [
          { providerID: "codex", modelID: "gpt-5", name: "GPT-5", spent: 20 },
          { providerID: "codex", modelID: "claude-opus-4.6", name: "Claude Opus 4.6", spent: 50 },
        ],
      }),
    )

    expect(modelUsage(limits, primary)).toMatchObject({
      left: 30,
      reached: false,
      resetsAt: RESET,
      limits: [
        { budget: { id: "each" }, spent: 20 },
        { budget: { id: "codex" }, spent: 100 },
      ],
    })
    expect(modelUsage(limits, { ...primary, id: "claude-opus-4.6" })).toMatchObject({ left: 0, reached: true })
    // A harness's plan limits every one of its models, whatever it costs, and no other harness's.
    expect(modelUsage(limits, { ...primary, cost: [{ input: 0 }] })).toMatchObject({ left: 30 })
    expect(modelUsage(limits, { ...primary, providerID: "claudeAgent" })).toBeUndefined()
  })

  test("a budget on all models covers the harnesses it names by ID or in its models", () => {
    const named = info(budget({ id: "plan", models: [{ providerID: "claudeAgent", modelID: "opus", name: "Opus" }] }))
    expect(modelUsage(named, { ...primary, providerID: "claudeAgent", id: "haiku" })).toMatchObject({ left: 100 })
    expect(modelUsage(named, primary)).toBeUndefined()
  })

  test("warns by how many full requests are left on the model", () => {
    const level = (spent: number) => usageLevel(modelUsage(info(budget({ id: "codex", spent })), primary)!, primary)

    expect(level(80)).toBe("plenty")
    expect(level(90)).toBe("low")
    expect(level(97)).toBe("out")
    expect(level(100)).toBe("reached")
  })

  test("without a price, what's left of the limit sets the level", () => {
    const free = { ...primary, cost: [] }
    const level = (spent: number) => usageLevel(modelUsage(info(budget({ id: "codex", spent })), free)!, free)

    expect(level(79)).toBe("plenty")
    expect(level(85)).toBe("low")
    expect(level(96)).toBe("out")
    expect(level(100)).toBe("reached")
  })

  test("percent windows read as percentages under their label; other budgets stay in dollars", () => {
    const window = { ...budget({ id: "codex:weekly", coverage: "models", spent: 40 }), unit: "percent", label: "Codex · Weekly" }
    const dollars = budget({ id: "codex", spent: 44, limit: 50 })
    expect(harnessBudget(window)).toEqual({ unit: "percent", label: "Codex · Weekly" })
    expect(harnessBudget(dollars)).toEqual({ unit: undefined, label: undefined })
    expect(harnessBudget({ ...dollars, unit: "tokens", label: 3 } as unknown as UsageLimitsBudget)).toEqual({
      unit: undefined,
      label: undefined,
    })
    expect(formatLeft({ budget: window, left: 59.6 })).toBe("60%")
    expect(formatUsed({ budget: window, spent: 40.4 })).toBe("40% used")
    expect(formatLeft({ budget: dollars, left: 6 })).toBe("$6")
    expect(formatUsed({ budget: dollars, spent: 44 })).toBe("$44 used of $50")
  })

  test("the window closest to running out sets the level, even on a priced model", () => {
    const window = (id: string, spent: number) => ({
      ...budget({ id: `codex:${id}`, coverage: "models", spent, models: [{ providerID: "codex", modelID: primary.id, name: "GPT-5" }] }),
      unit: "percent",
      label: id,
    })
    const usage = modelUsage(info(window("session", 88), window("weekly", 40)), primary)!
    expect(usage.limits.map((item) => item.budget.id)).toEqual(["codex:session", "codex:weekly"])
    expect(usage.left).toBe(12)
    expect(usageLevel(usage, primary)).toBe("low")
    expect(usageLevel(modelUsage(info(window("session", 97)), primary)!, primary)).toBe("out")
  })

  test("writes dollars and resets the way limits read", () => {
    expect([6, 1.2, 0.004, 0, 1240].map(formatDollars)).toEqual(["$6", "$1.20", "<$0.01", "$0", "$1,240"])

    setSystemTime(new Date(2026, 9, 24, 9))
    expect(formatReset(new Date(2026, 9, 24, 17).getTime())).toBe("5:00 PM today")
    expect(formatReset(new Date(2026, 10, 1).getTime())).toBe("Nov 1")
    expect(formatReset(new Date(2026, 9, 31, 19).getTime())).toBe("Oct 31, 7:00 PM")
  })

  test("says who spends from a limit and which models it pools", () => {
    expect(limitScope(budget({ id: "a", coverage: "models", vendors: ["OpenAI"] }), "Acme")).toBe(
      "Only you · All OpenAI models",
    )
    expect(limitScope(budget({ id: "b", scope: "combined", shared: true }), "Acme")).toBe(
      "Everyone in Acme · All models",
    )
    expect(limitScope(budget({ id: "c", scope: "combined", coverage: "models", inputPriceAtLeast: 3 }), "Acme")).toBe(
      "You and others · Models over $3 per 1M",
    )
    expect(
      limitScope(
        budget({
          id: "d",
          coverage: "models",
          picked: true,
          models: ["A", "B", "C", "D"].map((name) => ({ providerID: "opencode", modelID: name, name })),
        }),
        "Acme",
      ),
    ).toBe("Only you · A, B, C +1 more")
    expect(limitScope(budget({ id: "e", coverage: "models", per: "model", vendors: ["OpenAI"] }), "Acme")).toBe(
      "Only you",
    )
  })

  test("reads when a refused request's limit resets from either error envelope", () => {
    const at = "2026-11-01T00:00:00.000Z"
    expect(
      refusalReset({
        response: { body: JSON.stringify({ type: "error", error: {}, metadata: { coverage: "all", resetsAt: at } }) },
      }),
    ).toBe(RESET)
    expect(
      refusalReset({
        response: {
          body: JSON.stringify({
            error: {
              code: 429,
              details: [{ reason: "BudgetLimitError", metadata: { coverage: "models", resetsAt: at } }],
            },
          }),
        },
      }),
    ).toBe(RESET)
    expect(refusalReset({ response: { body: "{}" } })).toBeUndefined()
  })

  test("a monthly Go limit keeps its reset weeks out", () => {
    expect(retryReset({ retryAfterMs: 25 * 86_400_000 }, RESET)).toBe(RESET + 25 * 86_400_000)
    expect(retryReset({ retryAfterMs: 60 * 86_400_000 }, RESET)).toBeUndefined()
  })

  test("ignores resetsAt: 0 when finding the earliest reset time across windows", () => {
    const models = [{ providerID: "codex", modelID: primary.id, name: "GPT-5" }]
    const withZero = info(
      budget({ id: "codex:unknown", coverage: "models", models, resetsAt: 0, spent: 20 }),
      budget({ id: "codex:weekly", coverage: "models", models, resetsAt: RESET, spent: 40 }),
    )
    expect(modelUsage(withZero, primary)?.resetsAt).toBe(RESET)
    const onlyZero = info(budget({ id: "codex:unknown", coverage: "models", models, resetsAt: 0, spent: 20 }))
    expect(modelUsage(onlyZero, primary)?.resetsAt).toBe(0)
  })
})
