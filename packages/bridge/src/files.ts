// File lookups behind `@` mentions and the file browser.
import { realpathSync } from "node:fs"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { isInside } from "./context"
import { badRequest, HttpError } from "./http"

export interface FileEntry {
  readonly path: string
  readonly type: "file" | "directory"
}

const LIST_TTL_MS = 10_000
const EVICT_IDLE_MS = 60_000

interface CachedFiles {
  readonly at: number
  readonly files: string[]
  readonly filesLower: string[]
  readonly dirs: string[]
  readonly dirsLower: string[]
}

export class Files {
  private cache: CachedFiles | undefined
  private inflight: Promise<CachedFiles> | undefined
  private evictTimer: ReturnType<typeof setTimeout> | undefined

  constructor(readonly root: string) {}

  dispose() {
    clearTimeout(this.evictTimer)
    this.evictTimer = undefined
    this.cache = undefined
  }

  private scheduleEviction() {
    clearTimeout(this.evictTimer)
    this.evictTimer = setTimeout(() => {
      this.evictTimer = undefined
      this.cache = undefined
    }, EVICT_IDLE_MS)
    this.evictTimer.unref?.()
  }

  /** Tracked and untracked-but-not-ignored files and their parent directories, relative to the root. */
  private async all(): Promise<CachedFiles> {
    if (this.cache && Date.now() - this.cache.at < LIST_TTL_MS) {
      this.scheduleEviction()
      return this.cache
    }
    if (this.inflight) return this.inflight
    const pending = (async () => {
      let files: string[]
      try {
        const proc = Bun.spawn(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
          cwd: this.root,
          stdout: "pipe",
          stderr: "ignore",
        })
        const text = await new Response(proc.stdout).text()
        files = (await proc.exited) === 0 ? text.split("\0").filter(Boolean) : await walk(this.root)
      } catch {
        files = await walk(this.root)
      }
      const dirs = directories(files)
      const entry: CachedFiles = {
        at: Date.now(),
        files,
        filesLower: files.map((file) => file.toLowerCase()),
        dirs,
        dirsLower: dirs.map((dir) => dir.toLowerCase()),
      }
      this.cache = entry
      this.scheduleEviction()
      return entry
    })().finally(() => {
      if (this.inflight === pending) this.inflight = undefined
    })
    this.inflight = pending
    return pending
  }

  async find(query: string, type: "file" | "directory" | undefined, limit: number): Promise<FileEntry[]> {
    if (limit <= 0) return []
    const { files, filesLower, dirs, dirsLower } = await this.all()
    const needle = query.toLowerCase()
    const matches: (FileEntry & { score: number })[] = []
    const results: FileEntry[] = []

    function keepBest() {
      matches.sort((a, b) => b.score - a.score || a.path.length - b.path.length)
      if (matches.length > limit) matches.length = limit
    }

    function search(paths: string[], lower: string[], kind: FileEntry["type"]) {
      for (let i = 0; i < paths.length; i++) {
        const entryPath = paths[i]!
        if (!needle) {
          if (results.length === limit) break
          results.push({ path: entryPath, type: kind })
          continue
        }
        const points = score(lower[i]!, needle)
        if (!points) continue
        matches.push({ path: entryPath, type: kind, score: points })
        // A discarded match can never re-enter the top results as more paths arrive.
        if (matches.length === 2 * limit) keepBest()
      }
    }

    if (type !== "file") search(dirs, dirsLower, "directory")
    if (type !== "directory") search(files, filesLower, "file")
    if (!needle) return results
    keepBest()
    return matches.map(({ path, type }) => ({ path, type }))
  }

  /**
   * Lists a directory. Relative paths are resolved strictly inside `root` (rejecting traversal and escaping symlinks).
   * Explicit absolute paths are allowed so `/move` directory completion can browse parent/home directories.
   */
  async list(relative = ""): Promise<FileEntry[]> {
    if (relative.includes("\0")) throw badRequest("Invalid directory path")
    const absolute = path.isAbsolute(relative)
    const dir = absolute ? path.resolve(relative) : this.resolve(relative)
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    return entries
      .filter((entry) => entry.name !== ".git")
      .map((entry) => ({
        path: absolute ? path.join(dir, entry.name) : path.posix.join(relative, entry.name),
        type: entry.isDirectory() ? ("directory" as const) : ("file" as const),
      }))
  }

  private canonicalRoot() {
    try {
      return realpathSync(this.root)
    } catch {
      return path.resolve(this.root)
    }
  }

  /** An absolute canonical path strictly inside the root; rejects traversal and escaping symlinks. */
  resolve(relative: string): string {
    if (relative.includes("\0")) throw badRequest("Invalid file path")
    const root = path.resolve(this.root)
    const resolved = path.resolve(root, relative)
    if (!isInside(root, resolved)) throw badRequest("Path escapes root directory")
    const realRoot = this.canonicalRoot()
    try {
      const real = realpathSync(resolved)
      if (!isInside(realRoot, real)) throw badRequest("Path escapes root directory")
      return real
    } catch (error) {
      if (error instanceof HttpError) throw error
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw badRequest("Invalid file path")
      // Check nearest existing ancestor so missing targets through an escaping symlink are rejected too.
      let ancestor = path.dirname(resolved)
      while (true) {
        try {
          const realAncestor = realpathSync(ancestor)
          if (!isInside(realRoot, realAncestor)) throw badRequest("Path escapes root directory")
          break
        } catch (inner) {
          if (inner instanceof HttpError) throw inner
          const parent = path.dirname(ancestor)
          if (parent === ancestor) break
          ancestor = parent
        }
      }
      return resolved
    }
  }
}

function directories(files: string[]) {
  const set = new Set<string>()
  for (const file of files) {
    let dir = path.posix.dirname(file)
    while (dir !== "." && !set.has(dir)) {
      set.add(dir)
      dir = path.posix.dirname(dir)
    }
  }
  return [...set].sort()
}

/** Subsequence match, favouring matches in the file name and contiguous runs. */
function score(haystack: string, needle: string) {
  let index = 0
  let points = 0
  let run = 0
  for (const char of needle) {
    const found = haystack.indexOf(char, index)
    if (found === -1) return 0
    run = found === index ? run + 1 : 1
    points += run
    index = found + 1
  }
  const base = haystack.slice(haystack.lastIndexOf("/") + 1)
  return points + (base.includes(needle) ? 50 : 0) + (haystack.includes(needle) ? 20 : 0)
}

async function walk(root: string, limit = 20_000): Promise<string[]> {
  const out: string[] = []
  const queue = [""]
  for (let i = 0; i < queue.length && out.length < limit; i++) {
    const relative = queue[i]!
    const entries = await readdir(path.join(root, relative), { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue
      const child = path.posix.join(relative, entry.name)
      if (entry.isDirectory()) queue.push(child)
      else out.push(child)
    }
  }
  return out
}
