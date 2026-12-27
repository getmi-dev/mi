// `mi skills [status|sync|toggle|enable|disable|adopt|unlink]`: manage Mi built-in skills and sync
// `~/.agents/skills` (configurable via `skills.source`) across installed harnesses.
import os from "node:os"
import { parseArgs } from "node:util"
import {
  adoptSkill,
  formatSkillsStatus,
  inspectSkills,
  miDirs,
  readSkillsConfigFile,
  resolveConfigFile,
  shortenHome,
  syncSkills,
  toggleSkill,
  unlinkSkills,
  type SkillsOptions,
} from "@mi-code/core"

export const SKILLS_HELP = `mi skills [command] [options]

Manage built-in Mi skills (mi-commit, mi-pr, mi-pr-review, mi-1password, mi-improve) and sync shared skills
from ~/.agents/skills (configurable via skills.source) across installed harnesses.

Commands:
  status                        Show skills, built-ins, and per-harness sync/drift state (default)
  sync                          Link enabled built-ins and mirror shared skills to harnesses
  toggle <name>                 Toggle a built-in or shared skill on/off and re-sync
  enable <name>                 Enable a built-in or shared skill and re-sync
  disable <name>                Disable a built-in or shared skill and re-sync
  adopt <harness[:skill]|path>  Pull harness-local skill(s) into ~/.agents/skills
  unlink                        Remove Mi-managed symlinks without touching user skills

Options:
      --harness <id>            Target one or more harnesses (repeatable or comma-separated)
      --backup                  Back up existing unmanaged/foreign dirs to *.bak before replacing
      --force                   Overwrite unmanaged/foreign targets without backing up
      --move                    Move instead of copying when adopting from a harness directory
      --dry-run                 Show planned actions without modifying files
      --json                    Output machine-readable JSON
  -h, --help                    Show this help`

export interface RunSkillsOptions {
  readonly configDir?: string
  readonly dataDir?: string
  readonly home?: string
  readonly env?: NodeJS.ProcessEnv
  readonly which?: (binary: string) => string | null | undefined
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
}

export function runSkills(argv: ReadonlyArray<string>, overrides: RunSkillsOptions = {}): number {
  const out = overrides.stdout ?? ((text: string) => console.log(text))
  const err = overrides.stderr ?? ((text: string) => console.error(text))

  if (argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    out(SKILLS_HELP)
    return 0
  }

  let command = "status"
  let rest = [...argv]
  if (rest[0] && !rest[0].startsWith("-")) {
    command = rest[0]
    rest = rest.slice(1)
  }

  if (!["status", "sync", "toggle", "enable", "disable", "adopt", "unlink"].includes(command)) {
    err(`mi skills: unknown command "${command}" (use status, sync, toggle, enable, disable, adopt, or unlink)`)
    return 2
  }

  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        harness: { type: "string", multiple: true },
        backup: { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        move: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
  } catch (error) {
    err(`mi skills: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  if (parsed.values.help) {
    out(SKILLS_HELP)
    return 0
  }

  const env = overrides.env ?? process.env
  const home = overrides.home ?? os.homedir()
  const dirs = miDirs(env, home)
  const configDir = overrides.configDir ?? dirs.config
  const dataDir = overrides.dataDir ?? dirs.data
  const configFile = resolveConfigFile(configDir)
  const { config, customHarnessNames } = readSkillsConfigFile(configFile)

  const baseOptions: SkillsOptions = {
    configDir,
    dataDir,
    home,
    env,
    config,
    customHarnessNames,
    ...(overrides.which ? { which: overrides.which } : {}),
  }

  const rawHarnesses = (parsed.values.harness as string[] | undefined) ?? []
  const harnesses = rawHarnesses
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean)
  const asJson = parsed.values.json === true
  const backup = parsed.values.backup === true
  const force = parsed.values.force === true
  const move = parsed.values.move === true
  const dryRun = parsed.values["dry-run"] === true

  try {
    if (command === "status") {
      if (parsed.positionals.length > 0) {
        err(`mi skills status: unexpected argument "${parsed.positionals[0]}"`)
        return 2
      }
      const report = inspectSkills(baseOptions)
      out(asJson ? JSON.stringify(report, null, 2) : formatSkillsStatus(report, home))
      return 0
    }

    if (command === "toggle" || command === "enable" || command === "disable") {
      if (parsed.positionals.length !== 1) {
        err(`mi skills ${command}: provide a skill name (e.g. \`mi-pr\`)`)
        return 2
      }
      const wanted = command === "enable" ? true : command === "disable" ? false : undefined
      const result = toggleSkill(parsed.positionals[0]!, wanted, { ...baseOptions, configFile })
      if (asJson) {
        out(JSON.stringify(result, null, 2))
      } else {
        out(`${result.enabled ? "Enabled" : "Disabled"} ${result.kind === "builtin" ? "built-in " : ""}skill ${result.name}.`)
      }
      return 0
    }

    if (command === "adopt") {
      if (parsed.positionals.length !== 1) {
        err("mi skills adopt: provide a harness ID (`claude`), `<harness>:<skill>`, or a skill directory path")
        return 2
      }
      const results = adoptSkill(parsed.positionals[0]!, { ...baseOptions, backup, force, move })
      if (asJson) {
        out(JSON.stringify(results, null, 2))
      } else {
        for (const item of results) {
          const backupNote = item.backupPath ? ` (backed up previous to ${shortenHome(item.backupPath, home)})` : ""
          out(`Adopted ${item.name}: ${shortenHome(item.fromPath, home)} -> ${shortenHome(item.destPath, home)}${backupNote}`)
        }
        out("Run `mi skills sync` to link across installed harnesses.")
      }
      return 0
    }

    if (command === "sync") {
      if (parsed.positionals.length > 0) {
        err(`mi skills sync: unexpected argument "${parsed.positionals[0]}"`)
        return 2
      }
      const result = syncSkills({
        ...baseOptions,
        ...(harnesses.length > 0 ? { harnesses } : {}),
        backup,
        force,
        dryRun,
      })
      if (asJson) {
        out(JSON.stringify(result, null, 2))
      } else if (result.actions.length === 0) {
        out("No skills or harnesses to sync.")
      } else {
        if (dryRun) out("Dry run (no files modified):")
        const changed = result.actions.filter((a) => a.action !== "unchanged")
        if (changed.length === 0) {
          out("All enabled skills and harnesses are already synced.")
        } else {
          for (const action of changed) {
            const dest = shortenHome(action.targetPath, home)
            const backupNote = action.backupPath ? ` [backup: ${shortenHome(action.backupPath, home)}]` : ""
            const reasonNote = action.reason ? ` — ${action.reason}` : ""
            out(`  ${action.action.padEnd(9)} ${action.target.padEnd(11)} ${action.skill.padEnd(18)} ${dest}${backupNote}${reasonNote}`)
          }
        }
      }
      return 0
    }

    // unlink
    if (parsed.positionals.length > 0) {
      err(`mi skills unlink: unexpected argument "${parsed.positionals[0]}"`)
      return 2
    }
    const result = unlinkSkills({
      ...baseOptions,
      ...(harnesses.length > 0 ? { harnesses } : {}),
      dryRun,
    })
    if (asJson) {
      out(JSON.stringify(result, null, 2))
    } else if (result.actions.length === 0) {
      out("No Mi-managed skill symlinks found.")
    } else {
      if (dryRun) out("Dry run (no files modified):")
      for (const action of result.actions) {
        out(`  ${action.action.padEnd(9)} ${action.target.padEnd(11)} ${action.skill.padEnd(18)} ${shortenHome(action.targetPath, home)}`)
      }
    }
    return 0
  } catch (error) {
    err(`mi skills: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}
