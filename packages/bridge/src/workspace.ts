// The project on disk: file lookups, Git state and diffs, worktrees, and moving a session between them. Worktrees
// are plain Git worktrees, where `worktrees.location` says (Mi's data directory by default); any harness works in
// them. The host creates them and cleans up the ones it created (`mi.worktree` `cleanup`, from `/worktrees`).
import { statSync } from "node:fs"
import { stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parsePatch } from "@mi-code/core"
import { belongsToProject, projectId, sessionRoute, type Context, type Handler } from "./context"
import { badRequest, body, decodeSegment, HttpError, json, noContent, nonNegativeInt, notFound } from "./http"
import { withSessionViewFallback } from "./routes/sessions"

export const workspace: Handler = async (context, route) => {
  const { pathname, method, url } = route
  const directory = () => existingDirectory(context, url.searchParams.get("location[directory]") ?? url.searchParams.get("directory"))

  switch (`${method} ${pathname}`) {
    case "GET /api/location": {
      const dir = directory()
      return json({ directory: dir, project: project(context, dir) })
    }
    case "GET /api/fs/find": {
      const dir = directory()
      const type = url.searchParams.get("type")
      if (type !== null && type !== "" && type !== "file" && type !== "directory") {
        throw badRequest(`Invalid file type "${type}"`)
      }
      const limit = nonNegativeInt(url.searchParams.get("limit"), 50, "limit")
      return json({
        location: { directory: dir },
        data: await context.filesFor(dir).find(url.searchParams.get("query") ?? "", (type || undefined) as "file" | "directory" | undefined, limit),
      })
    }
    case "GET /api/fs/list": {
      const dir = directory()
      return json({
        location: { directory: dir },
        data: await context.filesFor(dir).list(url.searchParams.get("path") ?? ""),
      })
    }
    case "GET /api/vcs": {
      const dir = directory()
      return json({ location: { directory: dir }, data: await branch(dir) })
    }
    case "GET /api/vcs/base": {
      const dir = directory()
      const info = await branch(dir)
      const name = info?.branch.default
      return json({ location: { directory: dir }, data: name ? { name, ref: name, source: "default" } : null })
    }
    case "GET /api/vcs/status": {
      const dir = directory()
      return json({ location: { directory: dir }, data: await vcsStatus(dir) })
    }
    case "GET /api/vcs/branch": {
      const dir = directory()
      const search = url.searchParams.get("search")?.toLowerCase() ?? ""
      const limit = nonNegativeInt(url.searchParams.get("limit"), 100, "limit")
      const result = await git(dir, ["branch", "--all", "--format=%(refname:short)"])
      const names = [...new Set(result.text.split("\n").filter(Boolean))].filter((name) => name.toLowerCase().includes(search))
      return json({ location: { directory: dir }, data: names.slice(0, limit) })
    }
    case "GET /api/vcs/diff": {
      const dir = directory()
      return json({ location: { directory: dir }, data: await vcsDiff(dir, url.searchParams) })
    }
    case "GET /api/worktree": {
      const list = await worktrees(context.directory)
      context.worktrees.clear()
      for (const item of list) if (item.strategy) context.worktrees.add(item.directory)
      return json(list)
    }
    case "POST /api/rpc/mi.worktree/cleanup": {
      const { input } = await body<{ input?: { apply?: unknown; manual?: unknown } }>(route.request)
      const result = await context.host.call("worktree.cleanup", {
        project: context.directory,
        apply: input?.apply === true,
        manual: input?.manual === true,
      })
      if (result.removed.length) emitWorktreeUpdated(context)
      return json({ output: result })
    }
    case "POST /api/worktree": {
      const input = await body<{ projectID?: string; from?: string; branch?: string; name?: string; directory?: string }>(route.request)
      const created = await createWorktree(context, input)
      emitWorktreeUpdated(context, input.projectID)
      return json(created)
    }
    case "DELETE /api/worktree": {
      const input = await body<{ projectID?: string; directory?: unknown; force?: unknown }>(route.request)
      if (typeof input.directory !== "string" || !input.directory.trim()) throw badRequest("directory is required")
      const target = within(context, input.directory.trim())
      assertSafeGitArg(target, "worktree directory")
      const force = input.force === true
      const result = await git(context.directory, ["worktree", "remove", ...(force ? ["--force"] : []), "--", target])
      if (!result.ok) {
        const message = result.error || "git worktree remove failed"
        if (!force && /contains modified or untracked files|use --force/i.test(result.error)) {
          throw new HttpError(400, "WorktreeError", message, {
            name: "WorktreeError",
            data: { message, forceRequired: true },
          })
        }
        throw new HttpError(400, "WorktreeError", message, { name: "WorktreeError", data: { message } })
      }
      emitWorktreeUpdated(context, input.projectID)
      return noContent()
    }
    case "POST /api/worktree/refresh": {
      const input = await body<{ projectID?: string }>(route.request)
      emitWorktreeUpdated(context, input.projectID)
      return noContent()
    }
  }

  if (pathname.startsWith("/api/fs/read/") && method === "GET") {
    const raw = pathname.slice("/api/fs/read/".length)
    if (!raw || raw.startsWith("/")) throw badRequest("Invalid file path")
    const segments = raw.split("/").map((segment) => {
      const decoded = decodeSegment(segment)
      if (decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
        throw badRequest("Invalid file path")
      }
      return decoded
    })
    const relative = segments.join("/")
    if (path.isAbsolute(relative)) throw badRequest("Invalid file path")
    const dir = directory()
    const file = Bun.file(context.filesFor(dir).resolve(relative))
    if (!(await file.exists())) throw notFound("FileNotFoundError", "File not found")
    return new Response(file)
  }

  const session = sessionRoute(route)
  if (session && session.method === "POST" && session.rest === "move") {
    const input = await body<{ directory?: unknown }>(route.request)
    if (typeof input.directory !== "string" || !input.directory.trim()) throw badRequest("directory is required")
    const raw = input.directory.trim()
    const expanded = raw === "~" ? os.homedir() : raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw
    const base = path.isAbsolute(expanded)
      ? context.directory
      : (
          await withSessionViewFallback(
            context.host,
            "session.info",
            session.sessionID,
            () => context.host.call("session.info", { id: session.sessionID }),
            (view) => view.info,
          )
        ).location.directory || context.directory
    const target = existingDirectory(context, path.resolve(base, expanded))
    await context.host.call("session.move", {
      session: session.sessionID,
      directory: target,
    })
    return noContent()
  }
  return undefined
}

function emitWorktreeUpdated(context: Context, requestedProjectID?: string) {
  const id = typeof requestedProjectID === "string" && requestedProjectID.trim() ? requestedProjectID : projectId(context.directory)
  context.events.emit({ type: "worktree.updated", data: { projectID: id }, location: { directory: context.directory } })
}

/** The project a directory belongs to: the window's (it, or one of its worktrees), or the directory's own. */
function project(context: Context, directory: string) {
  const root = belongsToProject(context, directory) ? context.directory : directory
  return { id: projectId(root), directory: root, canonical: root }
}

/** A directory the TUI names, such as a worktree; the project root by default. */
function within(context: Context, requested: string | null) {
  if (!requested) return context.directory
  if (!path.isAbsolute(requested)) throw badRequest(`${requested} is not an absolute path`)
  return path.resolve(requested)
}

function existingDirectory(context: Context, requested: string | null) {
  const dir = within(context, requested)
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(dir)
  } catch {
    throw notFound("LocationNotFoundError", `${dir} does not exist`)
  }
  if (!info.isDirectory()) throw badRequest(`${dir} is not a directory`)
  return dir
}

function assertSafeGitArg(value: string, label: string) {
  if (!value || value.startsWith("-") || value.includes("\0")) {
    throw badRequest(`Invalid ${label}`)
  }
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

async function branch(directory: string) {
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

async function vcsStatus(directory: string) {
  const [porcelain, numstat] = await Promise.all([
    git(directory, ["status", "--porcelain=v1", "-z"]),
    git(directory, ["diff", "--numstat", "-z", "HEAD", "--"]),
  ])
  if (!porcelain.ok) return []
  const stats = parseNumstat(numstat.ok ? numstat.text : "")
  const tokens = porcelain.text.split("\0")
  const files: Array<{ file: string; additions: number; deletions: number; status: "added" | "deleted" | "modified" }> = []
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

const MAX_UNTRACKED = 200
const MAX_UNTRACKED_BYTES = 1024 * 1024
const UNTRACKED_CONCURRENCY = 8

async function isBinaryFile(fullPath: string): Promise<boolean> {
  const sample = await Bun.file(fullPath).slice(0, 8192).arrayBuffer().catch(() => undefined)
  if (!sample) return true
  return new Uint8Array(sample).includes(0)
}

/** `mode=working`: uncommitted changes; `branch`: everything since the base branch; `committed`: its commits. */
async function vcsDiff(directory: string, query: URLSearchParams) {
  const mode = query.get("mode") ?? "working"
  if (mode !== "working" && mode !== "branch" && mode !== "committed") {
    throw badRequest(`Invalid diff mode "${mode}"`)
  }
  const rawContext = query.get("context")
  const context = rawContext !== null && rawContext !== "" ? [`-U${nonNegativeInt(rawContext, 0, "context")}`] : []
  const flags = ["diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", ...context]
  const base = async () => {
    const explicit = query.get("base")
    if (explicit !== null) assertSafeGitArg(explicit, "base ref")
    const named = explicit ?? (await branch(directory))?.branch.default
    if (!named) throw badRequest("This directory is not a Git repository")
    assertSafeGitArg(named, "base ref")
    const merge = await git(directory, ["merge-base", named, "HEAD"])
    if (!merge.ok) throw badRequest(`No common history with ${named}`)
    return merge.text.trim()
  }
  const result =
    mode === "committed"
      ? await git(directory, [...flags, `${await base()}..HEAD`, "--"])
      : await git(directory, [...flags, mode === "branch" ? await base() : "HEAD", "--"])
  if (!result.ok) throw badRequest(result.error || "git diff failed")
  const files = parsePatch(result.text)
  const untrackedParam = query.get("untracked")
  const includeUntracked =
    untrackedParam === "true" || untrackedParam === "1" || untrackedParam === "files" || untrackedParam === "folders"
  if (mode === "committed" || !includeUntracked) return files
  // Untracked files show as added (bounded concurrency; skip oversized/binary files).
  const untracked = await git(directory, ["ls-files", "-z", "--others", "--exclude-standard"])
  const candidates = untracked.text.split("\0").filter(Boolean).slice(0, MAX_UNTRACKED)
  if (candidates.length === 0) return files
  const buckets: ReturnType<typeof parsePatch>[] = Array.from({ length: candidates.length }, () => [])
  let next = 0
  const workers = Array.from({ length: Math.min(UNTRACKED_CONCURRENCY, candidates.length) }, async () => {
    while (next < candidates.length) {
      const index = next++
      const file = candidates[index]!
      const fullPath = path.join(directory, file)
      const info = await stat(fullPath).catch(() => undefined)
      if (!info || !info.isFile() || info.size > MAX_UNTRACKED_BYTES) continue
      if (await isBinaryFile(fullPath)) continue
      const added = await git(directory, [...flags, "--no-index", "--", "/dev/null", file])
      buckets[index] = parsePatch(added.text).map((item) => ({ ...item, file, status: "added" as const }))
    }
  })
  await Promise.all(workers)
  for (const bucket of buckets) files.push(...bucket)
  return files
}

/** The project and its Git worktrees. Linked worktrees carry `strategy: "git"` so the TUI enables delete. */
async function worktrees(directory: string): Promise<Array<{ directory: string; strategy?: "git" }>> {
  const result = await git(directory, ["worktree", "list", "--porcelain"])
  if (!result.ok) return [{ directory }]
  const entries = result.text
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
  if (entries.length === 0) return [{ directory }]
  const main = entries[0]
  return entries.map((entry, index) => (index === 0 || entry === main ? { directory: entry } : { directory: entry, strategy: "git" as const }))
}

async function createWorktree(
  context: Context,
  input: { from?: unknown; branch?: unknown; name?: unknown; directory?: unknown },
) {
  if (input.from !== undefined && typeof input.from !== "string") throw badRequest("Invalid base ref")
  if (input.branch !== undefined && typeof input.branch !== "string") throw badRequest("Invalid branch name")
  if (input.name !== undefined && typeof input.name !== "string") throw badRequest("Invalid worktree name")
  if (input.directory !== undefined && typeof input.directory !== "string") throw badRequest("Invalid worktree directory")
  const directory = input.directory?.trim() ? within(context, input.directory.trim()) : undefined
  if (directory !== undefined) assertSafeGitArg(directory, "worktree directory")
  const created = await context.host.call("worktree.create", {
    project: context.directory,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.branch?.trim() ? { branch: input.branch.trim() } : {}),
    ...(input.from?.trim() ? { from: input.from.trim() } : {}),
    ...(directory ? { directory } : {}),
  })
  context.worktrees.add(created.directory)
  return { directory: created.directory }
}
