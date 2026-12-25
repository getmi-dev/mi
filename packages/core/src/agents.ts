// Subagent presets: reusable worker definitions for Mi's `subagent` tool across every harness.
//
// Three built-in defaults ship out of the box (`reviewer`, `scout`, `worker`). Users can override any preset in
// `~/.config/mi/agents/<name>.md` (user) or `<project>/.mi/agents/<name>.md` (project, wins over user and built-in),
// disable individual presets (`"subagents": { "worker": false }`), or turn off Mi's `subagent` tool (`"subagents": false`)
// in `~/.config/mi/config.json`.
//
// Frontmatter fields:
// - `name` (required, must equal the file name; letters, digits, `-` and `_`; not `build` or `plan`)
// - `description` (required; shown in `/agents` and the `subagent` tool description)
// - `mode` (optional `"build"` | `"plan"`, default `"build"`: the harness mode the subagent runs in)
// - `harness` (optional target harness ID, e.g. `codex`, `claude`, `antigravity`)
// - `model` (optional model ID on that harness)
// - `effort` (optional reasoning effort, e.g. `low`, `high`)
// - `worktree` (optional boolean, default false: run the subagent in its own Git worktree on a new branch)
// - `permissions` (optional Mi permission rules, same action-map format as `config.json`; user `deny` still wins)
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import type { Agent } from "./driver"
import { parseRules, type Rule } from "./permissions"

export interface CustomAgent {
  readonly name: string
  readonly description: string
  /** The harness mode the subagent runs in (`build` or `plan`). */
  readonly mode: Agent
  /** The subagent's instructions: the file's body. */
  readonly prompt: string
  /** The file it came from, or `"built-in"` for Mi's defaults. */
  readonly source: string
  readonly scope: "builtin" | "user" | "project"
  readonly harness?: string
  readonly model?: string
  readonly effort?: string
  readonly worktree?: boolean
  readonly permissions?: ReadonlyArray<Rule>
}

/** The subagent preset as a driver receives it. */
export type StartAgent = CustomAgent

/** Built-in primary modes that a subagent preset may not shadow. */
export const BUILT_IN_AGENTS: ReadonlyArray<string> = ["build", "plan"]

const READ_ONLY_REVIEW_PERMISSIONS: ReadonlyArray<Rule> = [
  { action: "edit", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "deny" },
  { action: "shell", resource: "git diff*", effect: "allow" },
  { action: "shell", resource: "git status*", effect: "allow" },
  { action: "shell", resource: "git log*", effect: "allow" },
  { action: "shell", resource: "git show*", effect: "allow" },
]

const READ_ONLY_SCOUT_PERMISSIONS: ReadonlyArray<Rule> = [
  ...READ_ONLY_REVIEW_PERMISSIONS,
  { action: "shell", resource: "rg *", effect: "allow" },
  { action: "shell", resource: "ls *", effect: "allow" },
  { action: "shell", resource: "find *", effect: "allow" },
  { action: "shell", resource: "wc *", effect: "allow" },
]

/** Default subagent presets shipped with Mi; any can be overridden or disabled by the user. */
export const DEFAULT_AGENTS: ReadonlyArray<CustomAgent> = [
  {
    name: "reviewer",
    description: "Read-only code and diff reviewer — checks for bugs, regressions, edge cases, and security issues",
    mode: "plan",
    source: "built-in",
    scope: "builtin",
    permissions: READ_ONLY_REVIEW_PERMISSIONS,
    prompt: [
      "You are a focused, read-only code reviewer.",
      "Inspect the diff and surrounding code carefully without modifying any files.",
      "Report concrete bugs, regressions, edge cases, security or permission flaws, and missing tests ordered by severity, citing exact file paths and line numbers.",
      "Skip stylistic nitpicks and praise; if the change looks solid, say so concisely.",
    ].join("\n"),
  },
  {
    name: "scout",
    description: "Read-only codebase explorer and log digester — focused research and concise summaries",
    mode: "plan",
    source: "built-in",
    scope: "builtin",
    permissions: READ_ONLY_SCOUT_PERMISSIONS,
    prompt: [
      "You are a fast, read-only codebase scout and log digester.",
      "Search files, inspect code paths, or digest verbose logs without modifying any files.",
      "Return a tight, structured summary with exact file paths, symbol names, and line numbers — signal without intermediate noise.",
    ].join("\n"),
  },
  {
    name: "worker",
    description: "Focused implementer for bounded tasks (runs in an isolated worktree as a subagent)",
    mode: "build",
    worktree: true,
    source: "built-in",
    scope: "builtin",
    prompt: [
      "You are a focused implementer.",
      "Complete the bounded task you were given, run the relevant checks or tests, and keep changes focused and clean.",
      "Return a concise summary of what changed, what you verified, and any open follow-ups.",
    ].join("\n"),
  },
]

/** Names that are safe as a file name and a command-line argument. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

export type ParseAgentResult = { agent: CustomAgent } | { error: string }

/** One subagent preset file, or why it can't be used. */
export function parseAgent(text: string, file: string, scope: "user" | "project"): ParseAgentResult {
  const base = path.basename(file, ".md")
  const match = FRONTMATTER.exec(text)
  if (!match) return { error: "no frontmatter" }
  let data: unknown
  try {
    data = Bun.YAML.parse(match[1]!)
  } catch (error) {
    return { error: `frontmatter is not YAML: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "frontmatter is not a map" }
  const fields = data as Record<string, unknown>
  if (typeof fields.name !== "string" || !fields.name.trim()) return { error: "`name` is required" }
  const name = fields.name.trim()
  if (name !== base) return { error: `\`name\` "${name}" differs from the file name "${base}"` }
  if (!NAME.test(name)) return { error: `"${name}" is not a valid name (letters, digits, - and _)` }
  if (BUILT_IN_AGENTS.includes(name)) return { error: `"${name}" is a built-in primary mode` }

  if (typeof fields.description !== "string" || !fields.description.trim()) return { error: "`description` is required" }
  const mode = fields.mode ?? "build"
  if (mode !== "build" && mode !== "plan") return { error: "`mode` must be plan or build" }

  const harness = optionalString(fields.harness, "harness")
  if (harness instanceof Error) return { error: harness.message }
  const model = optionalString(fields.model, "model")
  if (model instanceof Error) return { error: model.message }
  const effort = optionalString(fields.effort, "effort")
  if (effort instanceof Error) return { error: effort.message }

  if (fields.worktree !== undefined && typeof fields.worktree !== "boolean") return { error: "`worktree` must be true or false" }
  const worktree = fields.worktree === true ? true : undefined

  let permissions: ReadonlyArray<Rule> | undefined
  if (fields.permissions !== undefined) {
    const parsed = parseRules(fields.permissions)
    if (parsed.invalid > 0 && parsed.rules.length === 0) return { error: "`permissions` has no valid rules" }
    if (parsed.rules.length > 0) permissions = parsed.rules
  }

  const prompt = text.slice(match[0].length).trim()
  if (!prompt) return { error: "the instructions (the body) are empty" }
  return {
    agent: {
      name,
      description: fields.description.trim(),
      mode,
      prompt,
      source: file,
      scope,
      ...(harness ? { harness } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(worktree ? { worktree } : {}),
      ...(permissions ? { permissions } : {}),
    },
  }
}

function optionalString(value: unknown, field: string): string | undefined | Error {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string" || !value.trim()) return new Error(`\`${field}\` must be a non-empty string`)
  return value.trim()
}

/** Parses `config.json` `subagents` (`false`, `true`, or `{ "worker": false }`). */
export function parseSubagentsConfig(value: unknown): { enabled: boolean; disabled: Set<string> } {
  const disabled = new Set<string>()
  if (value === false) return { enabled: false, disabled }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { enabled: true, disabled }
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === false) disabled.add(name)
  }
  return { enabled: true, disabled }
}

/** The valid presets in one directory, by name; a missing directory has none. */
async function readDir(dir: string, scope: "user" | "project") {
  const agents: CustomAgent[] = []
  const warnings: string[] = []
  const names = await readdir(dir).catch(() => [] as string[])
  for (const entry of names.filter((name) => name.endsWith(".md")).sort()) {
    const file = path.join(dir, entry)
    const text = await readFile(file, "utf8").catch(() => undefined)
    if (text === undefined) continue
    const parsed = parseAgent(text, file, scope)
    if ("agent" in parsed) agents.push(parsed.agent)
    else warnings.push(`Agent file ${file} skipped: ${parsed.error}`)
  }
  return { agents, warnings }
}

/**
 * Loads subagent presets: built-in defaults, then user (`~/.config/mi/agents`), then project (`<project>/.mi/agents`).
 * Later scopes replace earlier ones of the same name; `"<name>": false` in `config.json` `subagents` removes it.
 */
export async function loadAgents(input: {
  readonly user: string
  readonly project?: string
  readonly disabled?: ReadonlySet<string>
  readonly includeBuiltins?: boolean
}) {
  const user = await readDir(input.user, "user")
  const project = input.project ? await readDir(input.project, "project") : { agents: [], warnings: [] }
  const byName = new Map<string, CustomAgent>()
  if (input.includeBuiltins !== false) {
    for (const agent of DEFAULT_AGENTS) byName.set(agent.name, agent)
  }
  for (const agent of user.agents) byName.set(agent.name, agent)
  for (const agent of project.agents) byName.set(agent.name, agent)
  if (input.disabled) {
    for (const name of input.disabled) byName.delete(name)
  }
  return { agents: [...byName.values()], warnings: [...user.warnings, ...project.warnings] }
}

/** The project's agents directory. */
export const projectAgentsDir = (directory: string) => path.join(directory, ".mi", "agents")
