// `mi instructions [status|sync|adopt|unlink]`: sync `~/.config/mi/AGENTS.md` (and optional
// `~/.config/mi/AGENTS.<harness>.md` sidecars) to each harness's global instructions location.
import os from "node:os"
import { parseArgs } from "node:util"
import {
  InstructionsArgumentError,
  adoptInstructions,
  formatInstructionsStatus,
  inspectInstructions,
  miDirs,
  readInstructionsConfigFile,
  resolveConfigFile,
  shortenHome,
  syncInstructions,
  unlinkInstructions,
  type InstructionsOptions,
} from "@mi-code/core"

export function formatInstructionsHelp(configDirDisplay = "~/.config/mi"): string {
  return `mi instructions [command] [options]

Sync global AGENTS.md (resolved from instructions.source in config.json, else
${configDirDisplay}/AGENTS.md when present, else ~/.agents/AGENTS.md) and optional
${configDirDisplay}/AGENTS.<harness>.md sidecars into each installed harness.

Commands:
  status                    Show source, sidecars, and per-harness link/drift state (default)
  sync                      Symlink safe targets and render combined files for sidecars
  adopt <harness|path>      Seed the resolved source AGENTS.md from an existing file or harness
  unlink                    Remove Mi-managed symlinks and generated files

Options:
      --harness <id>        Target one or more harnesses (repeatable or comma-separated)
      --backup              Back up existing unmanaged/foreign/drifted files to *.bak before replacing
      --force               Overwrite unmanaged/foreign/drifted files without backing up
      --dry-run             Show planned actions without modifying files
      --json                Output machine-readable JSON
  -h, --help                Show this help`
}

export const INSTRUCTIONS_HELP = formatInstructionsHelp()

export interface RunInstructionsOptions {
  readonly configDir?: string
  readonly dataDir?: string
  readonly home?: string
  readonly env?: NodeJS.ProcessEnv
  readonly which?: (binary: string) => string | null | undefined
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
}

export function runInstructions(argv: ReadonlyArray<string>, overrides: RunInstructionsOptions = {}): number {
  const out = overrides.stdout ?? ((text: string) => console.log(text))
  const err = overrides.stderr ?? ((text: string) => console.error(text))

  const env = overrides.env ?? process.env
  const home = overrides.home ?? os.homedir()
  const dirs = miDirs(env, home)
  const configDir = overrides.configDir ?? dirs.config
  const dataDir = overrides.dataDir ?? dirs.data
  const helpText = formatInstructionsHelp(shortenHome(configDir, home))

  if (argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    out(helpText)
    return 0
  }

  let command = "status"
  let rest = [...argv]
  if (rest[0] && !rest[0].startsWith("-")) {
    command = rest[0]
    rest = rest.slice(1)
  }

  if (!["status", "sync", "adopt", "unlink"].includes(command)) {
    err(`mi instructions: unknown command "${command}" (use status, sync, adopt, or unlink)`)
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
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
  } catch (error) {
    err(`mi instructions: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  if (parsed.values.help) {
    out(helpText)
    return 0
  }

  const { config, source, customHarnessNames } = readInstructionsConfigFile(resolveConfigFile(configDir))

  const baseOptions: InstructionsOptions = {
    configDir,
    dataDir,
    home,
    env,
    ...(source ? { source } : {}),
    config,
    customHarnessNames,
    ...(overrides.which ? { which: overrides.which } : {}),
  }

  const rawHarnesses = (parsed.values.harness as string[] | undefined) ?? []
  const harnesses = rawHarnesses
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean)
  if (rawHarnesses.length > 0 && harnesses.length === 0) {
    err("mi instructions: --harness requires a harness ID")
    return 2
  }
  const asJson = parsed.values.json === true
  const backup = parsed.values.backup === true
  const force = parsed.values.force === true
  const dryRun = parsed.values["dry-run"] === true

  try {
    if (command === "status") {
      if (parsed.positionals.length > 0) {
        err(`mi instructions status: unexpected argument "${parsed.positionals[0]}"`)
        return 2
      }
      const report = inspectInstructions(baseOptions)
      if (harnesses.length > 0) {
        const known = new Set(report.targets.map((t) => t.id))
        for (const id of harnesses) {
          if (!known.has(id)) {
            throw new InstructionsArgumentError(
              `Unknown harness "${id}" for instructions status. Known: ${report.targets.map((t) => t.id).join(", ")}`,
            )
          }
        }
      }
      out(asJson ? JSON.stringify(report, null, 2) : formatInstructionsStatus(report, home))
      return 0
    }

    if (command === "adopt") {
      if (parsed.positionals.length !== 1) {
        err("mi instructions adopt: provide a harness ID (e.g. `claude`) or file path")
        return 2
      }
      const result = adoptInstructions(parsed.positionals[0]!, { ...baseOptions, backup, force })
      if (asJson) {
        out(JSON.stringify(result, null, 2))
      } else {
        const backupNote = result.backupPath ? ` (backed up previous file to ${shortenHome(result.backupPath, home)})` : ""
        out(
          `Adopted ${shortenHome(result.fromPath, home)} -> ${shortenHome(result.sourcePath, home)} (${result.bytes} bytes)${backupNote}.`,
        )
        out("Run `mi instructions sync` to link installed harnesses (or `--backup` to replace existing files).")
      }
      return 0
    }

    if (command === "sync") {
      if (parsed.positionals.length > 0) {
        err(`mi instructions sync: unexpected argument "${parsed.positionals[0]}"`)
        return 2
      }
      const result = syncInstructions({
        ...baseOptions,
        ...(harnesses.length > 0 ? { harnesses } : {}),
        backup,
        force,
        dryRun,
      })
      if (asJson) {
        out(JSON.stringify(result, null, 2))
      } else if (result.actions.length === 0) {
        out("No enabled harnesses to sync.")
      } else {
        if (dryRun) out("Dry run (no files modified):")
        for (const action of result.actions) {
          const dest = shortenHome(action.targetPath, home)
          const modeLabel = action.mode === "generated" ? " (generated)" : action.mode === "direct" ? " (direct)" : ""
          const backupNote = action.backupPath ? ` [backup: ${shortenHome(action.backupPath, home)}]` : ""
          const reasonNote = action.reason ? ` — ${action.reason}` : ""
          out(`  ${action.action.padEnd(9)} ${action.id.padEnd(11)} ${dest}${modeLabel}${backupNote}${reasonNote}`)
        }
      }
      return 0
    }

    // unlink
    if (parsed.positionals.length > 0) {
      err(`mi instructions unlink: unexpected argument "${parsed.positionals[0]}"`)
      return 2
    }
    const result = unlinkInstructions({
      ...baseOptions,
      ...(harnesses.length > 0 ? { harnesses } : {}),
      dryRun,
    })
    if (asJson) {
      out(JSON.stringify(result, null, 2))
    } else if (result.actions.length === 0) {
      out("No Mi-managed instruction symlinks found.")
    } else {
      if (dryRun) out("Dry run (no files modified):")
      for (const action of result.actions) {
        const dest = shortenHome(action.targetPath, home)
        const reasonNote = action.reason ? ` — ${action.reason}` : ""
        out(`  ${action.action.padEnd(9)} ${action.id.padEnd(11)} ${dest}${reasonNote}`)
      }
    }
    return 0
  } catch (error) {
    err(`mi instructions: ${error instanceof Error ? error.message : String(error)}`)
    return error instanceof InstructionsArgumentError ? 2 : 1
  }
}
