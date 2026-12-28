// Git VCS lookups and worktree removal for the TUI window's workspace.
import { createHash } from "node:crypto"
import { stat } from "node:fs/promises"
import path from "node:path"
import { MiClientError, type VcsFileStatus, type VcsInfo } from "./types"

/** Stable project identifier matching `packages/core/src/core.ts` (`projectId`). */
export function projectId(directory: string): string {
  return `proj_${createHash("sha256").update(directory).digest("hex").slice(0, 16)}`
}

async function git(directory: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd: directory, stdout: "pipe", stderr: "pipe" })
  const [text, error] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { ok: (await proc.exited) === 0, text, error: error.trim() }
}

const DEFAULT_BRANCH_CANDIDATES: ReadonlyArray<readonly [ref: string, name: string]> = [
  ["refs/remotes/origin/main", "origin/main"],
  ["refs/remotes/origin/master", "origin/master"],
  ["refs/heads/main", "main"],
  ["refs/heads/master", "master"],
]

export async function gitBranch(directory: string): Promise<VcsInfo | null> {
  const [current, remoteHead] = await Promise.all([
    git(directory, ["rev-parse", "--abbrev-ref", "HEAD"]),
    git(directory, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]),
  ])
  if (!current.ok) return null
  const name = current.text.trim()
  let defaultBranch = remoteHead.ok ? remoteHead.text.trim().replace(/^origin\//, "") : undefined
  if (!defaultBranch) {
    const checks = await Promise.all(
      DEFAULT_BRANCH_CANDIDATES.map(([ref]) => git(directory, ["rev-parse", "--verify", "--quiet", ref])),
    )
    defaultBranch = DEFAULT_BRANCH_CANDIDATES.find((_, index) => checks[index]?.ok)?.[1] ?? name
  }
  return { branch: { current: name, default: defaultBranch } }
}

const MAX_UNTRACKED = 200
const MAX_UNTRACKED_BYTES = 1024 * 1024
const UNTRACKED_CONCURRENCY = 8

async function countTextLines(fullPath: string): Promise<number> {
  const info = await stat(fullPath).catch(() => undefined)
  if (!info || !info.isFile() || info.size === 0 || info.size > MAX_UNTRACKED_BYTES) return 0
  const bytes = await Bun.file(fullPath).bytes().catch(() => undefined)
  if (!bytes || bytes.length === 0) return 0
  const sampleLen = Math.min(bytes.length, 8192)
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return 0
  }
  let lines = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10) lines++
  }
  if (bytes[bytes.length - 1] !== 10) lines++
  return lines
}

function parseNumstat(text: string) {
  const stats = new Map<string, { additions: number; deletions: number }>()
  if (!text) return stats
  const parts = text.split("\0")
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!part) continue
    const firstTab = part.indexOf("\t")
    const secondTab = firstTab === -1 ? -1 : part.indexOf("\t", firstTab + 1)
    if (firstTab === -1 || secondTab === -1) continue
    const add = Number(part.slice(0, firstTab))
    const del = Number(part.slice(firstTab + 1, secondTab))
    let file = part.slice(secondTab + 1)
    if (file === "") {
      file = parts[i + 2] ?? ""
      i += 2
    }
    if (file) {
      stats.set(file, {
        additions: Number.isFinite(add) && add >= 0 ? add : 0,
        deletions: Number.isFinite(del) && del >= 0 ? del : 0,
      })
    }
  }
  return stats
}

export async function gitVcsStatus(directory: string): Promise<VcsFileStatus[]> {
  const [porcelain, numstat] = await Promise.all([
    git(directory, ["status", "--porcelain=v1", "-z"]),
    git(directory, ["diff", "--numstat", "-z", "HEAD", "--"]),
  ])
  if (!porcelain.ok) return []
  const stats = parseNumstat(numstat.ok ? numstat.text : "")
  const tokens = porcelain.text.split("\0")
  const files: VcsFileStatus[] = []
  const untrackedIndices: number[] = []
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    if (!entry || entry.length < 4) continue
    const x = entry[0]!
    const y = entry[1]!
    const file = entry.slice(3)
    if (x === "R" || x === "C" || y === "R" || y === "C") i++
    const status: "added" | "deleted" | "modified" =
      x === "?" || x === "A" || y === "A" ? "added" : x === "D" || y === "D" ? "deleted" : "modified"
    const counts = stats.get(file)
    const index = files.push({ file, additions: counts?.additions ?? 0, deletions: counts?.deletions ?? 0, status }) - 1
    if (!counts && status === "added" && untrackedIndices.length < MAX_UNTRACKED) {
      untrackedIndices.push(index)
    }
  }
  if (untrackedIndices.length > 0) {
    let next = 0
    const workers = Array.from({ length: Math.min(UNTRACKED_CONCURRENCY, untrackedIndices.length) }, async () => {
      while (next < untrackedIndices.length) {
        const idx = untrackedIndices[next++]!
        const entry = files[idx]!
        entry.additions = await countTextLines(path.join(directory, entry.file))
      }
    })
    await Promise.all(workers)
  }
  return files
}

export async function linkedWorktrees(directory: string): Promise<string[]> {
  try {
    const proc = Bun.spawn(["git", "worktree", "list", "--porcelain"], {
      cwd: directory,
      stdout: "pipe",
      stderr: "ignore",
    })
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    if (exitCode !== 0) return []
    return stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
      .slice(1)
  } catch {
    return []
  }
}

export async function removeGitWorktree(repoDir: string, targetDir: string, force: boolean): Promise<void> {
  if (!targetDir || targetDir.startsWith("-") || targetDir.includes("\0")) {
    throw new MiClientError("BadRequestError", "Invalid worktree directory")
  }
  const result = await git(repoDir, ["worktree", "remove", ...(force ? ["--force"] : []), "--", targetDir])
  if (!result.ok) {
    const message = result.error || "git worktree remove failed"
    if (!force && /contains modified or untracked files|use --force/i.test(result.error)) {
      throw new MiClientError("WorktreeError", message, { message, forceRequired: true })
    }
    throw new MiClientError("WorktreeError", message, { message })
  }
  await git(repoDir, ["worktree", "prune"])
}
