// Project trust for executable code inside a repository (.mi/plugins and .mi/tools).
// User-level ~/.config/mi/{plugins,tools} are implicitly trusted; repository-local code is untrusted
// until the user explicitly approves its exact file content hashes. Any modification invalidates trust.
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

export interface TrustEntry {
  readonly trustedAt: number
  /** Relative path (from project root, POSIX separators) -> SHA-256 hex digest. */
  readonly files: Record<string, string>
}

export interface TrustChange {
  readonly path: string
  readonly reason: "added" | "modified" | "removed"
}

export interface ProjectTrustStatus {
  readonly project: string
  readonly state: "none" | "trusted" | "untrusted" | "changed"
  readonly files: ReadonlyArray<string>
  readonly changes: ReadonlyArray<TrustChange>
  readonly trustedAt?: number
}

const TRUST_FILE = "trust.json"
const MAX_HASH_FILES = 500
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".cache"])

/** Canonicalizes a project path so symlinks and trailing slashes share one trust key. */
export function canonicalProject(directory: string): string {
  const resolved = path.resolve(directory)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

/** Collects deterministic SHA-256 hashes for every file and symlink under `<project>/.mi/plugins` and `<project>/.mi/tools`. */
export function fingerprintProjectCode(projectDir: string): Record<string, string> {
  const root = canonicalProject(projectDir)
  const files: Record<string, string> = {}
  const roots = [path.join(root, ".mi", "tools"), path.join(root, ".mi", "plugins")]
  const visitedDirs = new Set<string>()
  let count = 0

  const walk = (dir: string) => {
    if (count >= MAX_HASH_FILES || !existsSync(dir)) return
    let realDir = dir
    try {
      realDir = realpathSync(dir)
    } catch {}
    if (visitedDirs.has(realDir)) return
    visitedDirs.add(realDir)

    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of entries) {
      if (count >= MAX_HASH_FILES) break
      if (SKIP_DIRS.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      let lstats
      try {
        lstats = lstatSync(full)
      } catch {
        continue
      }
      if (lstats.isSymbolicLink()) {
        count++
        const rel = path.relative(root, full).replaceAll("\\", "/")
        let linkTarget: string
        try {
          linkTarget = readlinkSync(full)
        } catch {
          files[rel] = "symlink:unreadable"
          continue
        }
        let targetStats
        try {
          targetStats = statSync(full)
        } catch {
          const digest = createHash("sha256").update(linkTarget).digest("hex")
          files[rel] = `symlink:dangling:${digest}`
          continue
        }
        if (targetStats.isDirectory()) {
          const digest = createHash("sha256").update(linkTarget).digest("hex")
          files[rel] = `symlink:dir:${digest}`
          walk(full)
          continue
        }
        if (targetStats.isFile()) {
          try {
            const digest = createHash("sha256").update(linkTarget).update("\0").update(readFileSync(full)).digest("hex")
            files[rel] = `symlink:file:${digest}`
          } catch {
            files[rel] = `symlink:unreadable:${createHash("sha256").update(linkTarget).digest("hex")}`
          }
          continue
        }
        const digest = createHash("sha256").update(linkTarget).digest("hex")
        files[rel] = `symlink:other:${digest}`
        continue
      }
      if (lstats.isDirectory()) {
        walk(full)
        continue
      }
      if (!lstats.isFile()) continue
      count++
      const rel = path.relative(root, full).replaceAll("\\", "/")
      try {
        const digest = createHash("sha256").update(readFileSync(full)).digest("hex")
        files[rel] = digest
      } catch {
        files[rel] = "unreadable"
      }
    }
  }

  for (const dir of roots) walk(dir)
  return files
}

export class TrustStore {
  private readonly file: string
  private entries: Record<string, TrustEntry>

  constructor(dataDir: string) {
    this.file = path.join(dataDir, TRUST_FILE)
    this.entries = this.load()
  }

  private load(): Record<string, TrustEntry> {
    if (!existsSync(this.file)) return {}
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
      const result: Record<string, TrustEntry> = {}
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue
        const rec = value as { trustedAt?: unknown; files?: unknown }
        if (typeof rec.trustedAt !== "number" || !rec.files || typeof rec.files !== "object" || Array.isArray(rec.files)) continue
        const files: Record<string, string> = {}
        for (const [rel, hash] of Object.entries(rec.files as Record<string, unknown>)) {
          if (typeof hash === "string") files[rel] = hash
        }
        result[key] = { trustedAt: rec.trustedAt, files }
      }
      return result
    } catch {
      return {}
    }
  }

  private save() {
    mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(this.entries, null, 2), { mode: 0o600 })
    renameSync(tmp, this.file)
  }

  /** Reloads from disk in case another process updated trust.json. */
  reload() {
    this.entries = this.load()
  }

  /** Evaluates the current trust state of `<project>/.mi/{plugins,tools}`. */
  status(projectDir: string): ProjectTrustStatus {
    this.reload()
    const project = canonicalProject(projectDir)
    const current = fingerprintProjectCode(project)
    const fileList = Object.keys(current).sort()
    if (fileList.length === 0) {
      return { project, state: "none", files: [], changes: [] }
    }
    const stored = this.entries[project]
    if (!stored) {
      return {
        project,
        state: "untrusted",
        files: fileList,
        changes: fileList.map((file) => ({ path: file, reason: "added" })),
      }
    }
    const changes: TrustChange[] = []
    for (const file of fileList) {
      const prev = stored.files[file]
      if (prev === undefined) changes.push({ path: file, reason: "added" })
      else if (prev !== current[file]) changes.push({ path: file, reason: "modified" })
    }
    for (const file of Object.keys(stored.files)) {
      if (!(file in current)) changes.push({ path: file, reason: "removed" })
    }
    if (changes.length > 0) {
      return { project, state: "changed", files: fileList, changes, trustedAt: stored.trustedAt }
    }
    return { project, state: "trusted", files: fileList, changes: [], trustedAt: stored.trustedAt }
  }

  /** Approves the current exact file hashes of `<project>/.mi/{plugins,tools}`. */
  approve(projectDir: string): ProjectTrustStatus {
    this.reload()
    const project = canonicalProject(projectDir)
    const files = fingerprintProjectCode(project)
    const fileList = Object.keys(files).sort()
    if (fileList.length === 0) {
      delete this.entries[project]
      this.save()
      return { project, state: "none", files: [], changes: [] }
    }
    const trustedAt = Date.now()
    this.entries[project] = { trustedAt, files }
    this.save()
    return { project, state: "trusted", files: fileList, changes: [], trustedAt }
  }

  /** Revokes trust for a project. */
  revoke(projectDir: string): ProjectTrustStatus {
    this.reload()
    const project = canonicalProject(projectDir)
    delete this.entries[project]
    this.save()
    return this.status(project)
  }

  /** Lists all stored trust records. */
  list(): ReadonlyArray<{ readonly project: string; readonly trustedAt: number; readonly fileCount: number }> {
    this.reload()
    return Object.entries(this.entries).map(([project, entry]) => ({
      project,
      trustedAt: entry.trustedAt,
      fileCount: Object.keys(entry.files).length,
    }))
  }
}
