import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export type CheckpointsOptions = {
  dataDir: string
  log?: (msg: string, extra?: unknown) => void
}

/**
 * Whether `dir` can be snapshotted. `/` and the home directory itself are refused because
 * staging them would scan the whole disk or every project the user has.
 */
export function snapshotsSupported(dir: string): boolean {
  const resolved = path.resolve(dir)
  if (resolved === path.parse(resolved).root || resolved === path.resolve(os.homedir())) return false
  try {
    return fs.statSync(resolved).isDirectory()
  } catch {
    return false
  }
}

/**
 * Per-turn file snapshots kept in a shadow git repository per work tree, so undo and diffs work
 * in any directory without touching the project's own repository, index, refs or stash.
 * Snapshots are tree hashes from `capture`; every operation on one work tree is serialized
 * because they share the shadow index.
 */
export class Checkpoints {
  private readonly dataDir: string
  private readonly log: (msg: string, extra?: unknown) => void
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly ready = new Set<string>()

  constructor(options: CheckpointsOptions) {
    this.dataDir = path.resolve(options.dataDir)
    this.log = options.log ?? (() => {})
  }

  /** Stages the whole work tree (honoring .gitignore) and returns its tree hash; undefined when unsupported or failed. */
  async capture(worktree: string): Promise<string | undefined> {
    const repo = this.repo(worktree)
    if (!repo) return undefined
    return this.serial(repo.worktree, async () => {
      try {
        await this.init(repo)
        await git(repo, ["add", "--all", "."])
        return (await git(repo, ["write-tree"])).trim()
      } catch (error) {
        this.log("checkpoint capture failed", { worktree: repo.worktree, error: String(error) })
        return undefined
      }
    })
  }

  /** Work-tree-relative, `/`-separated paths that differ between two captured trees. */
  async changedFiles(worktree: string, fromTree: string, toTree: string): Promise<string[]> {
    const repo = this.repo(worktree)
    if (!repo) return []
    return this.serial(repo.worktree, async () => {
      const out = await git(repo, ["diff-tree", "-r", "--name-only", "--no-renames", "-z", fromTree, toTree])
      return out.split("\0").filter(Boolean)
    })
  }

  /**
   * Puts `files` back to their state in `tree`: present files are checked out (keeping their
   * mode), absent ones are deleted along with parent directories left empty. Nothing else is touched.
   */
  async restore(worktree: string, tree: string, files: string[]): Promise<void> {
    const repo = this.repo(worktree)
    if (!repo || files.length === 0) return
    for (const file of files) inside(repo.worktree, file)
    await this.serial(repo.worktree, async () => {
      const types = (await git(repo, ["cat-file", "--batch-check=%(objecttype)", "-Z"], files.map((f) => `${tree}:${f}\0`).join("")))
        .split("\0")
        .slice(0, files.length)
      const present = files.filter((_, i) => !types[i]?.endsWith("missing"))
      const absent = files.filter((_, i) => types[i]?.endsWith("missing"))
      if (present.length > 0) {
        await git(repo, ["checkout", tree, "--pathspec-from-file=-", "--pathspec-file-nul"], present.join("\0"))
      }
      for (const file of absent) {
        const target = inside(repo.worktree, file)
        fs.rmSync(target, { force: true })
        for (let dir = path.dirname(target); dir !== repo.worktree && dir.startsWith(repo.worktree + path.sep); dir = path.dirname(dir)) {
          try {
            fs.rmdirSync(dir)
          } catch {
            break
          }
        }
      }
    })
  }

  /** Whether `tree` exists in `worktree`'s shadow snapshot repository. */
  async hasTree(worktree: string, tree: string): Promise<boolean> {
    const repo = this.repo(worktree)
    if (!repo || !fs.existsSync(path.join(repo.gitDir, "HEAD"))) return false
    return this.serial(repo.worktree, async () => {
      const result = await run(repo, ["cat-file", "-e", `${tree}^{tree}`])
      return result.code === 0
    })
  }

  /** Unified patch between two trees, or from a tree to the current work tree with `"working"`. */
  async diff(worktree: string, fromTree: string, toTree: string | "working", files?: string[]): Promise<string> {
    if (files?.length === 0) return ""
    const repo = this.repo(worktree)
    if (!repo || !fs.existsSync(path.join(repo.gitDir, "HEAD"))) return ""
    if (!(await this.hasTree(worktree, fromTree))) {
      this.log("checkpoint diff skipped: missing base snapshot tree", { worktree: repo.worktree, fromTree })
      return ""
    }
    const to = toTree === "working" ? await this.capture(worktree) : toTree
    if (!to) return ""
    if (toTree !== "working" && !(await this.hasTree(worktree, to))) {
      this.log("checkpoint diff skipped: missing target snapshot tree", { worktree: repo.worktree, toTree: to })
      return ""
    }
    return this.serial(repo.worktree, () =>
      git(repo, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", fromTree, to, "--", ...(files ?? [])]),
    )
  }

  /** Content of `file` in `tree`, or undefined when the tree doesn't have it. */
  async fileAt(worktree: string, tree: string, file: string): Promise<string | undefined> {
    const repo = this.repo(worktree)
    if (!repo) return undefined
    return this.serial(repo.worktree, async () => {
      const result = await run(repo, ["cat-file", "blob", `${tree}:${file}`])
      return result.code === 0 ? result.stdout : undefined
    })
  }

  private repo(worktree: string): Repo | undefined {
    if (!snapshotsSupported(worktree)) return undefined
    const resolved = fs.realpathSync(path.resolve(worktree))
    const id = createHash("sha256").update(resolved).digest("hex").slice(0, 16)
    return { worktree: resolved, gitDir: path.join(this.dataDir, "snapshots", id) }
  }

  private async init(repo: Repo): Promise<void> {
    if (this.ready.has(repo.gitDir)) return
    const exclude = path.join(repo.gitDir, "info", "exclude")
    // The exclude file is written last, so its presence means a fully configured shadow repo.
    if (!fs.existsSync(exclude)) {
      fs.mkdirSync(repo.gitDir, { recursive: true })
      // `init` refuses --work-tree together with --bare, so it runs without the shadow flags.
      await git(repo, ["init", "--quiet", "--bare", "--template=", repo.gitDir], undefined, false)
      for (const [key, value] of [
        ["core.bare", "false"],
        ["core.autocrlf", "false"],
        ["core.quotepath", "false"],
        ["core.longpaths", "true"],
      ] as const) {
        await git(repo, ["config", key, value])
      }
      fs.mkdirSync(path.dirname(exclude), { recursive: true })
      fs.writeFileSync(exclude, ".git\n")
    }
    this.ready.add(repo.gitDir)
  }

  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn)
    this.queues.set(key, next)
    void next.finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key)
    }).catch(() => {})
    return next
  }
}

type Repo = { worktree: string; gitDir: string }

function inside(root: string, file: string): string {
  const target = path.resolve(root, file)
  if (!target.startsWith(root + path.sep)) throw new Error(`Path is outside the work tree: ${file}`)
  return target
}

async function git(repo: Repo, args: string[], stdin?: string, shadow = true): Promise<string> {
  const result = await run(repo, args, stdin, shadow)
  if (result.code !== 0) throw new Error(`git ${args[0]} failed (${result.code}): ${result.stderr.trim()}`)
  return result.stdout
}

async function run(repo: Repo, args: string[], stdin?: string, shadow = true) {
  // Drop inherited GIT_* variables (GIT_DIR, GIT_INDEX_FILE, …) so only the shadow repo is used.
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("GIT_")) env[key] = value
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_TERMINAL_PROMPT: "0",
    GIT_INDEX_FILE: path.join(repo.gitDir, "index"),
  })
  const proc = Bun.spawn(
    [
      "git",
      "-c", `core.hooksPath=${os.devNull}`,
      "-c", "core.fsmonitor=false",
      "-c", "advice.addEmbeddedRepo=false",
      ...(shadow ? ["--literal-pathspecs", "--git-dir", repo.gitDir, "--work-tree", repo.worktree] : []),
      ...args,
    ],
    { cwd: repo.worktree, env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" },
  )
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { stdout, stderr, code }
}
