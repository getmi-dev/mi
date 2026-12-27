// Mi: the slash commands the prompt offers. Mi is a control plane: its own commands run each harness's feature
// through the harness's API (compact, model, effort, mode…) so Mi's state stays in sync, and a harness command
// that does the same thing is hidden. Every other harness command passes through untouched. A few read-only views
// (`/context`, `/status`) and the plan switch are fallbacks: hidden when the harness has a command of that name.
// Mi commands carry built-in aliases (`/model`, `/resume`, `/config`, `/theme`, `/rewind`, `/worktree`…), and
// `commands` in config.json renames, aliases, or hides any command.

/** A rename (`"model"`), `false` to hide, or a new name and extra aliases. */
export type CommandOverride = string | false | { readonly name?: string; readonly aliases?: ReadonlyArray<string> }
export type CommandOverrides = Readonly<Record<string, CommandOverride>>

export type SlashSource = "mi" | "plugin" | "harness" | "skill" | "mcp"
export type SkillOrigin = "builtin" | "shared" | "project" | "harness"

export interface MiSlashCommand {
  readonly id?: string
  readonly title?: string
  readonly description?: string
  readonly plugin?: string
  readonly slash?: { readonly name: string; readonly aliases?: ReadonlyArray<string>; readonly arguments?: true }
}

export interface HarnessSlashCommand {
  readonly name: string
  readonly description?: string
  readonly source?: "harness" | "skill" | "mcp"
  readonly skillOrigin?: SkillOrigin
}

export type SlashEntry<Command extends MiSlashCommand = MiSlashCommand> =
  | {
      readonly kind: "mi"
      readonly source: "mi" | "plugin"
      readonly name: string
      readonly aliases: ReadonlyArray<string>
      readonly description?: string
      readonly arguments: boolean
      readonly command: Command
    }
  | {
      readonly kind: "harness"
      readonly source: "harness" | "skill" | "mcp"
      readonly name: string
      readonly aliases: ReadonlyArray<string>
      readonly description?: string
      /** The name the harness knows it by; a renamed command still reaches it under this one. */
      readonly harnessName: string
    }
  | {
      readonly kind: "skill"
      readonly source: "skill"
      readonly skillOrigin?: SkillOrigin
      readonly name: string
      readonly aliases: ReadonlyArray<string>
      readonly description?: string
      /** The skill name the harness knows it by; a renamed skill still reaches it under this one. */
      readonly harnessName: string
    }

/**
 * The harness commands each of Mi's commands stands for, by command ID, besides its own slash name and aliases. A
 * harness command of one of these names does the same thing behind Mi's back, so only Mi's is offered.
 */
const COVERS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "session.list": ["resume", "continue", "sessions", "session", "switch", "chat"],
  "session.new": ["new", "clear", "reset"],
  "session.clear": ["new", "clear", "reset"],
  "model.list": ["model", "models"],
  "effort.list": ["effort", "thinking", "reasoning", "variant", "variants"],
  "mode.switch": ["permissions", "permission", "approvals", "yolo", "auto", "allow-all", "always-approve"],
  "provider.connect": ["login"],
  "usage.show": ["usage", "cost", "quota", "credits"],
  "stats.show": ["stats"],
  "improve.show": ["improve"],
  "app.settings": ["config", "settings"],
  "theme.switch": ["theme", "themes"],
  "help.show": ["help"],
  "app.exit": ["exit", "quit"],
  "session.rename": ["rename", "title", "name"],
  "session.fork": ["fork", "branch"],
  "session.compact": ["compact", "compress", "summarize"],
  "session.undo": ["undo", "rewind", "checkpoint", "rollback"],
  "messages.copy": ["copy"],
  "session.export": ["export"],
  "diff.open": ["diff"],
  "session.cd": ["cd", "cwd"],
  "prompt.skills": ["skills", "skill"],
  "worktrees.open": ["worktree", "worktrees"],
}

/** Mi's fallbacks: offered only while the harness has no command of the same name. */
const FALLBACKS = new Set(["session.context", "status.show", "mode.plan"])

export interface SlashInput<Command extends MiSlashCommand> {
  readonly commands: ReadonlyArray<Command>
  readonly harness: ReadonlyArray<HarnessSlashCommand>
  /** Skills reported by the current harness, also offered as `/skill`. */
  readonly skills?: ReadonlyArray<HarnessSlashCommand>
  /** The current harness's ID, for `harness:name` overrides and UI labeling. */
  readonly harnessID?: string
  readonly overrides?: CommandOverrides
}

export interface SlashCatalog<Command extends MiSlashCommand> {
  readonly entries: ReadonlyArray<SlashEntry<Command>>
  /** Config the catalog could not apply: a name two commands claim. */
  readonly conflicts: ReadonlyArray<string>
  /** The active harness's ID, when known. */
  readonly harnessID?: string
}

const unique = (values: ReadonlyArray<string>) => values.filter((value, index) => value && values.indexOf(value) === index)

/** Applies an override to a name and its aliases; undefined when it hides the command. */
function override(name: string, aliases: ReadonlyArray<string>, value: CommandOverride | undefined) {
  if (value === undefined) return { name, aliases }
  if (value === false) return undefined
  if (typeof value === "string") return { name: value, aliases: value === name ? aliases : [name, ...aliases] }
  const renamed = value.name?.trim() || name
  return { name: renamed, aliases: [...(renamed === name ? [] : [name]), ...aliases, ...(value.aliases ?? [])] }
}

/** Which commands the prompt offers for the current harness, deduplicated and renamed. */
export function slashCatalog<Command extends MiSlashCommand>(input: SlashInput<Command>): SlashCatalog<Command> {
  const overrides = input.overrides ?? {}
  const reported = new Set(input.harness.map((command) => command.name))
  const conflicts: string[] = []
  const taken = new Set<string>()
  const entries: SlashEntry<Command>[] = []

  // A name or alias goes to the first command that claims it; a primary name already taken drops the command.
  const claim = (name: string, aliases: ReadonlyArray<string>, label: string) => {
    if (taken.has(name)) {
      conflicts.push(`/${name} (${label})`)
      return undefined
    }
    const free = unique(aliases).filter((alias) => alias !== name && !taken.has(alias))
    for (const value of [name, ...free]) taken.add(value)
    return free
  }

  const visibleIds: string[] = []
  for (const command of input.commands) {
    const slash = command.slash
    if (!slash) continue
    const id = command.id ?? ""
    if (FALLBACKS.has(id) && [slash.name, ...(COVERS[id] ?? [])].some((name) => reported.has(name))) continue
    const named = override(slash.name, slash.aliases ?? [], overrides[slash.name])
    if (!named) continue
    const aliases = claim(named.name, named.aliases, command.plugin ? `plugin:${command.plugin}` : "Mi")
    if (!aliases) continue
    if (!FALLBACKS.has(id)) visibleIds.push(id)
    entries.push({
      kind: "mi",
      source: command.plugin ? "plugin" : "mi",
      name: named.name,
      aliases,
      description: command.description ?? command.title,
      arguments: slash.arguments === true,
      command,
    })
  }

  const covered = new Set(visibleIds.flatMap((id) => COVERS[id] ?? []))
  for (const command of input.harness) {
    const name = command.name.replace(/^\//, "")
    if (!name || covered.has(name)) continue
    const value = (input.harnessID ? overrides[`${input.harnessID}:${name}`] : undefined) ?? overrides[name]
    // A harness command Mi already offers under that name is the same command twice: Mi's stays.
    if (value === undefined && taken.has(name)) continue
    const named = override(name, [], value)
    if (!named) continue
    const aliases = claim(named.name, named.aliases, input.harnessID ?? "harness")
    if (!aliases) continue
    entries.push({
      kind: "harness",
      source: command.source ?? "harness",
      name: named.name,
      aliases,
      description: command.description,
      harnessName: name,
    })
  }

  for (const skill of input.skills ?? []) {
    const name = skill.name.replace(/^\//, "")
    if (!name) continue
    const value = (input.harnessID ? overrides[`${input.harnessID}:${name}`] : undefined) ?? overrides[name]
    if (value === undefined && taken.has(name)) continue
    const named = override(name, [], value)
    if (!named) continue
    const aliases = claim(named.name, named.aliases, "skill")
    if (!aliases) continue
    entries.push({
      kind: "skill",
      source: "skill",
      ...(skill.skillOrigin ? { skillOrigin: skill.skillOrigin } : {}),
      name: named.name,
      aliases,
      description: skill.description,
      harnessName: name,
    })
  }

  return { entries, conflicts, ...(input.harnessID ? { harnessID: input.harnessID } : {}) }
}

/** The entry a typed `/name` runs, by name or alias. */
export function findSlash<Command extends MiSlashCommand>(entries: ReadonlyArray<SlashEntry<Command>>, name: string) {
  return entries.find((entry) => entry.name === name) ?? entries.find((entry) => entry.aliases.includes(name))
}
