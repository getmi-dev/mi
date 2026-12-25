// Harnesses appear in the TUI as providers, their models as models, and build/plan and the user's custom agents as
// agents. A model's reasoning
// efforts are its variants; a harness's slash commands and skills are the TUI's commands and skills.
import type { AgentInfo, CommandInfo, ModelInfo, ProviderInfo, SkillInfo } from "@opencode/client"
import type { HarnessEntry } from "@mi-code/core"

/** Used until a harness reports a model's context window. */
const DEFAULT_CONTEXT = 200_000

/** Harnesses the user can pick: installed, and not known to be broken. */
export const usable = (harness: HarnessEntry) => harness.status.installed

export function providers(list: ReadonlyArray<HarnessEntry>): ProviderInfo[] {
  return list.filter(usable).map((harness) => ({ id: harness.id, name: harness.name, activation: "enabled", package: harness.id }) as ProviderInfo)
}

export function models(list: ReadonlyArray<HarnessEntry>): ModelInfo[] {
  return list.filter(usable).flatMap((harness) =>
    (harness.status?.models ?? []).map(
      (model) =>
        ({
          id: model.id,
          modelID: model.id,
          providerID: harness.id,
          name: model.name,
          capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
          variants: (model.variants ?? []).map((id) => ({ id })),
          cost: [],
          status: "active",
          enabled: true,
          limit: { context: model.contextWindow ?? DEFAULT_CONTEXT, output: 64_000 },
          time: { released: 0 },
        }) as unknown as ModelInfo,
    ),
  )
}

/** The model a new session starts on when the TUI doesn't name one. */
export function defaultModel(list: ReadonlyArray<HarnessEntry>) {
  const harness = list.find((item) => usable(item) && item.status?.models.length)
  const model = harness?.status?.models.find((item) => item.id === harness.status?.defaultModel) ?? harness?.status?.models[0]
  return harness && model ? { providerID: harness.id, id: model.id } : undefined
}

export const commands = (harness: HarnessEntry | undefined): CommandInfo[] =>
  (harness?.status?.commands ?? [])
    .filter((command) => !command.skill)
    .map(
      (command) =>
        ({
          name: command.name.replace(/^\//, ""),
          ...(command.description ? { description: command.description } : {}),
          ...(command.source ? { source: command.source } : {}),
        }) as CommandInfo,
    )

export const skills = (harness: HarnessEntry | undefined): SkillInfo[] =>
  (harness?.status?.commands ?? [])
    .filter((command) => command.skill)
    .map((command) => {
      const name = command.name.replace(/^\//, "")
      return {
        id: name,
        name,
        ...(command.description ? { description: command.description } : {}),
        ...(command.skillOrigin ? { origin: command.skillOrigin } : {}),
        path: "",
        content: "",
      } as SkillInfo
    })

/**
 * Every harness's plan limits as OpenCode usage budgets. Limits are percentages of a window, so each budget's
 * `limit` is 100 and `spent` the percent used: "left" reads as percent left. Null when no harness reports limits.
 */
export function usageLimits(list: ReadonlyArray<HarnessEntry>) {
  const budgets = list.filter(usable).flatMap((harness) =>
    (harness.status?.limits ?? []).map((window) => ({
      id: `${harness.id}:${window.id}`,
      limit: 100,
      spent: window.usedPercent,
      scope: "each" as const,
      per: "set" as const,
      coverage: "models" as const,
      models: (harness.status?.models ?? []).map((model) => ({ providerID: harness.id, modelID: model.id, name: model.name })),
      vendors: [harness.name],
      picked: false,
      shared: false,
      resetsAt: window.resetsAt ?? 0,
      unit: "percent" as const,
      label: `${harness.name} · ${window.label}`,
    })),
  )
  if (budgets.length === 0) return null
  return { workspace: { id: "mi", name: "Harness plans", usageURL: "" }, budgets }
}

const BUILT_IN = [
  { id: "build", name: "build", description: "The harness works with its normal tools", mode: "primary", hidden: false, permissions: [] },
  { id: "plan", name: "plan", description: "The harness plans without changing files", mode: "primary", hidden: false, permissions: [] },
]

export interface SubagentCatalogEntry {
  readonly name: string
  readonly description: string
  readonly mode?: "build" | "plan"
  readonly scope?: "builtin" | "user" | "project"
  readonly harness?: string
  readonly model?: string
  readonly worktree?: boolean
  readonly readOnly?: boolean
}

/** Primary modes (`build`, `plan` for `shift+tab` / `/plan`), plus agent presets (`/agents`, `--agent`, `@name`). */
export function agents(custom: ReadonlyArray<SubagentCatalogEntry> = []): AgentInfo[] {
  return [
    ...BUILT_IN,
    ...custom.map((agent) => {
      const tags = [
        agent.scope,
        agent.mode === "plan" || agent.readOnly ? "read-only" : undefined,
        agent.worktree ? "worktree" : undefined,
        agent.harness ? (agent.model ? `${agent.harness}/${agent.model}` : agent.harness) : agent.model,
      ].filter(Boolean)
      const suffix = tags.length ? ` [${tags.join(" · ")}]` : ""
      return {
        id: agent.name,
        name: agent.name,
        description: `${agent.description}${suffix}`,
        mode: "all",
        hidden: false,
        permissions: [],
      }
    }),
  ] as unknown as AgentInfo[]
}
