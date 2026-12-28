// Git worktrees for isolated subagents: where they go (`worktrees.location` in config.json), inspecting their
// status for `/worktrees`, and cleaning them up once their branch is merged or they sit unused. Mi only ever
// auto-removes worktrees it created (the store tracks them), never the main checkout or a worktree the user made.
import { existsSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"

/** A worktree Mi created. */
export interface WorktreeRecord {
  readonly directory: string
  /** The main checkout of the repository. */
  readonly repo: string
  readonly branch: string
  /** The commit the branch started at: a branch still there has nothing to merge. */
  readonly base: string
  readonly created: number
}

/** `merged`: once the branch is merged into the default branch; a number: after that many days without activity. */
export type CleanupPolicy = "merged" | "never" | number

export interface WorktreeSettings {
  /** Where new worktrees go: `~`, absolute, or relative to the repository root; `{repo}` is its directory name. */
  readonly location?: string
  readonly branchPrefix: string
  readonly cleanup: CleanupPolicy
  /** Never remove a worktree with uncommitted changes or unpushed commits. */
  readonly keepDirty: boolean
}

export interface CleanupCandidate {
  readonly directory: string
  readonly repo: string
  readonly branch: string
  readonly reason: "merged" | "inactive"
  /** The branch is merged too, so it goes with the worktree. */
  readonly deleteBranch: boolean
  /** It has changes `keepDirty: false` lets go. */
  readonly force: boolean
}

export interface CleanupPlan {
  readonly remove: CleanupCandidate[]
  /** Would go, but is kept: it has changes, or a session is working in it. */
  readonly kept: Array<{ readonly directory: string; readonly reason: "dirty" | "unpushed" | "busy" }>
  /** Records of worktrees that are gone already (removed by hand). */
  readonly forgotten: string[]
}

/** Status of a linked worktree shown in `/worktrees` for inspection and cleanup. */
export interface WorktreeStatus {
  readonly directory: string
  readonly repo: string
  readonly branch?: string
  /** True when Mi created and tracks this worktree (eligible for automatic/bulk cleanup). */
  readonly managed: boolean
  readonly dirty: boolean
  readonly unpushed: boolean
  readonly merged: boolean
  readonly busy: boolean
  readonly created?: number
}

const DAY_MS = 24 * 60 * 60 * 1000

export function parseWorktreeSettings(value: unknown): WorktreeSettings {
  const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {}
  const cleanup = input.cleanup
  return {
    ...(typeof input.location === "string" && input.location.trim() ? { location: input.location.trim() } : {}),
    branchPrefix: typeof input.branchPrefix === "string" ? input.branchPrefix.trim() : "mi/",
    cleanup: cleanup === "never" ? "never" : typeof cleanup === "number" && Number.isFinite(cleanup) && cleanup > 0 ? cleanup : "merged",
    keepDirty: input.keepDirty !== false,
  }
}

/** The directory new worktrees of `project` go in (each in a subdirectory named after it). */
export function worktreeParent(
  settings: Pick<WorktreeSettings, "location">,
  input: { project: string; repo: string; dataDir: string; home?: string },
): string {
  if (!settings.location) {
    const hash = Bun.hash(path.resolve(input.project)).toString(16).slice(0, 8)
    return path.join(input.dataDir, "worktrees", `${path.basename(input.project)}-${hash}`)
  }
  const location = settings.location.replaceAll("{repo}", path.basename(input.repo))
  if (location === "~" || location.startsWith("~/")) return path.join(input.home ?? os.homedir(), location.slice(1))
  return path.resolve(input.repo, location)
}

export async function git(directory: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd: directory, stdout: "pipe", stderr: "pipe", stdin: "ignore" })
  const [text, error] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { ok: (await proc.exited) === 0, text, error: error.trim() }
}

function safeArg(value: string, label: string) {
  if (!value || value.startsWith("-") || value.includes("\0")) throw new Error(`Invalid ${label}`)
  return value
}

/** The main checkout of the repository `directory` is in (also from inside a linked worktree). */
export async function repoRoot(directory: string): Promise<string | undefined> {
  const result = await git(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
  if (!result.ok) return undefined
  const common = result.text.trim()
  return path.basename(common) === ".git" ? path.dirname(common) : common
}

/** Creates a worktree of `project` on a new branch and returns what to track. */
export async function createWorktree(input: {
  project: string
  dataDir: string
  settings: WorktreeSettings
  name?: string
  branch?: string
  from?: string
  /** An exact directory, instead of one under the configured location. */
  directory?: string
}): Promise<WorktreeRecord> {
  if (input.name !== undefined) {
    const trimmed = input.name.trim()
    if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.startsWith("-")) throw new Error("Invalid worktree name")
  }
  if (input.from?.trim()) safeArg(input.from.trim(), "base ref")
  if (input.branch?.trim()) safeArg(input.branch.trim(), "branch")

  const repo = await repoRoot(input.project)
  const current = await git(input.project, ["rev-parse", "--abbrev-ref", "HEAD"])
  if (!repo || !current.ok) throw new Error("Worktrees need a Git repository")
  const refName = safeArg(input.from?.trim() || current.text.trim(), "base ref")

  const rawName = input.name?.trim() || input.branch?.trim() || `session-${Date.now().toString(36)}`
  const name = rawName.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "")
  if (!name || /^\.+$/.test(name)) throw new Error("Invalid worktree name")
  const branch = safeArg(input.branch?.trim() || `${input.settings.branchPrefix}${name}`, "branch")

  const directory = safeArg(
    input.directory ?? path.join(worktreeParent(input.settings, { project: input.project, repo, dataDir: input.dataDir }), name),
    "worktree directory",
  )
  const base = await git(input.project, ["rev-parse", "--verify", "--end-of-options", `${refName}^{commit}`])
  if (!base.ok) throw new Error(base.error || `Unknown base ref ${refName}`)
  const result = await git(input.project, ["worktree", "add", "-b", branch, "--", directory, refName])
  if (!result.ok) throw new Error(result.error || "git worktree add failed")
  return { directory, repo, branch, base: base.text.trim(), created: Date.now() }
}

type Listed = { directory: string; head?: string; branch?: string }

/** The repository's linked worktrees (not the main checkout). */
async function listWorktrees(repo: string): Promise<Listed[] | undefined> {
  const result = await git(repo, ["worktree", "list", "--porcelain"])
  if (!result.ok) return undefined
  const entries: Listed[] = []
  for (const block of result.text.split("\n\n")) {
    const lines = block.split("\n")
    const directory = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length)
    if (!directory) continue
    const head = lines.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length)
    const branch = lines.find((line) => line.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length)
    entries.push({ directory, ...(head ? { head } : {}), ...(branch ? { branch } : {}) })
  }
  return entries.slice(1)
}

const real = (directory: string) => {
  try {
    return realpathSync(directory)
  } catch {
    return path.resolve(directory)
  }
}

/** The default branch to check merges against: the remote-tracking one if there is one, and its local namesake. */
async function defaultRefs(repo: string): Promise<string[]> {
  const exists = async (ref: string) => (await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).ok
  const remote = await git(repo, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
  if (remote.ok) {
    const ref = remote.text.trim()
    const local = `refs/heads/${ref.replace(/^refs\/remotes\/origin\//, "")}`
    return (await exists(local)) ? [ref, local] : [ref]
  }
  for (const name of ["main", "master"]) {
    if (await exists(`refs/remotes/origin/${name}`)) return [`refs/remotes/origin/${name}`, ...((await exists(`refs/heads/${name}`)) ? [`refs/heads/${name}`] : [])]
    if (await exists(`refs/heads/${name}`)) return [`refs/heads/${name}`]
  }
  const head = await git(repo, ["symbolic-ref", "--quiet", "HEAD"])
  return head.ok ? [head.text.trim()] : []
}

/** Whether every commit of `head` is in `target`: merged, or rebased or squashed (one commit) onto it. */
async function mergedInto(repo: string, head: string, target: string) {
  if ((await git(repo, ["merge-base", "--is-ancestor", head, target])).ok) return true
  const cherry = await git(repo, ["cherry", target, head])
  return cherry.ok && !cherry.text.split("\n").some((line) => line.startsWith("+"))
}

/**
 * What a cleanup removes now. `lastActivity` is when a session last worked in a directory (0: never); `busy` is
 * whether one is working in it now.
 */
export async function planCleanup(input: {
  records: ReadonlyArray<WorktreeRecord>
  policy: CleanupPolicy
  keepDirty: boolean
  now?: number
  lastActivity?: (directory: string) => number
  busy?: (directory: string) => boolean
}): Promise<CleanupPlan> {
  const plan: CleanupPlan = { remove: [], kept: [], forgotten: [] }
  if (input.policy === "never") return plan
  const now = input.now ?? Date.now()
  const byRepo = Map.groupBy(input.records, (record) => record.repo)
  for (const [repo, records] of byRepo) {
    const listed = existsSync(repo) ? await listWorktrees(repo) : undefined
    if (!listed) continue
    const defaults = await defaultRefs(repo)
    for (const record of records) {
      const entry = listed.find((item) => real(item.directory) === real(record.directory))
      if (!entry || !existsSync(record.directory)) {
        plan.forgotten.push(record.directory)
        continue
      }
      if (real(record.directory) === real(repo)) continue
      const head = entry.head
      const merged =
        head !== undefined && head !== record.base && (await someAsync(defaults, (ref) => mergedInto(repo, head, ref)))
      const inactiveFor = now - Math.max(record.created, input.lastActivity?.(record.directory) ?? 0)
      const reason =
        input.policy === "merged" ? (merged ? "merged" : undefined) : inactiveFor >= input.policy * DAY_MS ? "inactive" : undefined
      if (!reason) continue
      if (input.busy?.(record.directory)) {
        plan.kept.push({ directory: record.directory, reason: "busy" })
        continue
      }
      const dirty = (await git(record.directory, ["status", "--porcelain"])).text.trim() !== ""
      const unpushed =
        head !== undefined && !merged && Number((await git(repo, ["rev-list", "--count", head, "--not", "--remotes", ...defaults])).text.trim() || 0) > 0
      if (input.keepDirty && (dirty || unpushed)) {
        plan.kept.push({ directory: record.directory, reason: dirty ? "dirty" : "unpushed" })
        continue
      }
      plan.remove.push({
        directory: record.directory,
        repo,
        branch: record.branch,
        reason,
        // A branch someone switched away from stays: only the one this worktree has checked out, merged, goes.
        deleteBranch: merged && entry.branch === record.branch,
        force: dirty,
      })
    }
  }
  return plan
}

async function someAsync<T>(items: ReadonlyArray<T>, test: (item: T) => Promise<boolean>) {
  for (const item of items) if (await test(item)) return true
  return false
}

/** Inspects linked worktrees of `repo` with dirty, unpushed, merged, and active status. */
export async function inspectWorktrees(input: {
  repo: string
  records: ReadonlyArray<WorktreeRecord>
  busy?: (directory: string) => boolean
}): Promise<{ worktrees: WorktreeStatus[]; forgotten: string[] }> {
  const { repo } = input
  if (!existsSync(repo)) return { worktrees: [], forgotten: [] }
  const listed = await listWorktrees(repo)
  if (!listed) return { worktrees: [], forgotten: [] }

  const repoReal = real(repo)
  const listedByReal = new Map(listed.map((entry) => [real(entry.directory), entry]))
  const recordByReal = new Map<string, WorktreeRecord>()
  const forgotten: string[] = []
  for (const record of input.records) {
    const key = real(record.directory)
    if (!listedByReal.has(key) || !existsSync(record.directory)) {
      forgotten.push(record.directory)
      continue
    }
    recordByReal.set(key, record)
  }

  const defaults = await defaultRefs(repo)
  const worktrees: WorktreeStatus[] = []
  for (const entry of listed) {
    const key = real(entry.directory)
    if (key === repoReal) continue
    const record = recordByReal.get(key)
    const busy = Boolean(input.busy?.(entry.directory))
    const dirty = existsSync(entry.directory) && (await git(entry.directory, ["status", "--porcelain"])).text.trim() !== ""
    const head = entry.head
    const merged =
      record !== undefined &&
      head !== undefined &&
      head !== record.base &&
      (await someAsync(defaults, (ref) => mergedInto(repo, head, ref)))
    const unpushed =
      head !== undefined &&
      !merged &&
      Number((await git(repo, ["rev-list", "--count", head, "--not", "--remotes", ...defaults])).text.trim() || 0) > 0
    worktrees.push({
      directory: record?.directory ?? entry.directory,
      repo,
      ...(entry.branch ?? record?.branch ? { branch: entry.branch ?? record?.branch } : {}),
      managed: record !== undefined,
      dirty,
      unpushed,
      merged,
      busy,
      ...(record ? { created: record.created } : {}),
    })
  }
  worktrees.sort((a, b) => {
    if (a.managed !== b.managed) return a.managed ? -1 : 1
    if ((a.created ?? 0) !== (b.created ?? 0)) return (b.created ?? 0) - (a.created ?? 0)
    return a.directory.localeCompare(b.directory)
  })
  return { worktrees, forgotten }
}

/** Removes a planned worktree (and its branch, when merged). */
export async function removeWorktree(candidate: CleanupCandidate) {
  const result = await git(candidate.repo, ["worktree", "remove", ...(candidate.force ? ["--force"] : []), "--", candidate.directory])
  if (!result.ok) throw new Error(result.error || "git worktree remove failed")
  await git(candidate.repo, ["worktree", "prune"])
  if (candidate.deleteBranch) await git(candidate.repo, ["branch", "-D", "--", candidate.branch])
}
