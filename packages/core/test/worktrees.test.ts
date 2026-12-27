// Worktree location and cleanup decisions, against real Git repositories in a temp directory.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createWorktree, inspectWorktrees, parseWorktreeSettings, planCleanup, removeWorktree, worktreeParent, type WorktreeRecord } from "../src/worktrees"
import { git, initRepo } from "./fixture"

let root: string
let repo: string

function commit(cwd: string, file: string) {
  writeFileSync(path.join(cwd, file), file)
  git(cwd, "add", ".")
  git(cwd, "commit", "-q", "-m", file)
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mi-worktrees-")))
  repo = path.join(root, "app")
  mkdirSync(repo)
  initRepo(repo, { initial: "initial" }, "initial")
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

const settings = (value: Record<string, unknown> = {}) => parseWorktreeSettings({ location: "../{repo}-trees", ...value })
const make = (name: string, value?: Record<string, unknown>) =>
  createWorktree({ project: repo, dataDir: path.join(root, "data"), settings: settings(value), name })

describe("settings and location", () => {
  test("defaults", () => {
    expect(parseWorktreeSettings(undefined)).toEqual({ branchPrefix: "mi/", cleanup: "merged", keepDirty: true })
    expect(parseWorktreeSettings({ cleanup: 7, keepDirty: false, branchPrefix: "dev/" })).toEqual({ branchPrefix: "dev/", cleanup: 7, keepDirty: false })
    expect(parseWorktreeSettings({ cleanup: -1 }).cleanup).toBe("merged")
    expect(parseWorktreeSettings({ cleanup: "never" }).cleanup).toBe("never")
  })

  test("resolves the default, ~, absolute and repo-relative locations", () => {
    const input = { project: "/src/app", repo: "/src/app", dataDir: "/data", home: "/home/me" }
    expect(worktreeParent({}, input)).toMatch(/^\/data\/worktrees\/app-[0-9a-f]+$/)
    expect(worktreeParent({ location: "~/trees/{repo}" }, input)).toBe("/home/me/trees/app")
    expect(worktreeParent({ location: "/tmp/trees" }, input)).toBe("/tmp/trees")
    expect(worktreeParent({ location: "../{repo}-worktrees" }, input)).toBe("/src/app-worktrees")
    expect(worktreeParent({ location: ".worktrees" }, input)).toBe("/src/app/.worktrees")
  })

  test("creates worktrees at the location with the branch prefix", async () => {
    const record = await make("feature", { branchPrefix: "dev/" })
    expect(record.directory).toBe(path.join(root, "app-trees", "feature"))
    expect(record.branch).toBe("dev/feature")
    expect(record.repo).toBe(repo)
    expect(git(record.directory, "rev-parse", "--abbrev-ref", "HEAD")).toBe("dev/feature")
  })
})

describe("cleanup", () => {
  test("merged mode removes merged worktrees only, keeping dirty and fresh ones, and deletes merged branches", async () => {
    const merged = await make("merged")
    commit(merged.directory, "merged.txt")
    git(repo, "merge", "--no-ff", "-m", "merge", merged.branch)

    const unmerged = await make("unmerged")
    commit(unmerged.directory, "unmerged.txt")

    const dirty = await make("dirty")
    commit(dirty.directory, "dirty.txt")
    git(repo, "merge", "--no-ff", "-m", "merge", dirty.branch)
    writeFileSync(path.join(dirty.directory, "scratch.txt"), "wip")

    // No commits yet: its branch is "in" main, but there is nothing merged.
    const fresh = await make("fresh")

    const records = [merged, unmerged, dirty, fresh]
    const plan = await planCleanup({ records, policy: "merged", keepDirty: true })
    expect(plan.remove.map((item) => item.directory)).toEqual([merged.directory])
    expect(plan.remove[0]!.deleteBranch).toBe(true)
    expect(plan.kept).toEqual([{ directory: dirty.directory, reason: "dirty" }])

    await removeWorktree(plan.remove[0]!)
    expect(existsSync(merged.directory)).toBe(false)
    expect(git(repo, "branch", "--list", merged.branch)).toBe("")

    const forced = await planCleanup({ records: [dirty], policy: "merged", keepDirty: false })
    expect(forced.remove.map((item) => [item.directory, item.force])).toEqual([[dirty.directory, true]])

    const again = await planCleanup({ records, policy: "merged", keepDirty: true })
    expect(again.forgotten).toEqual([merged.directory])
  })

  test("age mode removes inactive worktrees, keeps unpushed commits and their branch", async () => {
    const idle = await make("idle")
    const unpushed = await make("unpushed")
    commit(unpushed.directory, "work.txt")
    const active = await make("active")
    const now = Date.now() + 10 * 24 * 60 * 60 * 1000
    const plan = await planCleanup({
      records: [idle, unpushed, active],
      policy: 7,
      keepDirty: true,
      now,
      lastActivity: (directory) => (directory === active.directory ? now - 1000 : 0),
    })
    expect(plan.remove.map((item) => [item.directory, item.reason, item.deleteBranch])).toEqual([[idle.directory, "inactive", false]])
    expect(plan.kept).toEqual([{ directory: unpushed.directory, reason: "unpushed" }])
  })

  test("never touches worktrees it didn't create, or busy ones, and does nothing with 'never'", async () => {
    const mine = await make("mine")
    commit(mine.directory, "mine.txt")
    git(repo, "merge", "--no-ff", "-m", "merge", mine.branch)
    const theirs = path.join(root, "theirs")
    git(repo, "worktree", "add", "-b", "theirs", theirs)

    expect((await planCleanup({ records: [mine], policy: "never", keepDirty: true })).remove).toEqual([])
    const busy = await planCleanup({ records: [mine], policy: "merged", keepDirty: true, busy: () => true })
    expect(busy.kept).toEqual([{ directory: mine.directory, reason: "busy" }])
    const plan = await planCleanup({ records: [mine], policy: "merged", keepDirty: true })
    expect(plan.remove.map((item) => item.directory)).toEqual([mine.directory])
    const main: WorktreeRecord = { directory: repo, repo, branch: "main", base: "", created: 0 }
    expect((await planCleanup({ records: [main], policy: 1, keepDirty: false })).remove).toEqual([])
  })

  test("uses the remote-tracking default branch", async () => {
    const remote = path.join(root, "remote.git")
    git(root, "clone", "--bare", repo, remote)
    git(repo, "remote", "add", "origin", remote)
    git(repo, "fetch", "origin")
    git(repo, "remote", "set-head", "origin", "main")
    const record = await make("pushed")
    commit(record.directory, "pushed.txt")
    // Merged on the remote, not in the local main.
    git(record.directory, "push", "origin", `${record.branch}:main`)
    git(repo, "fetch", "origin")
    const plan = await planCleanup({ records: [record], policy: "merged", keepDirty: true })
    expect(plan.remove.map((item) => item.directory)).toEqual([record.directory])
  })

  test("inspectWorktrees reports managed, manual, dirty, unpushed, merged, active, and forgotten states without main checkout", async () => {
    const merged = await make("merged")
    commit(merged.directory, "merged.txt")
    git(repo, "merge", "--no-ff", "-m", "merge", merged.branch)

    const dirty = await make("dirty")
    writeFileSync(path.join(dirty.directory, "wip.txt"), "wip")

    const unpushed = await make("unpushed")
    commit(unpushed.directory, "local.txt")

    const active = await make("active")

    const manualDir = path.join(root, "manual-wt")
    git(repo, "worktree", "add", "-b", "manual-branch", manualDir)

    const gone: WorktreeRecord = {
      directory: path.join(root, "app-trees", "gone"),
      repo,
      branch: "mi/gone",
      base: merged.base,
      created: 1,
    }

    const result = await inspectWorktrees({
      repo,
      records: [merged, dirty, unpushed, active, gone],
      busy: (directory) => directory === active.directory,
    })

    expect(result.forgotten).toEqual([gone.directory])
    expect(result.worktrees.some((item) => item.directory === repo)).toBe(false)

    const byDir = new Map(result.worktrees.map((item) => [item.directory, item]))
    expect(byDir.get(merged.directory)).toMatchObject({
      branch: merged.branch,
      managed: true,
      dirty: false,
      unpushed: false,
      merged: true,
      busy: false,
    })
    expect(byDir.get(dirty.directory)).toMatchObject({
      branch: dirty.branch,
      managed: true,
      dirty: true,
      merged: false,
      busy: false,
    })
    expect(byDir.get(unpushed.directory)).toMatchObject({
      branch: unpushed.branch,
      managed: true,
      dirty: false,
      unpushed: true,
      merged: false,
      busy: false,
    })
    expect(byDir.get(active.directory)).toMatchObject({
      branch: active.branch,
      managed: true,
      busy: true,
    })
    expect(byDir.get(manualDir)).toMatchObject({
      branch: "manual-branch",
      managed: false,
      dirty: false,
      merged: false,
      busy: false,
    })
  })
})
