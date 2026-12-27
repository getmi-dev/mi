// Cross-harness global AGENTS.md sync & symlinking.
//
// Mi keeps one user-authored source file (`~/.config/mi/AGENTS.md`) plus optional per-harness
// sidecars (`~/.config/mi/AGENTS.<harness>.md`). When a harness has no non-empty sidecar, Mi
// symlinks its native global instructions path directly to `~/.config/mi/AGENTS.md` so edits take
// effect live. When a sidecar applies, Mi renders a combined file under
// `~/.local/share/mi/instructions/<harness>.md` and symlinks the harness path to it.
//
// Safety invariant: Mi never silently overwrites an unmanaged regular file, foreign symlink, or
// directly edited generated file; those states are reported explicitly and require `--backup` or
// `--force` (or an explicit TUI confirmation).
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"

export class InstructionsArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InstructionsArgumentError"
  }
}

export type InstructionConfigEntry = boolean | string
export type InstructionsConfig = Readonly<Record<string, InstructionConfigEntry>>

export type InstructionLinkMode = "direct" | "generated"

export type InstructionTargetState =
  | "synced"
  | "stale"
  | "drifted"
  | "missing"
  | "unmanaged"
  | "foreign-symlink"
  | "broken-symlink"
  | "disabled"

export interface BuiltinInstructionHarness {
  readonly id: string
  readonly name: string
  readonly binaries: ReadonlyArray<string>
  readonly resolvePath: (env: NodeJS.ProcessEnv, home: string) => string
  readonly detectDirs: (env: NodeJS.ProcessEnv, home: string) => ReadonlyArray<string>
}

export interface InstructionTargetStatus {
  readonly id: string
  readonly name: string
  readonly builtin: boolean
  readonly installed: boolean
  readonly enabled: boolean
  readonly configured: "auto" | "enabled" | "disabled" | "custom-path"
  readonly targetPath: string
  readonly sidecarPath: string
  readonly hasSidecar: boolean
  readonly expectedMode: InstructionLinkMode
  readonly expectedLinkTarget: string
  readonly actualLinkTarget?: string
  readonly managed: boolean
  readonly state: InstructionTargetState
  readonly detail?: string
  readonly syncedAt?: number
}

export interface InstructionsStatusReport {
  readonly sourcePath: string
  readonly sourceExists: boolean
  readonly generatedDir: string
  readonly sidecars: ReadonlyArray<{ readonly harness: string; readonly path: string; readonly empty: boolean }>
  readonly targets: ReadonlyArray<InstructionTargetStatus>
  readonly driftCount: number
  readonly staleCount: number
  readonly managedBrokenOrDrifted: ReadonlyArray<InstructionTargetStatus>
}

export type SyncActionKind = "linked" | "updated" | "unchanged" | "skipped" | "unlinked"

export interface InstructionSyncAction {
  readonly id: string
  readonly name: string
  readonly targetPath: string
  readonly action: SyncActionKind
  readonly mode?: InstructionLinkMode
  readonly linkTarget?: string
  readonly backupPath?: string
  readonly reason?: string
}

export interface InstructionSyncResult {
  readonly sourcePath: string
  readonly dryRun: boolean
  readonly actions: ReadonlyArray<InstructionSyncAction>
  readonly status: InstructionsStatusReport
}

export interface InstructionAdoptResult {
  readonly fromPath: string
  readonly sourcePath: string
  readonly backupPath?: string
  readonly bytes: number
}

export interface InstructionsOptions {
  readonly configDir: string
  readonly dataDir: string
  readonly home?: string
  readonly env?: NodeJS.ProcessEnv
  /** Optional explicit source AGENTS.md path (`instructions.source` in `config.json`). */
  readonly source?: string
  /** Parsed `instructions` map from `config.json`. */
  readonly config?: InstructionsConfig
  /** Optional display names for custom ACP harnesses from `config.json` `harnesses`. */
  readonly customHarnessNames?: Readonly<Record<string, string>>
  /** Override executable lookup in tests (defaults to `Bun.which`). */
  readonly which?: (binary: string) => string | null | undefined
}

export interface SyncInstructionsOptions extends InstructionsOptions {
  readonly harnesses?: ReadonlyArray<string>
  readonly force?: boolean
  readonly backup?: boolean
  readonly dryRun?: boolean
}

export interface UnlinkInstructionsOptions extends InstructionsOptions {
  readonly harnesses?: ReadonlyArray<string>
  readonly dryRun?: boolean
}

export interface AdoptInstructionsOptions extends InstructionsOptions {
  readonly force?: boolean
  readonly backup?: boolean
}

interface ManagedTargetRecord {
  readonly targetPath: string
  readonly mode: InstructionLinkMode
  readonly linkTarget: string
  readonly generatedHash?: string
  readonly sourceHash: string
  readonly sidecarHash?: string
  readonly syncedAt: number
}

interface InstructionsState {
  readonly version: 1
  readonly targets: Record<string, ManagedTargetRecord>
}

export const BUILTIN_INSTRUCTION_HARNESSES: ReadonlyArray<BuiltinInstructionHarness> = [
  {
    id: "claude",
    name: "Claude Code",
    binaries: ["claude"],
    resolvePath: (env, home) => path.join(expandEnvDir(env.CLAUDE_CONFIG_DIR, home) ?? path.join(home, ".claude"), "CLAUDE.md"),
    detectDirs: (env, home) => [expandEnvDir(env.CLAUDE_CONFIG_DIR, home) ?? path.join(home, ".claude")],
  },
  {
    id: "codex",
    name: "Codex",
    binaries: ["codex"],
    resolvePath: (env, home) => path.join(expandEnvDir(env.CODEX_HOME, home) ?? path.join(home, ".codex"), "AGENTS.md"),
    detectDirs: (env, home) => [expandEnvDir(env.CODEX_HOME, home) ?? path.join(home, ".codex")],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    binaries: ["agy"],
    resolvePath: (_env, home) => path.join(home, ".gemini", "config", "AGENTS.md"),
    detectDirs: (_env, home) => [path.join(home, ".gemini", "config"), path.join(home, ".gemini", "antigravity-cli")],
  },
  {
    id: "copilot",
    name: "Copilot",
    binaries: ["copilot"],
    resolvePath: (env, home) =>
      path.join(expandEnvDir(env.COPILOT_HOME, home) ?? path.join(home, ".copilot"), "copilot-instructions.md"),
    detectDirs: (env, home) => [expandEnvDir(env.COPILOT_HOME, home) ?? path.join(home, ".copilot")],
  },
  {
    id: "opencode",
    name: "OpenCode",
    binaries: ["opencode"],
    resolvePath: (env, home) =>
      path.join(expandEnvDir(env.XDG_CONFIG_HOME, home) ?? path.join(home, ".config"), "opencode", "AGENTS.md"),
    detectDirs: (env, home) => [path.join(expandEnvDir(env.XDG_CONFIG_HOME, home) ?? path.join(home, ".config"), "opencode")],
  },
  {
    id: "pi",
    name: "Pi",
    binaries: ["pi"],
    resolvePath: (env, home) =>
      path.join(expandEnvDir(env.PI_CODING_AGENT_DIR, home) ?? path.join(home, ".pi", "agent"), "AGENTS.md"),
    detectDirs: (env, home) => [expandEnvDir(env.PI_CODING_AGENT_DIR, home) ?? path.join(home, ".pi", "agent")],
  },
  {
    id: "kiro",
    name: "Kiro",
    binaries: ["kiro-cli"],
    resolvePath: (_env, home) => path.join(home, ".kiro", "steering", "AGENTS.md"),
    detectDirs: (_env, home) => [path.join(home, ".kiro")],
  },
  {
    id: "fx",
    name: "fx",
    binaries: ["fx"],
    resolvePath: (env, home) => path.join(expandEnvDir(env.FX_HOME, home) ?? path.join(home, ".fx"), "AGENTS.md"),
    detectDirs: (env, home) => [expandEnvDir(env.FX_HOME, home) ?? path.join(home, ".fx")],
  },
  {
    id: "muse",
    name: "Muse Code",
    binaries: ["muse"],
    resolvePath: (env, home) =>
      path.join(expandEnvDir(env.XDG_CONFIG_HOME, home) ?? path.join(home, ".config"), "muse", "AGENTS.md"),
    detectDirs: (env, home) => [path.join(expandEnvDir(env.XDG_CONFIG_HOME, home) ?? path.join(home, ".config"), "muse")],
  },
]

const BUILTIN_BY_ID = new Map(BUILTIN_INSTRUCTION_HARNESSES.map((item) => [item.id, item]))

/**
 * Resolves the source global `AGENTS.md` path in priority order:
 * 1. Explicit `options.source` (`instructions.source` in `config.json`)
 * 2. `~/.config/mi/AGENTS.md` when present (backwards-compatible default)
 * 3. `~/.agents/AGENTS.md` when present (cross-harness default)
 * 4. `~/.config/mi/AGENTS.md` otherwise
 */
export function resolveSourceInstructionsPath(
  configDir: string,
  options?: { readonly source?: string; readonly home?: string },
): string {
  const home = options?.home ?? os.homedir()
  if (options?.source?.trim()) {
    return path.resolve(expandPath(options.source.trim(), home))
  }
  const miPath = path.join(configDir, "AGENTS.md")
  if (existsSync(miPath)) return miPath
  const agentsPath = path.join(home, ".agents", "AGENTS.md")
  if (existsSync(agentsPath)) return agentsPath
  return miPath
}

/** Resolves `~/.config/mi/AGENTS.<harness>.md`. */
export function resolveSidecarPath(configDir: string, harnessId: string): string {
  return path.join(configDir, `AGENTS.${harnessId}.md`)
}

/** Resolves `~/.local/share/mi/instructions` (or `$MI_HOME/data/instructions`). */
export function resolveGeneratedInstructionsDir(dataDir: string): string {
  return path.join(dataDir, "instructions")
}

/** Parses `instructions` from `~/.config/mi/config.json` (`source` plus per-harness overrides). */
export function parseInstructionsConfig(value: unknown): {
  entries: Record<string, InstructionConfigEntry>
  source?: string
  invalid: number
} {
  if (value === undefined || value === null) return { entries: {}, invalid: 0 }
  if (typeof value !== "object" || Array.isArray(value)) return { entries: {}, invalid: 1 }
  const entries: Record<string, InstructionConfigEntry> = {}
  let source: string | undefined
  let invalid = 0
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (id === "source") {
      if (typeof raw === "string" && raw.trim().length > 0) {
        source = raw.trim()
      } else {
        invalid++
      }
      continue
    }
    if (!/^[\w-]+$/.test(id)) {
      invalid++
      continue
    }
    if (typeof raw === "boolean") {
      entries[id] = raw
      continue
    }
    if (typeof raw === "string" && raw.trim().length > 0) {
      entries[id] = raw.trim()
      continue
    }
    invalid++
  }
  return { entries, ...(source ? { source } : {}), invalid }
}

/** Reads `instructions` (including optional `source`) and custom harness display names from a `config.json` path (best-effort). */
export function readInstructionsConfigFile(configFile: string): {
  readonly config: InstructionsConfig
  readonly source?: string
  readonly customHarnessNames: Readonly<Record<string, string>>
} {
  if (!existsSync(configFile)) return { config: {}, customHarnessNames: {} }
  try {
    const raw = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>
    const parsed = parseInstructionsConfig(raw?.instructions)
    const customHarnessNames: Record<string, string> = {}
    if (raw?.harnesses && typeof raw.harnesses === "object" && !Array.isArray(raw.harnesses)) {
      for (const [id, entry] of Object.entries(raw.harnesses as Record<string, unknown>)) {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const name = (entry as { name?: unknown }).name
          customHarnessNames[id] = typeof name === "string" && name.trim() ? name.trim() : id
        }
      }
    }
    return { config: parsed.entries, ...(parsed.source ? { source: parsed.source } : {}), customHarnessNames }
  } catch {
    return { config: {}, customHarnessNames: {} }
  }
}

/** Combines shared `AGENTS.md` and a harness sidecar into one clean Markdown document. */
export function renderCombinedInstructions(shared: string, sidecar: string): string {
  const base = shared.trimEnd()
  const extra = sidecar.trim()
  if (!base) return extra ? `${extra}\n` : ""
  if (!extra) return `${base}\n`
  return `${base}\n\n${extra}\n`
}

/** Inspects source, sidecars, and every built-in and configured harness target without mutating disk. */
export function inspectInstructions(options: InstructionsOptions): InstructionsStatusReport {
  const home = options.home ?? os.homedir()
  const env = options.env ?? process.env
  const which = options.which ?? defaultWhich
  const config = options.config ?? {}
  const customNames = options.customHarnessNames ?? {}

  const sourcePath = path.resolve(resolveSourceInstructionsPath(options.configDir, { source: options.source, home }))
  const generatedDir = path.resolve(resolveGeneratedInstructionsDir(options.dataDir))
  const state = readState(generatedDir)

  const sourceContent = readTextIfFile(sourcePath)
  const sourceExists = sourceContent !== undefined
  const sidecars = discoverSidecars(options.configDir)

  const targetIds: string[] = BUILTIN_INSTRUCTION_HARNESSES.map((item) => item.id)
  for (const id of Object.keys(config)) {
    if (id !== "source" && !BUILTIN_BY_ID.has(id) && typeof config[id] === "string") {
      targetIds.push(id)
    }
  }

  const targets: InstructionTargetStatus[] = targetIds.map((id) => {
    const builtin = BUILTIN_BY_ID.get(id)
    const cfg = config[id]
    const targetPath = path.resolve(
      typeof cfg === "string" ? expandPath(cfg, home) : builtin!.resolvePath(env, home),
    )
    const name = builtin?.name ?? customNames[id] ?? id
    const installed = builtin
      ? builtin.binaries.some((bin) => Boolean(which(bin))) || builtin.detectDirs(env, home).some((dir) => existsSync(dir))
      : existsSync(path.dirname(targetPath)) || lstatSafe(targetPath) !== undefined
    const configured: InstructionTargetStatus["configured"] =
      typeof cfg === "string"
        ? "custom-path"
        : cfg === true
          ? "enabled"
          : cfg === false
            ? "disabled"
            : "auto"
    const enabled = cfg === false ? false : typeof cfg === "string" || cfg === true ? true : installed

    const sidecarPath = path.resolve(resolveSidecarPath(options.configDir, id))
    const sidecarContent = readTextIfFile(sidecarPath)
    const hasSidecar = sidecarContent !== undefined && sidecarContent.trim().length > 0
    const expectedMode: InstructionLinkMode = hasSidecar ? "generated" : "direct"
    const generatedPath = path.resolve(generatedDir, `${id}.md`)
    const expectedLinkTarget = expectedMode === "generated" ? generatedPath : sourcePath

    const record = state.targets[id]
    const targetStat = lstatSafe(targetPath)

    // Evaluate disk state carefully without ever mutating.
    let actualLinkTarget: string | undefined
    let managed = false
    let targetState: InstructionTargetState
    let detail: string | undefined

    if (targetStat?.isSymbolicLink()) {
      const rawLink = readlinkSync(targetPath)
      const resolvedLink = path.resolve(path.dirname(targetPath), rawLink)
      actualLinkTarget = resolvedLink
      const pointsToMi =
        resolvedLink === sourcePath || resolvedLink === generatedPath || isWithinDir(resolvedLink, generatedDir)
      managed = pointsToMi

      if (!enabled) {
        targetState = "disabled"
        if (pointsToMi) detail = "Disabled in config (Mi symlink still present; run unlink to remove)"
      } else if (!existsSync(resolvedLink)) {
        targetState = "broken-symlink"
        detail = pointsToMi
          ? !sourceExists && resolvedLink === sourcePath
            ? `Symlink target ${shortenHome(sourcePath, home)} is missing`
            : `Mi symlink target is missing (${resolvedLink})`
          : `Broken symlink pointing to ${resolvedLink}`
      } else if (!sourceExists) {
        targetState = pointsToMi ? "stale" : "foreign-symlink"
        detail = pointsToMi ? `Source ${shortenHome(sourcePath, home)} is missing` : `Symlinked to ${resolvedLink}`
      } else if (resolvedLink === expectedLinkTarget) {
        if (expectedMode === "direct") {
          targetState = "synced"
        } else {
          const actualGen = readTextIfFile(generatedPath)
          const expectedGen = renderCombinedInstructions(sourceContent, sidecarContent!)
          const actualHash = actualGen !== undefined ? sha256(actualGen) : undefined
          const expectedHash = sha256(expectedGen)
          if (actualHash === expectedHash) {
            targetState = "synced"
          } else if (record?.generatedHash && actualHash !== record.generatedHash) {
            targetState = "drifted"
            detail = "Generated file was edited directly"
          } else {
            targetState = "stale"
            detail = "Source or sidecar changed since last sync"
          }
        }
      } else if (pointsToMi) {
        targetState = "stale"
        detail =
          expectedMode === "generated"
            ? `Sidecar AGENTS.${id}.md added; switch to generated file`
            : `Sidecar AGENTS.${id}.md removed; switch back to direct symlink`
      } else {
        targetState = "foreign-symlink"
        detail = `Symlinked to ${resolvedLink}`
      }
    } else if (targetStat) {
      if (!enabled) {
        targetState = "disabled"
      } else if (targetStat.isDirectory()) {
        targetState = "unmanaged"
        detail = "Target path is a directory"
      } else if (record && path.resolve(record.targetPath) === targetPath) {
        managed = true
        targetState = "drifted"
        detail = "Mi symlink was replaced by a regular file"
      } else {
        targetState = "unmanaged"
        detail = "Existing regular file (not managed by Mi)"
      }
    } else {
      if (!enabled) {
        targetState = "disabled"
      } else if (record && path.resolve(record.targetPath) === targetPath) {
        managed = true
        targetState = "missing"
        detail = "Previously managed symlink was removed"
      } else {
        targetState = "missing"
      }
    }

    return {
      id,
      name,
      builtin: Boolean(builtin),
      installed,
      enabled,
      configured,
      targetPath,
      sidecarPath,
      hasSidecar,
      expectedMode,
      expectedLinkTarget,
      ...(actualLinkTarget ? { actualLinkTarget } : {}),
      managed,
      state: targetState,
      ...(detail ? { detail } : {}),
      ...(record ? { syncedAt: record.syncedAt } : {}),
    }
  })

  const managedBrokenOrDrifted = targets.filter(
    (item) => item.enabled && item.managed && (item.state === "drifted" || item.state === "broken-symlink"),
  )
  const driftCount = targets.filter(
    (item) =>
      item.enabled &&
      (item.state === "drifted" ||
        item.state === "broken-symlink" ||
        item.state === "unmanaged" ||
        item.state === "foreign-symlink"),
  ).length
  const staleCount = targets.filter((item) => item.enabled && item.state === "stale").length

  return {
    sourcePath,
    sourceExists,
    generatedDir,
    sidecars,
    targets,
    driftCount,
    staleCount,
    managedBrokenOrDrifted,
  }
}

/**
 * Automatically refreshes already-managed targets whose source or sidecar changed (`state === "stale"`).
 * Never touches unmanaged files, foreign symlinks, missing targets, broken symlinks, or directly edited generated files.
 */
export function refreshManagedInstructions(options: InstructionsOptions): InstructionSyncResult {
  const report = inspectInstructions(options)
  if (!report.sourceExists) {
    return { sourcePath: report.sourcePath, dryRun: false, actions: [], status: report }
  }
  const staleManagedIds = report.targets
    .filter((item) => item.enabled && item.managed && item.state === "stale")
    .map((item) => item.id)
  if (staleManagedIds.length === 0) {
    return { sourcePath: report.sourcePath, dryRun: false, actions: [], status: report }
  }
  return syncInstructions({ ...options, harnesses: staleManagedIds })
}

/**
 * Syncs selected (or all enabled) harnesses to `~/.config/mi/AGENTS.md` (direct symlink) or
 * `~/.local/share/mi/instructions/<harness>.md` (when `AGENTS.<harness>.md` exists).
 * Skips unmanaged/foreign/drifted/broken targets unless `force` or `backup` is explicitly set.
 */
export function syncInstructions(options: SyncInstructionsOptions): InstructionSyncResult {
  const dryRun = options.dryRun === true
  const force = options.force === true
  const backup = options.backup === true

  const report = inspectInstructions(options)
  const requested = selectTargets(report.targets, options.harnesses, "sync")
  if (!report.sourceExists) {
    throw new Error(
      `Source instructions file not found at ${report.sourcePath}. Create it or run \`mi instructions adopt <harness|path>\` first.`,
    )
  }

  const sourceContent = readFileSync(report.sourcePath, "utf8")
  const sourceHash = sha256(sourceContent)
  const state = readState(report.generatedDir)
  let stateDirty = false

  const actions: InstructionSyncAction[] = []

  for (const target of requested) {
    if (!target.enabled) {
      if (options.harnesses?.includes(target.id)) {
        actions.push({
          id: target.id,
          name: target.name,
          targetPath: target.targetPath,
          action: "skipped",
          reason:
            target.configured === "disabled"
              ? `Disabled in config.json ("${target.id}": false)`
              : "Harness is not installed (enable in config.json to sync)",
        })
      }
      continue
    }

    if (target.state === "synced") {
      actions.push({
        id: target.id,
        name: target.name,
        targetPath: target.targetPath,
        action: "unchanged",
        mode: target.expectedMode,
        linkTarget: target.expectedLinkTarget,
      })
      continue
    }

    const needsOverride =
      target.state === "unmanaged" ||
      target.state === "foreign-symlink" ||
      target.state === "drifted" ||
      target.state === "broken-symlink"

    if (needsOverride && !force && !backup) {
      actions.push({
        id: target.id,
        name: target.name,
        targetPath: target.targetPath,
        action: "skipped",
        reason: target.detail ?? `${target.state} (pass --backup or --force to replace)`,
      })
      continue
    }

    const existingStat = lstatSafe(target.targetPath)
    if (existingStat?.isDirectory()) {
      actions.push({
        id: target.id,
        name: target.name,
        targetPath: target.targetPath,
        action: "skipped",
        reason: "Target path is a directory; refusing to replace",
      })
      continue
    }

    const sidecarContent = target.hasSidecar ? readFileSync(target.sidecarPath, "utf8") : undefined
    const generatedPath = path.resolve(report.generatedDir, `${target.id}.md`)
    let generatedHash: string | undefined

    let backupPath: string | undefined
    const shouldBackup = backup && existingStat !== undefined && (!target.managed || target.state === "drifted")

    if (shouldBackup) {
      backupPath = nextBackupPath(target.targetPath)
    }

    if (!dryRun) {
      if (target.expectedMode === "generated") {
        const rendered = renderCombinedInstructions(sourceContent, sidecarContent!)
        generatedHash = sha256(rendered)
        mkdirSync(report.generatedDir, { recursive: true })
        writeFileAtomic(generatedPath, rendered)
      } else {
        rmSync(generatedPath, { force: true })
      }

      if (backupPath) {
        renameSync(target.targetPath, backupPath)
      }

      mkdirSync(path.dirname(target.targetPath), { recursive: true })
      replaceSymlinkAtomic(target.expectedLinkTarget, target.targetPath)

      state.targets[target.id] = {
        targetPath: target.targetPath,
        mode: target.expectedMode,
        linkTarget: target.expectedLinkTarget,
        ...(generatedHash ? { generatedHash } : {}),
        sourceHash,
        ...(sidecarContent !== undefined ? { sidecarHash: sha256(sidecarContent) } : {}),
        syncedAt: Date.now(),
      }
      stateDirty = true
    }

    const action: SyncActionKind = existingStat ? "updated" : "linked"
    actions.push({
      id: target.id,
      name: target.name,
      targetPath: target.targetPath,
      action,
      mode: target.expectedMode,
      linkTarget: target.expectedLinkTarget,
      ...(backupPath ? { backupPath } : {}),
    })
  }

  if (stateDirty && !dryRun) {
    writeState(report.generatedDir, state)
  }

  return {
    sourcePath: report.sourcePath,
    dryRun,
    actions,
    status: dryRun ? report : inspectInstructions(options),
  }
}

/** Removes Mi-managed symlinks and generated files; never removes unmanaged files or foreign symlinks. */
export function unlinkInstructions(options: UnlinkInstructionsOptions): InstructionSyncResult {
  const dryRun = options.dryRun === true
  const report = inspectInstructions(options)
  const requested = selectTargets(report.targets, options.harnesses, "unlink")
  const state = readState(report.generatedDir)
  let stateDirty = false
  const actions: InstructionSyncAction[] = []

  for (const target of requested) {
    const stat = lstatSafe(target.targetPath)
    const generatedPath = path.resolve(report.generatedDir, `${target.id}.md`)
    const pointsToMi =
      stat?.isSymbolicLink() &&
      (() => {
        const resolved = path.resolve(path.dirname(target.targetPath), readlinkSync(target.targetPath))
        return resolved === report.sourcePath || resolved === generatedPath || isWithinDir(resolved, report.generatedDir)
      })()

    if (!pointsToMi) {
      if (state.targets[target.id] && !dryRun) {
        delete state.targets[target.id]
        stateDirty = true
      }
      if (options.harnesses?.includes(target.id)) {
        actions.push({
          id: target.id,
          name: target.name,
          targetPath: target.targetPath,
          action: "skipped",
          reason: stat ? "Target is not a Mi-managed symlink" : "No symlink present",
        })
      }
      continue
    }

    if (!dryRun) {
      rmSync(target.targetPath, { force: true })
      rmSync(generatedPath, { force: true })
      if (state.targets[target.id]) {
        delete state.targets[target.id]
        stateDirty = true
      }
    }

    actions.push({
      id: target.id,
      name: target.name,
      targetPath: target.targetPath,
      action: "unlinked",
    })
  }

  if (stateDirty && !dryRun) {
    writeState(report.generatedDir, state)
  }

  return {
    sourcePath: report.sourcePath,
    dryRun,
    actions,
    status: dryRun ? report : inspectInstructions(options),
  }
}

/** Seeds `~/.config/mi/AGENTS.md` by copying an existing harness instruction file or explicit path. */
export function adoptInstructions(sourceRef: string, options: AdoptInstructionsOptions): InstructionAdoptResult {
  const home = options.home ?? os.homedir()
  const report = inspectInstructions(options)
  const trimmed = sourceRef.trim()
  if (!trimmed) throw new InstructionsArgumentError("Provide a harness ID (e.g. `claude`) or file path to adopt")

  const matchedTarget = report.targets.find((item) => item.id === trimmed)
  const fromPath = matchedTarget ? matchedTarget.targetPath : path.resolve(expandPath(trimmed, home))

  const content = readTextIfFile(fromPath)
  if (content === undefined) {
    throw new InstructionsArgumentError(`Could not read instructions file at ${fromPath}`)
  }

  const fromStat = lstatSafe(fromPath)
  const resolvedFrom = fromStat?.isSymbolicLink()
    ? path.resolve(path.dirname(fromPath), readlinkSync(fromPath))
    : path.resolve(fromPath)
  if (resolvedFrom === path.resolve(report.sourcePath)) {
    return { fromPath, sourcePath: report.sourcePath, bytes: Buffer.byteLength(content, "utf8") }
  }

  const destExists = lstatSafe(report.sourcePath) !== undefined
  if (destExists && !options.force && !options.backup) {
    throw new Error(`${report.sourcePath} already exists. Pass --backup or --force to replace it.`)
  }

  let backupPath: string | undefined
  if (destExists && options.backup) {
    backupPath = nextBackupPath(report.sourcePath)
    renameSync(report.sourcePath, backupPath)
  }

  mkdirSync(path.dirname(report.sourcePath), { recursive: true })
  const normalized = content.endsWith("\n") ? content : `${content}\n`
  writeFileAtomic(report.sourcePath, normalized)

  return {
    fromPath,
    sourcePath: report.sourcePath,
    ...(backupPath ? { backupPath } : {}),
    bytes: Buffer.byteLength(normalized, "utf8"),
  }
}

/** Formats a human-readable status report for `mi instructions status`. */
export function formatInstructionsStatus(report: InstructionsStatusReport, home = os.homedir()): string {
  const out: string[] = []
  const sourceDisplay = shortenHome(report.sourcePath, home)
  const sidecarDir = report.targets[0]?.sidecarPath ? path.dirname(report.targets[0].sidecarPath) : path.dirname(report.sourcePath)
  const configDisplay = shortenHome(sidecarDir, home)
  out.push(`Source: ${sourceDisplay} (${report.sourceExists ? "present" : "missing"})`)
  if (report.sidecars.length > 0) {
    out.push(
      `Sidecars: ${report.sidecars.map((s) => `${path.basename(s.path)}${s.empty ? " (empty)" : ""}`).join(", ")}`,
    )
  } else {
    out.push(`Sidecars: none (optional ${configDisplay}/AGENTS.<harness>.md)`)
  }
  out.push("")

  const visible = report.targets.filter((t) => t.enabled || t.managed || t.configured === "disabled")
  const rows = visible.length > 0 ? visible : report.targets
  const idWidth = Math.max(8, ...rows.map((r) => r.id.length))
  const stateWidth = Math.max(8, ...rows.map((r) => formatStateLabel(r).length))

  for (const target of rows) {
    const id = target.id.padEnd(idWidth)
    const state = formatStateLabel(target).padEnd(stateWidth)
    const dest = shortenHome(target.targetPath, home)
    const extra = target.detail ? `  (${target.detail})` : ""
    out.push(`  ${id}  ${state}  ${dest}${extra}`)
  }

  const unlinkedInstalled = report.targets.filter((t) => t.enabled && t.state !== "synced")
  if (!report.sourceExists) {
    out.push("")
    out.push(
      `Create ${sourceDisplay} (or ~/.agents/AGENTS.md, or set instructions.source in config.json) or run \`mi instructions adopt <harness|path>\` to get started.`,
    )
  } else if (unlinkedInstalled.length > 0) {
    out.push("")
    const needsOverride = unlinkedInstalled.some(
      (t) =>
        t.state === "unmanaged" ||
        t.state === "foreign-symlink" ||
        t.state === "drifted" ||
        t.state === "broken-symlink",
    )
    out.push(
      needsOverride
        ? "Run `mi instructions sync` for safe targets, or `mi instructions sync --backup` to back up and link existing files."
        : "Run `mi instructions sync` to link pending harnesses.",
    )
  }
  return out.join("\n")
}

export function formatStateLabel(target: InstructionTargetStatus): string {
  if (target.state === "synced") return target.expectedMode === "generated" ? "synced (gen)" : "synced"
  return target.state
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────

function selectTargets(
  targets: ReadonlyArray<InstructionTargetStatus>,
  filter: ReadonlyArray<string> | undefined,
  op: "sync" | "unlink",
): ReadonlyArray<InstructionTargetStatus> {
  if (!filter || filter.length === 0) return targets
  const byId = new Map(targets.map((item) => [item.id, item]))
  const selected: InstructionTargetStatus[] = []
  for (const id of filter) {
    const target = byId.get(id)
    if (!target) {
      throw new InstructionsArgumentError(
        `Unknown harness "${id}" for instructions ${op}. Known: ${targets.map((t) => t.id).join(", ")}`,
      )
    }
    selected.push(target)
  }
  return selected
}

function discoverSidecars(configDir: string): Array<{ readonly harness: string; readonly path: string; readonly empty: boolean }> {
  if (!existsSync(configDir)) return []
  try {
    const entries = readdirSync(configDir)
    const sidecars: Array<{ readonly harness: string; readonly path: string; readonly empty: boolean }> = []
    for (const name of entries) {
      const match = /^AGENTS\.([\w-]+)\.md$/.exec(name)
      if (!match?.[1]) continue
      const fullPath = path.resolve(configDir, name)
      const text = readTextIfFile(fullPath)
      if (text === undefined) continue
      sidecars.push({ harness: match[1], path: fullPath, empty: text.trim().length === 0 })
    }
    return sidecars.toSorted((a, b) => a.harness.localeCompare(b.harness))
  } catch {
    return []
  }
}

function readState(generatedDir: string): InstructionsState {
  const file = path.join(generatedDir, "state.json")
  if (!existsSync(file)) return { version: 1, targets: {} }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<InstructionsState>
    if (parsed?.version === 1 && parsed.targets && typeof parsed.targets === "object") {
      return { version: 1, targets: { ...parsed.targets } }
    }
  } catch {}
  return { version: 1, targets: {} }
}

function writeState(generatedDir: string, state: InstructionsState): void {
  mkdirSync(generatedDir, { recursive: true })
  writeFileAtomic(path.join(generatedDir, "state.json"), `${JSON.stringify(state, null, 2)}\n`)
}

function writeFileAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.mi-tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmp, content, "utf8")
  renameSync(tmp, filePath)
}

function replaceSymlinkAtomic(target: string, linkPath: string): void {
  const tmp = `${linkPath}.mi-tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  symlinkSync(target, tmp)
  try {
    renameSync(tmp, linkPath)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

function nextBackupPath(filePath: string): string {
  const base = `${filePath}.bak`
  if (lstatSafe(base) === undefined) return base
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const candidate = `${base}.${stamp}`
  if (lstatSafe(candidate) === undefined) return candidate
  return `${candidate}.${process.pid}`
}

function lstatSafe(filePath: string) {
  try {
    return lstatSync(filePath)
  } catch {
    return undefined
  }
}

function readTextIfFile(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined
    const stat = lstatSync(filePath)
    if (stat.isDirectory()) return undefined
    return readFileSync(filePath, "utf8")
  } catch {
    return undefined
  }
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex")
}

function expandEnvDir(value: string | undefined, home: string): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  return expandPath(trimmed, home)
}

function expandPath(value: string, home: string): string {
  if (value === "~") return home
  if (value.startsWith("~/")) return path.join(home, value.slice(2))
  return value
}

function isWithinDir(candidate: string, dir: string): boolean {
  const rel = path.relative(dir, candidate)
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}

export function shortenHome(filePath: string, home = os.homedir()): string {
  const resolved = path.resolve(filePath)
  const resolvedHome = path.resolve(home)
  if (resolved === resolvedHome) return "~"
  if (resolved.startsWith(resolvedHome + path.sep)) return `~/${resolved.slice(resolvedHome.length + 1)}`
  return resolved
}

function defaultWhich(binary: string): string | null {
  return typeof Bun !== "undefined" ? Bun.which(binary) : null
}
