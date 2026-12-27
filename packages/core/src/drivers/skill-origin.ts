// Classifies where a harness's skills come from: project-local, shared cross-harness (~/.agents/skills),
// or harness-specific (~/.claude/skills, ~/.gemini/..., etc.).
import { existsSync, readdirSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SkillOrigin } from "../driver"

export interface SkillDirSource {
  readonly dir: string
  readonly origin: SkillOrigin
}

/** Walks `directory` up to the nearest `.git` root (or filesystem root) and returns candidate skill directories. */
export function ancestorSkillDirs(directory: string, relativeDirs: ReadonlyArray<string>): string[] {
  if (!directory || relativeDirs.length === 0) return []
  const result: string[] = []
  let current = path.resolve(directory)
  for (let depth = 0; depth < 32; depth++) {
    for (const rel of relativeDirs) result.push(path.join(current, rel))
    if (existsSync(path.join(current, ".git"))) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return result
}

/** Scans skill directories in priority order for `<name>/SKILL.md`, mapping folder & frontmatter names to origins. */
export function discoverSkillOrigins(sources: ReadonlyArray<SkillDirSource>): Map<string, SkillOrigin> {
  const origins = new Map<string, SkillOrigin>()
  const visited = new Set<string>()
  for (const { dir, origin } of sources) {
    if (!dir || visited.has(dir)) continue
    visited.add(dir)
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const skillDir = path.join(dir, entry.name)
      const skillFile = path.join(skillDir, "SKILL.md")
      if (!existsSync(skillFile)) continue
      if (!origins.has(entry.name)) origins.set(entry.name, origin)
      try {
        const head = readFileSync(skillFile, "utf8").slice(0, 2048)
        const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head)
        const declared = frontmatter && /^\s*name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(frontmatter[1]!)
        const name = declared?.[1]?.trim()
        if (name && !origins.has(name)) origins.set(name, origin)
      } catch {}
    }
  }
  return origins
}

/** Standard skill directory order: project > shared (~/.agents/skills) > harness. */
export function standardSkillSources(input: {
  readonly directory?: string
  readonly projectDirs: ReadonlyArray<string>
  readonly harnessDirs: ReadonlyArray<string>
  readonly sharedDirs?: ReadonlyArray<string>
  readonly home?: string
}): SkillDirSource[] {
  const home = input.home ?? os.homedir()
  const sources: SkillDirSource[] = []
  if (input.directory) {
    for (const dir of ancestorSkillDirs(input.directory, input.projectDirs)) sources.push({ dir, origin: "project" })
  }
  for (const rel of input.sharedDirs ?? [".agents/skills", ".agent/skills"]) {
    sources.push({ dir: path.join(home, rel), origin: "shared" })
  }
  for (const rel of input.harnessDirs) {
    sources.push({ dir: path.join(home, rel), origin: "harness" })
  }
  return sources
}

const isWithin = (parent: string, target: string) => {
  const rel = path.relative(parent, target)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/** Classifies a skill's origin from its on-disk path (used by drivers whose API already returns `path`). */
export function classifySkillPath(
  skillPath: string,
  options?: { readonly directory?: string; readonly home?: string },
): SkillOrigin | undefined {
  if (!skillPath) return undefined
  const resolved = path.resolve(skillPath)
  const normalized = resolved.split(path.sep).join("/")
  const home = path.resolve(options?.home ?? os.homedir())

  if (isWithin(path.join(home, ".agents/skills"), resolved) || isWithin(path.join(home, ".agent/skills"), resolved)) {
    return "shared"
  }
  if (options?.directory) {
    const resolvedDir = path.resolve(options.directory)
    const roots = ancestorSkillDirs(resolvedDir, [""])
    const outermost = roots[roots.length - 1]
    const projectRoot = outermost && existsSync(path.join(outermost, ".git")) ? outermost : resolvedDir
    if (projectRoot !== home && path.dirname(projectRoot) !== projectRoot && isWithin(projectRoot, resolved)) {
      return "project"
    }
  }
  if (
    /(?:^|\/)\.(?:claude|gemini|codex|copilot|opencode)(?:\/|$)/.test(normalized) ||
    isWithin(path.join(home, ".config/opencode"), resolved)
  ) {
    return "harness"
  }
  return undefined
}
