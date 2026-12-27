// Mi's permission rules, applied to every harness's tool calls.
//
// A rule names an action (`shell`, `read`, `edit`, `webfetch`, …) and a resource pattern; `*` matches any text and
// `?` one character, and a pattern ending in ` *` also matches without that tail (`rm *` matches `rm`). The last
// matching rule wins: mode defaults, then the user's rules, then the project's. A request naming several resources
// takes the strictest result: deny, then ask, then allow. Nothing matching asks. Rules approved for a session
// ("Allow always") only settle what would otherwise ask.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Subject } from "./subject"

export type Effect = "allow" | "deny" | "ask"
export type SandboxMode = "auto" | "workspace-write" | "read-only" | "off"

export interface SandboxConfig {
  readonly mode: SandboxMode
  readonly network?: boolean
  readonly writable?: ReadonlyArray<string>
}

export interface ResolvedSandbox {
  readonly mode: "workspace-write" | "read-only" | "off"
  readonly network: boolean
  readonly writable: ReadonlyArray<string>
}

const SANDBOX_MODES: ReadonlyArray<SandboxMode> = ["auto", "workspace-write", "read-only", "off"]

export function parseSandbox(value: unknown): SandboxConfig {
  if (typeof value === "string" && SANDBOX_MODES.includes(value as SandboxMode)) {
    return { mode: value as SandboxMode }
  }
  if (isRecord(value)) {
    const mode = typeof value.mode === "string" && SANDBOX_MODES.includes(value.mode as SandboxMode) ? (value.mode as SandboxMode) : "auto"
    const network = typeof value.network === "boolean" ? value.network : undefined
    const writable = Array.isArray(value.writable)
      ? value.writable.filter((item): item is string => typeof item === "string" && item.trim() !== "")
      : undefined
    return { mode, ...(network !== undefined ? { network } : {}), ...(writable?.length ? { writable } : {}) }
  }
  return { mode: "auto" }
}

const expandHome = (file: string) => (file === "~" ? os.homedir() : file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file)

export function resolveSandbox(config: SandboxConfig, access: "full" | "project"): ResolvedSandbox {
  const mode = config.mode === "auto" ? (access === "full" ? "off" : "workspace-write") : config.mode
  const network = config.network ?? (mode === "off")
  const writable = (config.writable ?? []).map((entry) => expandHome(entry.trim()))
  return { mode, network, writable }
}

export interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: Effect
}

export type Ruleset = ReadonlyArray<Rule>

/** What a session does with actions no rule matches. Rules always win over it. */
export type Mode = "ask" | "accept-edits" | "full-access"
export const MODES: ReadonlyArray<Mode> = ["ask", "accept-edits", "full-access"]

/**
 * Reading and searching the project is free except `.env` files (while `.env.example` stays allowed). Files outside
 * the project still need `external_directory`, which asks.
 */
const READS: Ruleset = [
  { action: "read", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
]

/**
 * Read-only file and repository inspection shell commands allowed in read-only presets and plan-mode fallback.
 * File-reading commands (`cat`, `head`, `tail`, `nl`, `wc`) still undergo `read` / `external_directory` checks via
 * `subjectFor`, and output redirections / in-place flags still undergo `edit` checks.
 */
export const READ_ONLY_INSPECTION_SHELL_RULES: Ruleset = [
  { action: "shell", resource: "git diff*", effect: "allow" },
  { action: "shell", resource: "git status*", effect: "allow" },
  { action: "shell", resource: "git log*", effect: "allow" },
  { action: "shell", resource: "git show*", effect: "allow" },
  { action: "shell", resource: "git ls-files*", effect: "allow" },
  { action: "shell", resource: "git rev-parse*", effect: "allow" },
  { action: "shell", resource: "git grep*", effect: "allow" },
  { action: "shell", resource: "git blame*", effect: "allow" },
  { action: "shell", resource: "cat *", effect: "allow" },
  { action: "shell", resource: "head *", effect: "allow" },
  { action: "shell", resource: "tail *", effect: "allow" },
  { action: "shell", resource: "nl *", effect: "allow" },
  { action: "shell", resource: "sed -n *", effect: "allow" },
  { action: "shell", resource: "rg *", effect: "allow" },
  { action: "shell", resource: "ls *", effect: "allow" },
  { action: "shell", resource: "find *", effect: "allow" },
  { action: "shell", resource: "wc *", effect: "allow" },
  { action: "shell", resource: "pwd *", effect: "allow" },
]

/** Host-level mutating actions always denied in plan mode and read-only sandboxes, even in full-access. */
export const PLAN_MUTATION_PERMISSIONS: Ruleset = [
  { action: "git.worktree", resource: "*", effect: "deny" },
  { action: "sudo", resource: "*", effect: "deny" },
]

/** Host-level permission floor enforced when `sandbox.mode === "workspace-write"`, even in full-access. */
export const SANDBOX_WORKSPACE_WRITE_PERMISSIONS: Ruleset = [{ action: "sudo", resource: "*", effect: "deny" }]

/** Write and host-mutation floor enforced when `sandbox.mode === "read-only"`, even in full-access. */
export const SANDBOX_READ_ONLY_PERMISSIONS: Ruleset = [
  { action: "edit", resource: "*", effect: "deny" },
  ...PLAN_MUTATION_PERMISSIONS,
]

/** Permission tightening rules for a resolved OS sandbox, or undefined when unsandboxed. */
export function sandboxPermissions(sandbox: ResolvedSandbox | undefined): Ruleset | undefined {
  if (!sandbox || sandbox.mode === "off") return undefined
  return sandbox.mode === "read-only" ? SANDBOX_READ_ONLY_PERMISSIONS : SANDBOX_WORKSPACE_WRITE_PERMISSIONS
}

/** Full read-only floor enforced when plan mode runs on a driver without native plan-mode enforcement. */
export const PLAN_READ_ONLY_PERMISSIONS: Ruleset = [
  { action: "edit", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "deny" },
  ...READ_ONLY_INSPECTION_SHELL_RULES,
  ...PLAN_MUTATION_PERMISSIONS,
]

/** The built-in rules of each mode, which every configured rule comes after. */
export const MODE_RULES: Record<Mode, Ruleset> = {
  ask: READS,
  "accept-edits": [...READS, { action: "edit", resource: "*", effect: "allow" }],
  "full-access": [{ action: "*", resource: "*", effect: "allow" }],
}

/** A mode by its name. */
export function modeOf(value: unknown): Mode | undefined {
  if (typeof value !== "string") return undefined
  return MODES.includes(value as Mode) ? (value as Mode) : undefined
}

/** Actions whose resources are file paths; on macOS and Windows they match without case, as their file systems do. */
export const PATH_ACTIONS = ["external_directory", "read", "edit"]

export function ignoresCase(action: string, platform: string = process.platform) {
  return platform === "win32" || (platform === "darwin" && PATH_ACTIONS.includes(action))
}

/** Wildcard match (`*` spans any text, `?` one character, trailing ` *` also matches without that tail). */
export function matches(input: string, pattern: string, ignoreCase = false) {
  const normalized = input.replaceAll("\\", "/")
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"
  return new RegExp("^" + escaped + "$", ignoreCase ? "si" : "s").test(normalized)
}

export interface Policy {
  /** Last match wins: mode rules, user, project, projectLocal. */
  readonly rules: Ruleset
  /** User rules whose effective `deny` can never be loosened by project or agent rules. */
  readonly user?: Ruleset
  /** Sandbox tightening rules (e.g. `read-only` sandbox): can tighten (`deny` or `ask`), never loosen. */
  readonly sandbox?: Ruleset
  /** Plan-mode tightening rules: can tighten (`deny` or `ask`) the session policy, never loosen it. */
  readonly plan?: Ruleset
  /** Agent preset rules: can tighten (`deny` or `ask`) the session policy, never loosen it. */
  readonly agent?: Ruleset
  /** Rules the user approved for the session; they settle requests the rules leave at ask. */
  readonly approved?: Ruleset
}

export interface Evaluation {
  readonly effect: Effect
  /** The rule that decided, when one did. */
  readonly rule?: Rule
}

function matchLast(rules: Ruleset, action: string, resource: string, platform?: string) {
  const ignoreCase = ignoresCase(action, platform)
  return rules.findLast((rule) => matches(action, rule.action) && matches(resource, rule.resource, ignoreCase))
}

/** One resource. User `deny` always wins; sandbox, plan, and agent rules can only tighten (`deny`/`ask`), never loosen. */
export function evaluate(policy: Policy, action: string, resource: string, platform?: string): Evaluation {
  if (policy.user?.length) {
    const userRule = matchLast(policy.user, action, resource, platform)
    if (userRule?.effect === "deny") return { effect: "deny", rule: userRule }
  }
  const sandboxRule = policy.sandbox?.length ? matchLast(policy.sandbox, action, resource, platform) : undefined
  if (sandboxRule?.effect === "deny") return { effect: "deny", rule: sandboxRule }
  const planRule = policy.plan?.length ? matchLast(policy.plan, action, resource, platform) : undefined
  if (planRule?.effect === "deny") return { effect: "deny", rule: planRule }
  const agentRule = policy.agent?.length ? matchLast(policy.agent, action, resource, platform) : undefined
  if (agentRule?.effect === "deny") return { effect: "deny", rule: agentRule }
  const rule = matchLast(policy.rules, action, resource, platform)
  const base: Evaluation =
    rule && rule.effect !== "ask" ? { effect: rule.effect, rule } : { effect: "ask", ...(rule ? { rule } : {}) }
  if (base.effect === "deny") return base
  const askRule =
    sandboxRule?.effect === "ask"
      ? sandboxRule
      : planRule?.effect === "ask"
        ? planRule
        : agentRule?.effect === "ask"
          ? agentRule
          : undefined
  const tightened: Evaluation = askRule ? { effect: "ask", rule: askRule } : base
  if (tightened.effect === "allow") return tightened
  const approved = policy.approved ? matchLast(policy.approved, action, resource, platform) : undefined
  if (approved) return { effect: approved.effect, rule: approved }
  return tightened
}

/** Every resource of a request: any deny denies, else any ask asks. A request without resources is allowed. */
export function evaluateAll(
  policy: Policy,
  action: string,
  resources: ReadonlyArray<string>,
  platform?: string,
): Evaluation {
  const results = resources.map((resource) => evaluate(policy, action, resource, platform))
  return results.find((result) => result.effect === "deny") ?? results.find((result) => result.effect === "ask") ?? { effect: "allow", ...(results[0]?.rule ? { rule: results[0].rule } : {}) }
}

/** Whether a deny rule could apply to some resource of `action`. */
export const hasDeny = (rules: Ruleset, action: string) =>
  rules.some((rule) => rule.effect === "deny" && matches(action, rule.action))

function isBlanketDeniedIn(rules: Ruleset | undefined, action: string, platform?: string): boolean {
  if (!rules?.length) return false
  const ignoreCase = ignoresCase(action, platform)
  let denyIndex = -1
  for (let index = rules.length - 1; index >= 0; index--) {
    const rule = rules[index]!
    if (matches(action, rule.action) && matches("*", rule.resource, ignoreCase)) {
      if (rule.effect === "deny") denyIndex = index
      break
    }
  }
  if (denyIndex === -1) return false
  for (let index = denyIndex + 1; index < rules.length; index++) {
    const rule = rules[index]!
    if (matches(action, rule.action) && rule.effect !== "deny") return false
  }
  return true
}

/**
 * Whether `action` is denied for every resource with no narrower allow/ask exception afterwards.
 * Used to omit tools (like `sudo`) that can never run under the current policy.
 */
export function isBlanketDenied(policy: Policy, action: string, platform?: string): boolean {
  return (
    isBlanketDeniedIn(policy.user, action, platform) ||
    isBlanketDeniedIn(policy.sandbox, action, platform) ||
    isBlanketDeniedIn(policy.plan, action, platform) ||
    isBlanketDeniedIn(policy.agent, action, platform) ||
    isBlanketDeniedIn(policy.rules, action, platform)
  )
}

/** The rule as it reads in messages: `shell "rm *"`. */
export const describe = (rule: Pick<Rule, "action" | "resource">) => `${rule.action} "${rule.resource}"`

// ── Configuration ─────────────────────────────────────────────────────────────────────────────

const EFFECTS: ReadonlyArray<Effect> = ["allow", "deny", "ask"]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isEffect(value: unknown): value is Effect {
  return typeof value === "string" && EFFECTS.includes(value as Effect)
}

/**
 * The rules in a config value: an action map `{ [action]: effect | { [resource]: effect } }`,
 * or wrapped in `{ "permissions": ... }`. Entries that aren't valid rules are skipped and reported in `invalid`.
 */
export function parseRules(value: unknown): { rules: Rule[]; invalid: number } {
  if (value === undefined || value === null) return { rules: [], invalid: 0 }
  const inner =
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    Object.hasOwn(value, "permissions") &&
    typeof value.permissions !== "string"
      ? value.permissions
      : value
  if (inner === undefined || inner === null) return { rules: [], invalid: 0 }

  if (isRecord(inner)) {
    const rules: Rule[] = []
    let invalid = 0
    for (const [action, entry] of Object.entries(inner)) {
      if (!action.trim()) {
        invalid++
        continue
      }
      if (isEffect(entry)) {
        rules.push({ action, resource: "*", effect: entry })
        continue
      }
      if (isRecord(entry)) {
        for (const [resource, effect] of Object.entries(entry)) {
          if (resource.trim() && isEffect(effect)) rules.push({ action, resource, effect })
          else invalid++
        }
        continue
      }
      invalid++
    }
    return { rules, invalid }
  }

  return { rules: [], invalid: 1 }
}

/** The policy of a session: mode, user, shared project, local project, sandbox, plan, and agent preset rules. */
export const policyFor = (input: {
  mode: Mode
  user?: Ruleset
  project?: Ruleset
  projectLocal?: Ruleset
  sandbox?: Ruleset
  plan?: Ruleset
  agent?: Ruleset
  approved?: Ruleset
}): Policy => ({
  rules: [
    ...MODE_RULES[input.mode],
    ...(input.user ?? []),
    ...(input.project ?? []),
    ...(input.projectLocal ?? []),
  ],
  ...(input.user?.length ? { user: input.user } : {}),
  ...(input.sandbox?.length ? { sandbox: input.sandbox } : {}),
  ...(input.plan?.length ? { plan: input.plan } : {}),
  ...(input.agent?.length ? { agent: input.agent } : {}),
  ...(input.approved?.length ? { approved: input.approved } : {}),
})

/** The effect of a call under a policy: external directories, action itself, and inferred shell reads/writes. */
export function judge(policy: Policy, subject: Subject, platform?: string): Evaluation & { reason?: string } {
  const external = [...subject.external, ...(subject.reads?.external ?? []), ...(subject.writes?.external ?? [])]
  const outside = external.length ? evaluateAll(policy, "external_directory", external, platform) : undefined
  const action = evaluateAll(policy, subject.action, subject.resources, platform)
  // Elevated commands also obey `shell` deny rules so a user's shell deny floor cannot be bypassed via `sudo`.
  const shellDeny =
    subject.action === "sudo" && subject.resources.length
      ? evaluateAll(policy, "shell", subject.resources, platform)
      : undefined
  const reads = subject.reads?.resources.length ? evaluateAll(policy, "read", subject.reads.resources, platform) : undefined
  const writes = subject.writes?.resources.length ? evaluateAll(policy, "edit", subject.writes.resources, platform) : undefined
  // Shell reads/writes check `read`/`edit` too; their `allow` never loosens what the `shell` rule said.
  const results = [
    outside,
    action,
    shellDeny?.effect === "deny" ? shellDeny : undefined,
    reads?.effect === "allow" ? undefined : reads,
    writes?.effect === "allow" ? undefined : writes,
  ].filter((item) => item !== undefined)
  const result = results.find((item) => item.effect === "deny") ?? results.find((item) => item.effect === "ask") ?? action
  if (result.effect !== "allow") return result
  if (subject.askReason) return { effect: "ask", reason: subject.askReason }
  // A command Mi can't split could hide a denied command, file read/write, or external directory access.
  if (subject.unverifiable) {
    const actions =
      subject.action === "shell"
        ? ["shell", "read", "edit", "external_directory"]
        : subject.action === "sudo"
          ? ["sudo", "shell", "read", "edit", "external_directory"]
          : [subject.action]
    const anyDeny = (rules: Ruleset | undefined) =>
      Boolean(rules && actions.some((act) => hasDeny(rules, act)))
    if (
      anyDeny(policy.rules) ||
      anyDeny(policy.user) ||
      anyDeny(policy.sandbox) ||
      anyDeny(policy.plan) ||
      anyDeny(policy.agent)
    ) {
      return { effect: "ask", reason: subject.unverifiable }
    }
  }
  return result
}

export const blockedMessage = (rule: Pick<Rule, "action" | "resource"> | undefined) =>
  `Blocked by Mi permission rule ${rule ? describe(rule) : ""}`.trim()

/** Persists permission rules to `config.json` (wrapped under `permissions`) or `.mi/permissions.local.json`. */
export function persistRules(
  file: string,
  entries: ReadonlyArray<Rule>,
  options?: { readonly wrapped?: boolean },
): void {
  if (entries.length === 0) return
  let root: Record<string, unknown> = {}
  try {
    const raw = readFileSync(file, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed)) root = parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
  }

  let target: Record<string, unknown>
  if (options?.wrapped) {
    if (isRecord(root.permissions)) {
      target = root.permissions
    } else {
      target = {}
      root.permissions = target
    }
  } else if (Object.keys(root).length === 1 && isRecord(root.permissions)) {
    target = root.permissions
  } else {
    target = root
  }

  for (const entry of entries) applyRuleToMap(target, entry)

  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(root, null, 2) + "\n")
    renameSync(tmp, file)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

function applyRuleToMap(target: Record<string, unknown>, rule: Rule) {
  const existing = target[rule.action]
  if (isRecord(existing)) {
    existing[rule.resource] = rule.effect
    return
  }
  if (isEffect(existing)) {
    if (rule.resource === "*") {
      target[rule.action] = rule.effect
    } else {
      target[rule.action] = { "*": existing, [rule.resource]: rule.effect }
    }
    return
  }
  target[rule.action] = rule.resource === "*" ? rule.effect : { [rule.resource]: rule.effect }
}
