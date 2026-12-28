// Cross-harness shared skills sync and per-skill toggling.
//
// Canonical shared source: `~/.agents/skills/<name>/SKILL.md` (configurable via `skills.source`).
// Non-native harnesses (e.g. Claude Code) receive per-skill symlinks from the shared
// source into their own skills directory without duplicating skills on harnesses that already scan
// `~/.agents/skills` (Codex, OpenCode, Antigravity) or `~/.claude/skills` (Copilot).
//
// Safety invariant: Mi never silently overwrites unmanaged directories, copies, or foreign symlinks;
// those states are reported explicitly and require `--backup` or `--force`. On startup, Mi only
// refreshes or prunes already-managed symlinks and never creates new links unasked.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { shortenHome } from "./instructions"

// ── Types & Config ───────────────────────────────────────────────────────────────────────────

export type SkillHarnessDiscovery = "native-agents" | "inherits-claude" | "isolated"

export type SkillHarnessConfigEntry = boolean | string

export interface SkillsConfig {
  /** Shared skills source directory (defaults to `~/.agents/skills`). */
  readonly source?: string
  /** Per-harness overrides: `true`, `false`, or custom skills directory path. */
  readonly harnesses?: Readonly<Record<string, SkillHarnessConfigEntry>>
}

export interface BuiltinSkillHarness {
  readonly id: string
  readonly name: string
  readonly binaries: ReadonlyArray<string>
  readonly discovery: SkillHarnessDiscovery
  readonly resolveDir: (env: NodeJS.ProcessEnv, home: string) => string
  readonly detectDirs: (env: NodeJS.ProcessEnv, home: string) => ReadonlyArray<string>
}

export type SkillSourceState = "enabled" | "disabled"

export interface ManagedSkillEntry {
  readonly name: string
  readonly description?: string
  readonly enabled: boolean
  /** Resolved path of the skill directory when active (or in `.disabled/` when disabled). */
  readonly path: string
  /** Where the skill lives inside the shared source directory (`<source>/<name>`). */
  readonly sourceLinkPath: string
  readonly state: SkillSourceState
  readonly detail?: string
}

export type SkillTargetState =
  | "synced"
  | "native"
  | "via-claude"
  | "pending"
  | "stale"
  | "drifted"
  | "unmanaged"
  | "broken-symlink"
  | "disabled"

export interface HarnessSkillItemStatus {
  readonly name: string
  readonly targetPath: string
  readonly expectedLinkTarget: string
  readonly state: "synced" | "missing" | "stale" | "unmanaged" | "foreign-symlink" | "broken-symlink"
  readonly managed: boolean
  readonly detail?: string
}

export interface HarnessLocalSkill {
  readonly name: string
  readonly path: string
  readonly duplicate: boolean
  readonly isSymlink: boolean
}

export interface SkillHarnessStatus {
  readonly id: string
  readonly name: string
  readonly builtin: boolean
  readonly installed: boolean
  readonly enabled: boolean
  readonly configured: "auto" | "enabled" | "disabled" | "custom-path"
  readonly discovery: SkillHarnessDiscovery
  /** Effective sync mode given `sourceDir` and whether Claude is synced. */
  readonly mode: "native" | "via-claude" | "symlink" | "disabled"
  readonly targetDir: string
  readonly state: SkillTargetState
  readonly syncedCount: number
  readonly pendingCount: number
  readonly conflictCount: number
  readonly brokenCount: number
  readonly staleCount: number
  readonly items: ReadonlyArray<HarnessSkillItemStatus>
  /** Skills present inside `targetDir` that are not Mi-managed (adoptable or redundant duplicates). */
  readonly localSkills: ReadonlyArray<HarnessLocalSkill>
  readonly detail?: string
}

export interface SkillsStatusReport {
  readonly sourceDir: string
  readonly sourceExists: boolean
  readonly sourceIsDefaultAgents: boolean
  readonly disabledDir: string
  readonly skills: ReadonlyArray<ManagedSkillEntry>
  readonly harnesses: ReadonlyArray<SkillHarnessStatus>
  readonly driftCount: number
  readonly staleCount: number
  readonly pendingCount: number
  readonly managedBrokenOrDrifted: ReadonlyArray<{ readonly target: string; readonly skill: string; readonly detail?: string }>
}

export type SkillSyncActionKind = "linked" | "updated" | "pruned" | "unchanged" | "skipped" | "unlinked"

export interface SkillSyncAction {
  readonly target: string
  readonly skill: string
  readonly targetPath: string
  readonly action: SkillSyncActionKind
  readonly linkTarget?: string
  readonly backupPath?: string
  readonly reason?: string
}

export interface SkillSyncResult {
  readonly sourceDir: string
  readonly dryRun: boolean
  readonly actions: ReadonlyArray<SkillSyncAction>
  readonly status: SkillsStatusReport
}

export interface SkillToggleResult {
  readonly name: string
  readonly enabled: boolean
  readonly actions: ReadonlyArray<SkillSyncAction>
  readonly status: SkillsStatusReport
}

export interface SkillAdoptResult {
  readonly name: string
  readonly fromPath: string
  readonly destPath: string
  readonly backupPath?: string
  readonly status: SkillsStatusReport
}

export interface SkillsOptions {
  readonly configDir: string
  readonly dataDir: string
  readonly home?: string
  readonly env?: NodeJS.ProcessEnv
  readonly config?: SkillsConfig
  readonly customHarnessNames?: Readonly<Record<string, string>>
  readonly which?: (binary: string) => string | null | undefined
}

export interface SyncSkillsOptions extends SkillsOptions {
  readonly harnesses?: ReadonlyArray<string>
  readonly force?: boolean
  readonly backup?: boolean
  readonly dryRun?: boolean
}

export interface UnlinkSkillsOptions extends SkillsOptions {
  readonly harnesses?: ReadonlyArray<string>
  readonly dryRun?: boolean
}

export interface AdoptSkillOptions extends SkillsOptions {
  readonly force?: boolean
  readonly backup?: boolean
  /** Move instead of copying when adopting from a harness directory (replaces with symlink if synced). */
  readonly move?: boolean
}

interface ManagedLinkRecord {
  readonly targetPath: string
  readonly linkTarget: string
  readonly syncedAt: number
}

interface SkillsState {
  readonly version: 1
  /** Per-harness symlinks managed inside `<harnessDir>/<name>`. */
  readonly harnesses: Record<string, Record<string, ManagedLinkRecord>>
  /** Whether the user has explicitly synced at least once (controls startup auto-refresh). */
  readonly initialized?: boolean
  /** Legacy state from earlier Mi versions that bundled built-in skills; pruned on next sync/unlink. */
  readonly hasLegacyBuiltins?: boolean
}

// ── Harness Registry ─────────────────────────────────────────────────────────────────────────

export const BUILTIN_SKILL_HARNESSES: ReadonlyArray<BuiltinSkillHarness> = [
  {
    id: "claude",
    name: "Claude Code",
    binaries: ["claude"],
    discovery: "isolated",
    resolveDir: (env, home) => path.join(expandEnvDir(env.CLAUDE_CONFIG_DIR, home) ?? path.join(home, ".claude"), "skills"),
    detectDirs: (env, home) => [expandEnvDir(env.CLAUDE_CONFIG_DIR, home) ?? path.join(home, ".claude")],
  },
  {
    id: "codex",
    name: "Codex",
    binaries: ["codex"],
    discovery: "native-agents",
    resolveDir: (env, home) => path.join(expandEnvDir(env.CODEX_HOME, home) ?? path.join(home, ".codex"), "skills"),
    detectDirs: (env, home) => [expandEnvDir(env.CODEX_HOME, home) ?? path.join(home, ".codex")],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    binaries: ["agy"],
    discovery: "native-agents",
    resolveDir: (_env, home) => path.join(home, ".gemini", "config", "skills"),
    detectDirs: (_env, home) => [path.join(home, ".gemini", "config"), path.join(home, ".gemini", "antigravity-cli")],
  },
  {
    id: "copilot",
    name: "Copilot",
    binaries: ["copilot"],
    discovery: "inherits-claude",
    resolveDir: (env, home) => path.join(expandEnvDir(env.COPILOT_HOME, home) ?? path.join(home, ".copilot"), "skills"),
    detectDirs: (env, home) => [expandEnvDir(env.COPILOT_HOME, home) ?? path.join(home, ".copilot")],
  },
  {
    id: "opencode",
    name: "OpenCode",
    binaries: ["opencode"],
    discovery: "native-agents",
    resolveDir: (env, home) =>
      path.join(expandEnvDir(env.XDG_CONFIG_HOME, home) ?? path.join(home, ".config"), "opencode", "skills"),
    detectDirs: (env, home) => [path.join(expandEnvDir(env.XDG_CONFIG_HOME, home) ?? path.join(home, ".config"), "opencode")],
  },
]

const BUILTIN_HARNESS_BY_ID = new Map(BUILTIN_SKILL_HARNESSES.map((item) => [item.id, item]))

// ── Paths & Config Parsing ───────────────────────────────────────────────────────────────────

/** Resolves the shared skills directory (`skills.source` in `config.json`, defaulting to `~/.agents/skills`). */
export function resolveSkillsSourceDir(config?: SkillsConfig, home = os.homedir()): string {
  if (config?.source?.trim()) {
    return path.resolve(expandPath(config.source.trim(), home))
  }
  return path.resolve(home, ".agents", "skills")
}

/** Resolves `~/.local/share/mi/skills` (sync state). */
export function resolveSkillsDataDir(dataDir: string): string {
  return path.resolve(dataDir, "skills")
}

/** Legacy location of removed Mi bundled skills, used only to prune stale symlinks on upgrade. */
function legacyBuiltinSkillsDir(dataDir: string): string {
  return path.resolve(dataDir, "skills", "builtin")
}

/** Resolves `<sourceDir>/.disabled` (where toggled-off shared skills are safely parked). */
export function resolveDisabledSkillsDir(sourceDir: string): string {
  return path.resolve(sourceDir, ".disabled")
}

/** Parses `skills` from `~/.config/mi/config.json`. Legacy `builtins` entries are ignored gracefully. */
export function parseSkillsConfig(value: unknown): { config: SkillsConfig; invalid: number } {
  if (value === undefined || value === null) return { config: {}, invalid: 0 }
  if (typeof value !== "object" || Array.isArray(value)) return { config: {}, invalid: 1 }
  const raw = value as Record<string, unknown>
  let invalid = 0

  let source: string | undefined
  if (raw.source !== undefined) {
    if (typeof raw.source === "string" && raw.source.trim().length > 0) source = raw.source.trim()
    else invalid++
  }

  let harnesses: Record<string, SkillHarnessConfigEntry> | undefined
  if (raw.harnesses !== undefined) {
    if (raw.harnesses && typeof raw.harnesses === "object" && !Array.isArray(raw.harnesses)) {
      const map: Record<string, SkillHarnessConfigEntry> = {}
      for (const [id, entry] of Object.entries(raw.harnesses as Record<string, unknown>)) {
        if (!/^[\w-]+$/.test(id)) {
          invalid++
          continue
        }
        if (typeof entry === "boolean") {
          map[id] = entry
        } else if (typeof entry === "string" && entry.trim().length > 0) {
          map[id] = entry.trim()
        } else {
          invalid++
        }
      }
      harnesses = map
    } else {
      invalid++
    }
  }

  return {
    config: {
      ...(source ? { source } : {}),
      ...(harnesses ? { harnesses } : {}),
    },
    invalid,
  }
}

/** Reads `skills` config and custom harness display names from `config.json` (best-effort). */
export function readSkillsConfigFile(configFile: string): {
  readonly config: SkillsConfig
  readonly customHarnessNames: Readonly<Record<string, string>>
} {
  if (!existsSync(configFile)) return { config: {}, customHarnessNames: {} }
  try {
    const raw = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>
    const parsed = parseSkillsConfig(raw?.skills)
    const customHarnessNames: Record<string, string> = {}
    if (raw?.harnesses && typeof raw.harnesses === "object" && !Array.isArray(raw.harnesses)) {
      for (const [id, entry] of Object.entries(raw.harnesses as Record<string, unknown>)) {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const name = (entry as { name?: unknown }).name
          customHarnessNames[id] = typeof name === "string" && name.trim() ? name.trim() : id
        }
      }
    }
    return { config: parsed.config, customHarnessNames }
  } catch {
    return { config: {}, customHarnessNames: {} }
  }
}

// ── Inspection (Read-only) ───────────────────────────────────────────────────────────────────

/** Inspects shared skills, disabled skills, and every harness target without mutating disk. */
export function inspectSkills(options: SkillsOptions): SkillsStatusReport {
  const home = options.home ?? os.homedir()
  const env = options.env ?? process.env
  const which = options.which ?? defaultWhich
  const config = options.config ?? {}
  const customNames = options.customHarnessNames ?? {}

  const sourceDir = resolveSkillsSourceDir(config, home)
  const defaultAgentsDir = path.resolve(home, ".agents", "skills")
  const sourceIsDefaultAgents = path.resolve(sourceDir) === defaultAgentsDir
  const sourceExists = existsSync(sourceDir)
  const skillsDataDir = resolveSkillsDataDir(options.dataDir)
  const legacyBuiltinDir = legacyBuiltinSkillsDir(options.dataDir)
  const disabledDir = resolveDisabledSkillsDir(sourceDir)
  const state = readState(skillsDataDir)

  const legacyBuiltinLinks = findLegacyBuiltinLinks(sourceDir, legacyBuiltinDir)
  const legacyBuiltinNames = new Set(legacyBuiltinLinks.map((item) => item.name))

  // 1. Scan enabled shared skills in `sourceDir` (skipping stale symlinks into Mi's removed builtin dir).
  const skills: ManagedSkillEntry[] = []
  const seenSkillNames = new Set<string>()
  const activeSkillsForSync = new Map<string, string>()

  for (const entry of scanSkillEntries(sourceDir)) {
    if (seenSkillNames.has(entry.name) || legacyBuiltinNames.has(entry.name)) continue
    seenSkillNames.add(entry.name)
    const meta = readSkillMeta(entry.skillFile)
    skills.push({
      name: entry.name,
      ...(meta.description ? { description: meta.description } : {}),
      enabled: true,
      path: entry.fullPath,
      sourceLinkPath: entry.fullPath,
      state: "enabled",
    })
    activeSkillsForSync.set(entry.name, entry.fullPath)
  }

  // 2. Scan disabled shared skills in `<sourceDir>/.disabled`.
  for (const entry of scanSkillEntries(disabledDir)) {
    if (seenSkillNames.has(entry.name)) continue
    seenSkillNames.add(entry.name)
    const meta = readSkillMeta(entry.skillFile)
    skills.push({
      name: entry.name,
      ...(meta.description ? { description: meta.description } : {}),
      enabled: false,
      path: entry.fullPath,
      sourceLinkPath: path.join(sourceDir, entry.name),
      state: "disabled",
      detail: `Parked in ${shortenHome(disabledDir, home)}`,
    })
  }

  skills.sort((a, b) => a.name.localeCompare(b.name))

  // 3. Determine harness targets and effective modes (with Claude inheritance check).
  const harnessConfig = config.harnesses ?? {}
  const targetIds: string[] = BUILTIN_SKILL_HARNESSES.map((item) => item.id)
  for (const id of Object.keys(harnessConfig)) {
    if (!BUILTIN_HARNESS_BY_ID.has(id) && typeof harnessConfig[id] === "string") {
      targetIds.push(id)
    }
  }

  const claudeBuiltin = BUILTIN_HARNESS_BY_ID.get("claude")!
  const claudeCfg = harnessConfig.claude
  const claudeInstalled =
    claudeBuiltin.binaries.some((bin) => Boolean(which(bin))) ||
    claudeBuiltin.detectDirs(env, home).some((dir) => existsSync(dir))
  const claudeEnabled = claudeCfg === false ? false : typeof claudeCfg === "string" || claudeCfg === true ? true : claudeInstalled

  const activeNames = [...activeSkillsForSync.keys()].sort()
  const managedBrokenOrDrifted: Array<{ readonly target: string; readonly skill: string; readonly detail?: string }> = []

  const harnesses: SkillHarnessStatus[] = targetIds.map((id) => {
    const builtin = BUILTIN_HARNESS_BY_ID.get(id)
    const cfg = harnessConfig[id]
    const targetDir = path.resolve(
      typeof cfg === "string" ? expandPath(cfg, home) : builtin!.resolveDir(env, home),
    )
    const name = builtin?.name ?? customNames[id] ?? id
    const installed = builtin
      ? builtin.binaries.some((bin) => Boolean(which(bin))) || builtin.detectDirs(env, home).some((dir) => existsSync(dir))
      : existsSync(targetDir) || existsSync(path.dirname(targetDir))
    const configured: SkillHarnessStatus["configured"] =
      typeof cfg === "string"
        ? "custom-path"
        : cfg === true
          ? "enabled"
          : cfg === false
            ? "disabled"
            : "auto"
    const enabled = cfg === false ? false : typeof cfg === "string" || cfg === true ? true : installed
    const discovery: SkillHarnessDiscovery = builtin?.discovery ?? "isolated"

    let mode: SkillHarnessStatus["mode"]
    if (!enabled) {
      mode = "disabled"
    } else if (discovery === "native-agents" && sourceIsDefaultAgents && typeof cfg !== "string") {
      mode = "native"
    } else if (discovery === "inherits-claude" && claudeEnabled && typeof cfg !== "string" && cfg !== true) {
      mode = "via-claude"
    } else {
      mode = "symlink"
    }

    const harnessRecord = state.harnesses[id] ?? {}
    const items: HarnessSkillItemStatus[] = []
    let syncedCount = 0
    let pendingCount = 0
    let conflictCount = 0
    let brokenCount = 0
    let staleCount = 0

    if (mode === "symlink") {
      for (const skillName of activeNames) {
        const expectedLinkTarget = activeSkillsForSync.get(skillName)!
        const targetPath = path.join(targetDir, skillName)
        const stat = lstatSafe(targetPath)
        const recorded = harnessRecord[skillName]

        let itemState: HarnessSkillItemStatus["state"]
        let managed = false
        let detail: string | undefined

        if (stat?.isSymbolicLink()) {
          const resolved = resolveSymlink(targetPath)
          const pointsToSource =
            resolved === expectedLinkTarget ||
            isWithinDir(resolved, sourceDir) ||
            isWithinDir(resolved, legacyBuiltinDir) ||
            sameRealpath(resolved, expectedLinkTarget)
          managed = pointsToSource || Boolean(recorded && path.resolve(recorded.targetPath) === targetPath)

          if (!existsSync(resolved)) {
            itemState = "broken-symlink"
            detail = `Broken symlink -> ${shortenHome(resolved, home)}`
            brokenCount++
            if (managed) managedBrokenOrDrifted.push({ target: id, skill: skillName, detail })
          } else if (resolved === expectedLinkTarget || sameRealpath(resolved, expectedLinkTarget)) {
            itemState = "synced"
            syncedCount++
          } else if (pointsToSource) {
            itemState = "stale"
            detail = `Points to ${shortenHome(resolved, home)}; expected ${shortenHome(expectedLinkTarget, home)}`
            staleCount++
          } else {
            itemState = "foreign-symlink"
            detail = `Symlinked to ${shortenHome(resolved, home)}`
            conflictCount++
          }
        } else if (stat) {
          itemState = "unmanaged"
          detail = stat.isDirectory() ? "Existing directory/copy (not managed by Mi)" : "Existing file (not managed by Mi)"
          conflictCount++
          if (recorded) managedBrokenOrDrifted.push({ target: id, skill: skillName, detail })
        } else {
          itemState = "missing"
          pendingCount++
        }

        items.push({
          name: skillName,
          targetPath,
          expectedLinkTarget,
          state: itemState,
          managed,
          ...(detail ? { detail } : {}),
        })
      }

      // Detect stale managed symlinks for skills that were removed or disabled.
      for (const [skillName, record] of Object.entries(harnessRecord)) {
        if (activeSkillsForSync.has(skillName)) continue
        const targetPath = path.resolve(record.targetPath)
        const stat = lstatSafe(targetPath)
        if (!stat) continue
        if (stat.isSymbolicLink()) {
          staleCount++
          items.push({
            name: skillName,
            targetPath,
            expectedLinkTarget: "",
            state: "stale",
            managed: true,
            detail: "Skill disabled or removed (sync to prune)",
          })
        }
      }
    }

    // Discover harness-local skills inside `targetDir` (not managed by Mi for this harness).
    const localSkills: HarnessLocalSkill[] = []
    if (existsSync(targetDir)) {
      const activeManagedPaths = new Set(items.filter((i) => i.managed).map((i) => i.name))
      for (const entry of scanSkillEntries(targetDir)) {
        if (activeManagedPaths.has(entry.name)) continue
        const stat = lstatSafe(entry.fullPath)
        const isSymlink = Boolean(stat?.isSymbolicLink())
        const duplicate = activeSkillsForSync.has(entry.name)
        // Skip symlinks that already point into our sourceDir (for symlink mode they are already counted as synced).
        if (mode === "symlink" && isSymlink) {
          const resolved = resolveSymlink(entry.fullPath)
          if (isWithinDir(resolved, sourceDir) || isWithinDir(resolved, legacyBuiltinDir)) continue
        }
        localSkills.push({ name: entry.name, path: entry.fullPath, duplicate, isSymlink })
      }
    }

    let harnessState: SkillTargetState
    let detail: string | undefined
    if (mode === "disabled") {
      harnessState = "disabled"
      if (Object.keys(harnessRecord).length > 0) {
        detail = "Disabled in config (Mi symlinks still present; run unlink)"
      }
    } else if (mode === "native") {
      harnessState = "native"
      const dupCount = localSkills.filter((item) => item.duplicate).length
      detail =
        dupCount > 0
          ? `Reads ${shortenHome(sourceDir, home)} natively · ${dupCount} redundant local cop${dupCount === 1 ? "y" : "ies"} in ${shortenHome(targetDir, home)}`
          : `Reads ${shortenHome(sourceDir, home)} natively`
    } else if (mode === "via-claude") {
      harnessState = "via-claude"
      const dupCount = localSkills.filter((item) => item.duplicate).length
      detail =
        dupCount > 0
          ? `Reads ~/.claude/skills · ${dupCount} redundant local cop${dupCount === 1 ? "y" : "ies"} in ${shortenHome(targetDir, home)}`
          : "Reads ~/.claude/skills · no duplicate links needed"
    } else if (brokenCount > 0) {
      harnessState = "broken-symlink"
      detail = `${brokenCount} broken symlink${brokenCount === 1 ? "" : "s"}`
    } else if (conflictCount > 0) {
      harnessState = "unmanaged"
      detail = `${conflictCount} unmanaged/foreign skill${conflictCount === 1 ? "" : "s"} (use --backup or --force)`
    } else if (staleCount > 0) {
      harnessState = "stale"
      detail = `${staleCount} stale symlink${staleCount === 1 ? "" : "s"} to refresh or prune`
    } else if (pendingCount > 0) {
      harnessState = "pending"
      detail = `${pendingCount} skill${pendingCount === 1 ? "" : "s"} not linked yet`
    } else {
      harnessState = "synced"
      if (activeNames.length > 0) detail = `${syncedCount} skill${syncedCount === 1 ? "" : "s"} linked`
    }

    return {
      id,
      name,
      builtin: Boolean(builtin),
      installed,
      enabled,
      configured,
      discovery,
      mode,
      targetDir,
      state: harnessState,
      syncedCount,
      pendingCount,
      conflictCount,
      brokenCount,
      staleCount,
      items,
      localSkills,
      ...(detail ? { detail } : {}),
    }
  })

  const driftCount = harnesses.filter(
    (h) => h.mode === "symlink" && (h.state === "unmanaged" || h.state === "broken-symlink" || h.state === "drifted"),
  ).length
  const staleCount =
    legacyBuiltinLinks.length + harnesses.filter((h) => h.mode === "symlink" && h.state === "stale").length
  const pendingCount = harnesses.filter((h) => h.mode === "symlink" && h.state === "pending").length

  return {
    sourceDir,
    sourceExists,
    sourceIsDefaultAgents,
    disabledDir,
    skills,
    harnesses,
    driftCount,
    staleCount,
    pendingCount,
    managedBrokenOrDrifted,
  }
}

// ── Sync, Refresh, Toggle, Adopt, Unlink ─────────────────────────────────────────────────────

/**
 * Mirrors enabled shared skills from `sourceDir` (`~/.agents/skills`) into every symlink-mode harness,
 * pruning stale symlinks (including legacy Mi bundled-skill symlinks from earlier versions). Never clobbers
 * unmanaged files/directories or foreign symlinks unless `backup` or `force` is passed.
 */
export function syncSkills(options: SyncSkillsOptions): SkillSyncResult {
  const dryRun = options.dryRun === true
  const force = options.force === true
  const backup = options.backup === true

  const home = options.home ?? os.homedir()
  const skillsDataDir = resolveSkillsDataDir(options.dataDir)
  const legacyBuiltinDir = legacyBuiltinSkillsDir(options.dataDir)
  const sourceDir = resolveSkillsSourceDir(options.config, home)

  const report = inspectSkills(options)
  const state = readState(skillsDataDir)
  let stateDirty = Boolean(state.hasLegacyBuiltins)
  const actions: SkillSyncAction[] = []

  // 1. Prune stale symlinks inside `sourceDir` pointing into Mi's removed bundled-skills directory.
  const pruneLegacy = !options.harnesses || options.harnesses.length === 0
  if (pruneLegacy) {
    for (const legacy of findLegacyBuiltinLinks(sourceDir, legacyBuiltinDir)) {
      if (!dryRun) {
        rmSync(legacy.linkPath, { force: true })
        stateDirty = true
      }
      actions.push({ target: "shared", skill: legacy.name, targetPath: legacy.linkPath, action: "pruned" })
    }
  }

  const currentReport = dryRun ? report : inspectSkills(options)
  const selectedHarnesses = selectHarnesses(currentReport.harnesses, options.harnesses, "sync")

  // 2. Sync per-skill symlinks into symlink-mode harnesses.
  for (const harness of selectedHarnesses) {
    if (harness.mode !== "symlink") {
      if (options.harnesses?.includes(harness.id)) {
        actions.push({
          target: harness.id,
          skill: "*",
          targetPath: harness.targetDir,
          action: "skipped",
          reason:
            harness.mode === "native"
              ? `Reads ${shortenHome(sourceDir, home)} natively (no symlinks needed)`
              : harness.mode === "via-claude"
                ? "Reads ~/.claude/skills natively (no duplicate links needed)"
                : harness.configured === "disabled"
                  ? `Disabled in config.json ("${harness.id}": false)`
                  : "Harness is not installed (enable in config.json to sync)",
        })
      }
      continue
    }

    const harnessRecords = (state.harnesses[harness.id] ??= {})

    for (const item of harness.items) {
      if (item.expectedLinkTarget === "") {
        // Stale managed link for disabled/removed skill -> prune cleanly.
        if (!dryRun) {
          rmSync(item.targetPath, { force: true })
          delete harnessRecords[item.name]
          stateDirty = true
        }
        actions.push({ target: harness.id, skill: item.name, targetPath: item.targetPath, action: "pruned" })
        continue
      }

      if (item.state === "synced") {
        if (!harnessRecords[item.name] && !dryRun) {
          harnessRecords[item.name] = {
            targetPath: item.targetPath,
            linkTarget: item.expectedLinkTarget,
            syncedAt: Date.now(),
          }
          stateDirty = true
        }
        actions.push({
          target: harness.id,
          skill: item.name,
          targetPath: item.targetPath,
          action: "unchanged",
          linkTarget: item.expectedLinkTarget,
        })
        continue
      }

      const needsOverride = item.state === "unmanaged" || item.state === "foreign-symlink" || item.state === "broken-symlink"
      if (needsOverride && !force && !backup) {
        actions.push({
          target: harness.id,
          skill: item.name,
          targetPath: item.targetPath,
          action: "skipped",
          reason: item.detail ?? `${item.state} (pass --backup or --force to replace)`,
        })
        continue
      }

      const existingStat = lstatSafe(item.targetPath)
      let backupPath: string | undefined
      if (backup && existingStat !== undefined && !item.managed) {
        backupPath = nextBackupPath(item.targetPath)
      }

      if (!dryRun) {
        mkdirSync(harness.targetDir, { recursive: true })
        if (backupPath) {
          renameSync(item.targetPath, backupPath)
        } else if (existingStat?.isDirectory()) {
          rmSync(item.targetPath, { recursive: true, force: true })
        }
        replaceSymlinkAtomic(item.expectedLinkTarget, item.targetPath)
        harnessRecords[item.name] = {
          targetPath: item.targetPath,
          linkTarget: item.expectedLinkTarget,
          syncedAt: Date.now(),
        }
        stateDirty = true
      }

      actions.push({
        target: harness.id,
        skill: item.name,
        targetPath: item.targetPath,
        action: existingStat ? "updated" : "linked",
        linkTarget: item.expectedLinkTarget,
        ...(backupPath ? { backupPath } : {}),
      })
    }
  }

  if (!dryRun && (stateDirty || !state.initialized)) {
    writeState(skillsDataDir, { ...state, initialized: true })
  }

  return {
    sourceDir,
    dryRun,
    actions,
    status: dryRun ? currentReport : inspectSkills(options),
  }
}

/**
 * Startup-safe refresh: only runs if the user has previously synced (`state.initialized === true` or
 * managed symlinks already exist). Never creates symlinks unasked on first install, and never overwrites
 * unmanaged files/directories or foreign symlinks.
 */
export function refreshManagedSkills(options: SkillsOptions): SkillSyncResult {
  const skillsDataDir = resolveSkillsDataDir(options.dataDir)
  const state = readState(skillsDataDir)
  const hasManaged =
    state.initialized === true ||
    state.hasLegacyBuiltins === true ||
    Object.values(state.harnesses).some((map) => Object.keys(map).length > 0)

  if (!hasManaged) {
    return {
      sourceDir: resolveSkillsSourceDir(options.config, options.home),
      dryRun: false,
      actions: [],
      status: inspectSkills(options),
    }
  }

  return syncSkills(options)
}

/**
 * Toggles a shared skill on or off by moving it between `<source>/<name>` and `<source>/.disabled/<name>`
 * and reconciling synced harness symlinks immediately.
 */
export function toggleSkill(
  name: string,
  enabled: boolean | undefined,
  options: SkillsOptions,
): SkillToggleResult {
  const trimmed = name.trim()
  if (!trimmed) throw new Error("Provide a skill name to toggle")

  const report = inspectSkills(options)
  const entry = report.skills.find((s) => s.name === trimmed)
  if (!entry) {
    throw new Error(`Unknown skill "${trimmed}". Run \`mi skills status\` to list available skills.`)
  }

  const nextEnabled = enabled ?? !entry.enabled
  const home = options.home ?? os.homedir()
  const sourceDir = resolveSkillsSourceDir(options.config, home)
  const disabledDir = resolveDisabledSkillsDir(sourceDir)

  const activePath = path.join(sourceDir, trimmed)
  const parkedPath = path.join(disabledDir, trimmed)
  if (nextEnabled) {
    if (lstatSafe(activePath) === undefined && lstatSafe(parkedPath) !== undefined) {
      mkdirSync(sourceDir, { recursive: true })
      renameSync(parkedPath, activePath)
    }
  } else {
    if (lstatSafe(activePath) !== undefined) {
      mkdirSync(disabledDir, { recursive: true })
      if (lstatSafe(parkedPath) !== undefined) {
        rmSync(parkedPath, { recursive: true, force: true })
      }
      renameSync(activePath, parkedPath)
    }
  }

  // Immediately reconcile symlinks across managed harnesses.
  const synced = syncSkills(options)
  return {
    name: trimmed,
    enabled: nextEnabled,
    actions: synced.actions,
    status: synced.status,
  }
}

/**
 * Adopts a skill directory (from `<harness>:<skill>`, a harness ID to adopt all non-duplicate local skills,
 * or an explicit filesystem path) into the canonical shared source directory (`~/.agents/skills`).
 */
export function adoptSkill(sourceRef: string, options: AdoptSkillOptions): SkillAdoptResult[] {
  const home = options.home ?? os.homedir()
  const trimmed = sourceRef.trim()
  if (!trimmed) throw new Error("Provide a harness ID (`claude`), `<harness>:<skill>`, or a skill directory path")

  const report = inspectSkills(options)
  const candidates: Array<{ readonly name: string; readonly fromPath: string }> = []

  const colonIdx = trimmed.indexOf(":")
  const harnessById = new Map(report.harnesses.map((h) => [h.id, h]))

  if (colonIdx > 0 && harnessById.has(trimmed.slice(0, colonIdx))) {
    const harness = harnessById.get(trimmed.slice(0, colonIdx))!
    const skillName = trimmed.slice(colonIdx + 1).trim()
    const match = harness.localSkills.find((s) => s.name === skillName)
    if (!match) {
      throw new Error(`No adoptable local skill "${skillName}" in ${harness.name} (${shortenHome(harness.targetDir, home)})`)
    }
    candidates.push({ name: match.name, fromPath: match.path })
  } else if (harnessById.has(trimmed)) {
    const harness = harnessById.get(trimmed)!
    const adoptable = harness.localSkills.filter((s) => !s.duplicate)
    if (adoptable.length === 0) {
      throw new Error(`No non-duplicate local skills found in ${harness.name} (${shortenHome(harness.targetDir, home)})`)
    }
    for (const item of adoptable) candidates.push({ name: item.name, fromPath: item.path })
  } else {
    const resolved = path.resolve(expandPath(trimmed, home))
    const skillDir = path.basename(resolved) === "SKILL.md" ? path.dirname(resolved) : resolved
    if (!existsSync(path.join(skillDir, "SKILL.md"))) {
      throw new Error(`No SKILL.md found in ${skillDir}`)
    }
    candidates.push({ name: path.basename(skillDir), fromPath: skillDir })
  }

  mkdirSync(report.sourceDir, { recursive: true })
  const results: SkillAdoptResult[] = []

  for (const candidate of candidates) {
    const destPath = path.join(report.sourceDir, candidate.name)
    const fromResolved = path.resolve(candidate.fromPath)
    const fromStat = lstatSafe(fromResolved)
    const realFrom = fromStat?.isSymbolicLink() ? resolveSymlink(fromResolved) : fromResolved
    if (realFrom === path.resolve(destPath)) {
      results.push({ name: candidate.name, fromPath: fromResolved, destPath, status: report })
      continue
    }

    const destStat = lstatSafe(destPath)
    if (destStat !== undefined && !options.force && !options.backup) {
      throw new Error(`${shortenHome(destPath, home)} already exists. Pass --backup or --force to replace it.`)
    }

    let backupPath: string | undefined
    if (destStat !== undefined && options.backup) {
      backupPath = nextBackupPath(destPath)
      renameSync(destPath, backupPath)
    } else if (destStat !== undefined) {
      rmSync(destPath, { recursive: true, force: true })
    }

    if (fromStat?.isSymbolicLink()) {
      const linkTarget = readlinkSync(fromResolved)
      const absTarget = path.resolve(path.dirname(fromResolved), linkTarget)
      symlinkSync(absTarget, destPath)
      if (options.move) rmSync(fromResolved, { force: true })
    } else if (options.move) {
      renameSync(fromResolved, destPath)
    } else {
      cpSync(fromResolved, destPath, { recursive: true })
    }

    results.push({
      name: candidate.name,
      fromPath: fromResolved,
      destPath,
      ...(backupPath ? { backupPath } : {}),
      status: report,
    })
  }

  const finalStatus = inspectSkills(options)
  return results.map((item) => ({ ...item, status: finalStatus }))
}

/** Removes Mi-managed symlinks from harnesses (and any legacy bundled-skill symlinks from `sourceDir`); never touches user skills. */
export function unlinkSkills(options: UnlinkSkillsOptions): SkillSyncResult {
  const dryRun = options.dryRun === true
  const home = options.home ?? os.homedir()
  const sourceDir = resolveSkillsSourceDir(options.config, home)
  const skillsDataDir = resolveSkillsDataDir(options.dataDir)
  const legacyBuiltinDir = legacyBuiltinSkillsDir(options.dataDir)
  const report = inspectSkills(options)
  const state = readState(skillsDataDir)
  let stateDirty = Boolean(state.hasLegacyBuiltins)
  const actions: SkillSyncAction[] = []

  const selectedHarnesses = selectHarnesses(report.harnesses, options.harnesses, "unlink")
  for (const harness of selectedHarnesses) {
    const records = state.harnesses[harness.id] ?? {}
    const seen = new Set<string>()

    // Check recorded links and any symlinks in targetDir pointing into sourceDir or legacyBuiltinDir.
    for (const [skillName, record] of Object.entries(records)) {
      seen.add(skillName)
      const targetPath = path.resolve(record.targetPath)
      const stat = lstatSafe(targetPath)
      if (stat?.isSymbolicLink()) {
        const resolved = resolveSymlink(targetPath)
        const pointsToMi =
          isWithinDir(resolved, sourceDir) ||
          isWithinDir(resolved, legacyBuiltinDir) ||
          resolved === path.resolve(record.linkTarget)
        if (pointsToMi) {
          if (!dryRun) rmSync(targetPath, { force: true })
          actions.push({ target: harness.id, skill: skillName, targetPath, action: "unlinked" })
        }
      }
      if (!dryRun) {
        delete records[skillName]
        stateDirty = true
      }
    }

    if (existsSync(harness.targetDir)) {
      try {
        for (const entry of readdirSync(harness.targetDir, { withFileTypes: true })) {
          if (seen.has(entry.name) || !entry.isSymbolicLink()) continue
          const targetPath = path.join(harness.targetDir, entry.name)
          const resolved = resolveSymlink(targetPath)
          if (isWithinDir(resolved, sourceDir) || isWithinDir(resolved, legacyBuiltinDir)) {
            if (!dryRun) rmSync(targetPath, { force: true })
            actions.push({ target: harness.id, skill: entry.name, targetPath, action: "unlinked" })
          }
        }
      } catch {}
    }

    if (!dryRun && state.harnesses[harness.id] && Object.keys(state.harnesses[harness.id]!).length === 0) {
      delete state.harnesses[harness.id]
      stateDirty = true
    }
  }

  // Also remove any legacy bundled-skill symlinks inside `sourceDir` when unlinking all harnesses.
  if (!options.harnesses || options.harnesses.length === 0) {
    for (const legacy of findLegacyBuiltinLinks(sourceDir, legacyBuiltinDir)) {
      if (!dryRun) {
        rmSync(legacy.linkPath, { force: true })
        stateDirty = true
      }
      actions.push({ target: "shared", skill: legacy.name, targetPath: legacy.linkPath, action: "unlinked" })
    }
  }

  if (!dryRun && stateDirty) {
    const stillManaged = Object.values(state.harnesses).some((map) => Object.keys(map).length > 0)
    writeState(skillsDataDir, { version: 1, harnesses: state.harnesses, initialized: stillManaged })
  }

  return {
    sourceDir,
    dryRun,
    actions,
    status: dryRun ? report : inspectSkills(options),
  }
}

// ── Formatting ───────────────────────────────────────────────────────────────────────────────

/** Formats a human-readable status report for `mi skills status`. */
export function formatSkillsStatus(report: SkillsStatusReport, home = os.homedir()): string {
  const out: string[] = []
  out.push(`Source: ${shortenHome(report.sourceDir, home)} (${report.sourceExists ? "present" : "missing"})`)
  const enabledCount = report.skills.filter((s) => s.enabled).length
  out.push(`Skills: ${enabledCount}/${report.skills.length} shared enabled`)
  out.push("")

  if (report.skills.length > 0) {
    const nameWidth = Math.max(12, ...report.skills.map((s) => s.name.length))
    out.push("Skills:")
    for (const skill of report.skills) {
      const flag = skill.enabled ? "[on ]" : "[off]"
      const state = skill.detail ? `${skill.state.padEnd(10)}  (${skill.detail})` : skill.state
      out.push(`  ${flag}  ${skill.name.padEnd(nameWidth)}  ${state}`)
    }
    out.push("")
  }

  const visible = report.harnesses.filter((h) => h.enabled || h.configured === "disabled" || h.localSkills.length > 0)
  const rows = visible.length > 0 ? visible : report.harnesses
  const idWidth = Math.max(8, ...rows.map((r) => r.id.length))
  const stateWidth = Math.max(10, ...rows.map((r) => r.state.length))

  out.push("Harnesses:")
  for (const harness of rows) {
    const id = harness.id.padEnd(idWidth)
    const state = harness.state.padEnd(stateWidth)
    const dest = shortenHome(harness.targetDir, home)
    const extra = harness.detail ? `  (${harness.detail})` : ""
    out.push(`  ${id}  ${state}  ${dest}${extra}`)
  }

  if (report.pendingCount > 0 || report.staleCount > 0 || report.driftCount > 0) {
    out.push("")
    out.push(
      report.driftCount > 0
        ? "Run `mi skills sync` for safe targets, or `mi skills sync --backup` to back up and link conflicting skills."
        : "Run `mi skills sync` to link shared skills across harnesses.",
    )
  }
  return out.join("\n")
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────

function selectHarnesses(
  harnesses: ReadonlyArray<SkillHarnessStatus>,
  filter: ReadonlyArray<string> | undefined,
  op: "sync" | "unlink",
): ReadonlyArray<SkillHarnessStatus> {
  if (!filter || filter.length === 0) return harnesses
  const byId = new Map(harnesses.map((item) => [item.id, item]))
  const selected: SkillHarnessStatus[] = []
  for (const id of filter) {
    const target = byId.get(id)
    if (!target) {
      throw new Error(`Unknown harness "${id}" for skills ${op}. Known: ${harnesses.map((h) => h.id).join(", ")}`)
    }
    selected.push(target)
  }
  return selected
}

function scanSkillEntries(dir: string): Array<{ readonly name: string; readonly fullPath: string; readonly skillFile: string }> {
  if (!existsSync(dir)) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: Array<{ readonly name: string; readonly fullPath: string; readonly skillFile: string }> = []
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const fullPath = path.join(dir, entry.name)
    const skillFile = path.join(fullPath, "SKILL.md")
    if (!existsSync(skillFile)) continue
    out.push({ name: entry.name, fullPath, skillFile })
  }
  return out.toSorted((a, b) => a.name.localeCompare(b.name))
}

function readYamlField(frontmatter: string, key: string): string | undefined {
  const lines = frontmatter.split(/\r?\n/)
  const pattern = new RegExp(`^\\s*${key}:\\s*(.*)$`)
  for (let i = 0; i < lines.length; i++) {
    const match = pattern.exec(lines[i]!)
    if (!match) continue
    const raw = match[1]!.trim()
    // Multiline YAML block scalar (`>`, `>-`, `>+`, `|`, `|-`, `|+`)
    if (/^[>|][+-]?\d*$/.test(raw)) {
      const folded = raw.startsWith(">")
      const block: string[] = []
      let baseIndent: number | undefined
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j]!
        if (line.trim() === "") {
          if (baseIndent !== undefined) block.push("")
          continue
        }
        const indent = /^(\s*)/.exec(line)![1]!.length
        if (indent === 0) break
        if (baseIndent === undefined) baseIndent = indent
        if (indent < baseIndent) break
        block.push(line.slice(baseIndent).trimEnd())
      }
      while (block.length > 0 && block[block.length - 1] === "") block.pop()
      const joined = folded ? block.map((line) => line.trim()).filter(Boolean).join(" ") : block.join("\n")
      return joined.trim() || undefined
    }
    const unquoted = raw.replace(/^["']|["']$/g, "").trim()
    return unquoted || undefined
  }
  return undefined
}

function readSkillMeta(skillFile: string): { readonly name?: string; readonly description?: string } {
  try {
    const head = readFileSync(skillFile, "utf8").slice(0, 4096)
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head)
    if (!frontmatter?.[1]) return {}
    const name = readYamlField(frontmatter[1], "name")
    const description = readYamlField(frontmatter[1], "description")
    return {
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
    }
  } catch {
    return {}
  }
}

function findLegacyBuiltinLinks(
  sourceDir: string,
  legacyBuiltinDir: string,
): Array<{ readonly name: string; readonly linkPath: string }> {
  if (!existsSync(sourceDir)) return []
  let entries
  try {
    entries = readdirSync(sourceDir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: Array<{ readonly name: string; readonly linkPath: string }> = []
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !entry.isSymbolicLink()) continue
    const linkPath = path.join(sourceDir, entry.name)
    try {
      const resolved = resolveSymlink(linkPath)
      if (isWithinDir(resolved, legacyBuiltinDir)) {
        out.push({ name: entry.name, linkPath })
      }
    } catch {}
  }
  return out.toSorted((a, b) => a.name.localeCompare(b.name))
}

function readState(skillsDataDir: string): SkillsState {
  const file = path.join(skillsDataDir, "state.json")
  if (!existsSync(file)) return { version: 1, harnesses: {} }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      version?: unknown
      builtins?: unknown
      harnesses?: unknown
      initialized?: unknown
    }
    if (parsed?.version === 1) {
      const hasLegacyBuiltins =
        Boolean(parsed.builtins) &&
        typeof parsed.builtins === "object" &&
        !Array.isArray(parsed.builtins) &&
        Object.keys(parsed.builtins as Record<string, unknown>).length > 0
      return {
        version: 1,
        harnesses:
          parsed.harnesses && typeof parsed.harnesses === "object"
            ? Object.fromEntries(
                Object.entries(parsed.harnesses as Record<string, unknown>).map(([k, v]) => [
                  k,
                  v && typeof v === "object" ? { ...(v as Record<string, ManagedLinkRecord>) } : {},
                ]),
              )
            : {},
        ...(parsed.initialized === true ? { initialized: true } : {}),
        ...(hasLegacyBuiltins ? { hasLegacyBuiltins: true } : {}),
      }
    }
  } catch {}
  return { version: 1, harnesses: {} }
}

function writeState(skillsDataDir: string, state: SkillsState): void {
  mkdirSync(skillsDataDir, { recursive: true })
  const persisted = {
    version: 1 as const,
    harnesses: state.harnesses,
    ...(state.initialized === true ? { initialized: true } : {}),
  }
  writeFileAtomic(path.join(skillsDataDir, "state.json"), `${JSON.stringify(persisted, null, 2)}\n`)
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

function resolveSymlink(linkPath: string): string {
  return path.resolve(path.dirname(linkPath), readlinkSync(linkPath))
}

function sameRealpath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

function lstatSafe(filePath: string) {
  try {
    return lstatSync(filePath)
  } catch {
    return undefined
  }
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

function defaultWhich(binary: string): string | null {
  return typeof Bun !== "undefined" ? Bun.which(binary) : null
}
