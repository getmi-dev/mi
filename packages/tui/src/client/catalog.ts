// Projects core `HarnessEntry[]` and agent presets into the TUI catalog structures.
import type { HarnessEntry } from "@mi-code/core"
import type {
  AgentInfo,
  CommandInfo,
  HarnessStatusKind,
  HarnessView,
  ModelInfo,
  ModelRef,
  ProviderInfo,
  SkillInfo,
  UsageLimitsInfo,
} from "./types"

const DEFAULT_CONTEXT = 200_000

export const HARNESS_SIGN_IN: Record<string, string> = {
  claude: "Run `claude` and sign in with /login.",
  codex: "Run `codex login`.",
  antigravity: "Run `agy` and sign in with Google.",
  copilot: "Run `copilot login`.",
  opencode: "Run `opencode auth login` to connect a provider.",
}

export const usable = (harness: HarnessEntry) => harness.status.installed
const ready = (harness: HarnessEntry) =>
  harness.status.installed && harness.status.signedIn !== false && !harness.status.problem

export function providers(list: ReadonlyArray<HarnessEntry>): ProviderInfo[] {
  return list.filter(usable).map((harness) => ({
    id: harness.id,
    name: harness.name,
    activation: "enabled",
    package: harness.id,
  }))
}

export function models(list: ReadonlyArray<HarnessEntry>): ModelInfo[] {
  const readyHarnesses = list.filter(ready)
  const ordered = [
    ...readyHarnesses.filter((harness) => harness.status.signedIn === true),
    ...readyHarnesses.filter((harness) => harness.status.signedIn !== true),
  ]
  return ordered.flatMap((harness) =>
    (harness.status?.models ?? []).map((model) => ({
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
    })),
  )
}

export function defaultModel(list: ReadonlyArray<HarnessEntry>): ModelRef | undefined {
  const withModels = list.filter((item) => usable(item) && item.status?.models.length)
  const harness =
    withModels.find((item) => ready(item) && item.status.signedIn === true) ??
    withModels.find(ready) ??
    withModels[0]
  const model =
    harness?.status?.models.find((item) => item.id === harness.status?.defaultModel) ?? harness?.status?.models[0]
  return harness && model ? { providerID: harness.id, id: model.id } : undefined
}

export const commands = (harness: HarnessEntry | undefined): CommandInfo[] =>
  (harness?.status?.commands ?? [])
    .filter((command) => !command.skill)
    .map((command) => ({
      name: command.name.replace(/^\//, ""),
      ...(command.description ? { description: command.description } : {}),
      ...(command.source ? { source: command.source } : {}),
    }))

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
      }
    })

export function usageLimits(list: ReadonlyArray<HarnessEntry>): UsageLimitsInfo | null {
  const budgets = list.filter(usable).flatMap((harness) =>
    (harness.status?.limits ?? []).map((window) => ({
      id: `${harness.id}:${window.id}`,
      limit: 100,
      spent: window.usedPercent,
      scope: "each" as const,
      per: "set" as const,
      coverage: "models" as const,
      models: (harness.status?.models ?? []).map((model) => ({
        providerID: harness.id,
        modelID: model.id,
        name: model.name,
      })),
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

const BUILT_IN: AgentInfo[] = [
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
        mode: "all" as const,
        hidden: false,
        permissions: [],
      }
    }),
  ]
}

export function harnessView(entry: HarnessEntry, checking = false): HarnessView {
  const status = entry.status.checkedAt ? entry.status : undefined
  const baseState: HarnessStatusKind = !status
    ? entry.status.installed
      ? "idle"
      : "not-installed"
    : !status.installed
      ? "not-installed"
      : status.problem
        ? "error"
        : status.signedIn === false
          ? "signed-out"
          : status.warning
            ? "warning"
            : status.signedIn
              ? "signed-in"
              : "ready"
  const state: HarnessStatusKind = checking ? "idle" : baseState
  const idle =
    state === "idle"
      ? {
          status: baseState === "idle" ? ("ready" as const) : baseState,
          checkedAt: status?.checkedAt ? new Date(status.checkedAt).toISOString() : null,
          checking,
        }
      : undefined
  return {
    id: entry.id,
    name: entry.name,
    status: state,
    ...(status?.signedIn ? { signedIn: true } : {}),
    ...(status?.account ? { account: status.account } : {}),
    ...(status?.plan ? { plan: status.plan } : {}),
    ...(status?.problem || baseState === "signed-out"
      ? { message: status?.problem ?? HARNESS_SIGN_IN[entry.id] }
      : status?.warning
        ? { message: status.warning }
        : {}),
    models: entry.status.models.length,
    ...(idle ? { idle } : {}),
  }
}
