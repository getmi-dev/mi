import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Checkpoints, snapshotsSupported } from "../src/checkpoints.ts"
import { initGit } from "./fixture"

const temps: string[] = []

function temp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mi-checkpoints-")))
  temps.push(dir)
  return dir
}

function setup() {
  return { checkpoints: new Checkpoints({ dataDir: temp() }), dir: temp() }
}

function write(dir: string, file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), content)
}

const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8")
const exists = (dir: string, file: string) => fs.existsSync(path.join(dir, file))

function projectGit(dir: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString()
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("Checkpoints", () => {
  test("captures, lists changes and restores in a non-git directory", async () => {
    const { checkpoints, dir } = setup()
    write(dir, "keep.txt", "keep")
    write(dir, "edit.txt", "before")
    write(dir, "gone/deep/file.txt", "deleted later")
    fs.chmodSync(path.join(dir, "edit.txt"), 0o755)
    const before = await checkpoints.capture(dir)
    expect(before).toMatch(/^[0-9a-f]{40,64}$/)

    write(dir, "edit.txt", "after")
    fs.chmodSync(path.join(dir, "edit.txt"), 0o755)
    fs.rmSync(path.join(dir, "gone"), { recursive: true })
    write(dir, "added/nested/new.txt", "new")
    write(dir, "added.txt", "new")
    const after = await checkpoints.capture(dir)
    const changed = await checkpoints.changedFiles(dir, before!, after!)
    expect(changed.sort()).toEqual(["added.txt", "added/nested/new.txt", "edit.txt", "gone/deep/file.txt"])

    write(dir, "keep.txt", "user edit after the turn")
    await checkpoints.restore(dir, before!, changed)
    expect(read(dir, "edit.txt")).toBe("before")
    expect(fs.statSync(path.join(dir, "edit.txt")).mode & 0o111).not.toBe(0)
    expect(read(dir, "gone/deep/file.txt")).toBe("deleted later")
    expect(exists(dir, "added.txt")).toBe(false)
    expect(exists(dir, "added")).toBe(false)
    expect(read(dir, "keep.txt")).toBe("user edit after the turn")
    expect(exists(dir, ".")).toBe(true)
  })

  test("leaves the project's own repository untouched", async () => {
    const { checkpoints, dir } = setup()
    initGit(dir)
    write(dir, "tracked.txt", "v1")
    write(dir, "staged.txt", "s1")
    projectGit(dir, "add", ".")
    projectGit(dir, "commit", "--quiet", "-m", "init")
    write(dir, "staged.txt", "s2")
    projectGit(dir, "add", "staged.txt")
    write(dir, "untracked.txt", "u")
    // --no-optional-locks: the test's own `git status` must not refresh the index it compares.
    const state = () => ({
      status: projectGit(dir, "--no-optional-locks", "status", "--porcelain=v2", "--branch"),
      head: projectGit(dir, "rev-parse", "HEAD"),
      refs: projectGit(dir, "for-each-ref"),
      stash: projectGit(dir, "stash", "list"),
      index: fs.readFileSync(path.join(dir, ".git", "index")).toString("hex"),
    })
    const original = state()

    const before = await checkpoints.capture(dir)
    write(dir, "tracked.txt", "v2")
    write(dir, "agent.txt", "agent")
    const after = await checkpoints.capture(dir)
    const changed = await checkpoints.changedFiles(dir, before!, after!)
    expect(changed.sort()).toEqual(["agent.txt", "tracked.txt"])
    expect(await checkpoints.fileAt(dir, after!, ".git/HEAD")).toBeUndefined()
    await checkpoints.restore(dir, before!, changed)

    expect(state()).toEqual(original)
  })

  test("ignores gitignored files", async () => {
    const { checkpoints, dir } = setup()
    write(dir, ".gitignore", "ignored/\n*.log\n")
    write(dir, "ignored/cache.bin", "a")
    write(dir, "app.log", "a")
    write(dir, "src.ts", "a")
    const before = await checkpoints.capture(dir)
    expect(await checkpoints.fileAt(dir, before!, "app.log")).toBeUndefined()
    expect(await checkpoints.fileAt(dir, before!, "src.ts")).toBe("a")

    write(dir, "ignored/cache.bin", "b")
    write(dir, "app.log", "b")
    write(dir, "src.ts", "b")
    const after = await checkpoints.capture(dir)
    const changed = await checkpoints.changedFiles(dir, before!, after!)
    expect(changed).toEqual(["src.ts"])
    await checkpoints.restore(dir, before!, changed)
    expect(read(dir, "src.ts")).toBe("a")
    expect(read(dir, "app.log")).toBe("b")
    expect(read(dir, "ignored/cache.bin")).toBe("b")
  })

  test("diffs against the working tree and between trees", async () => {
    const { checkpoints, dir } = setup()
    write(dir, "a.txt", "one\n")
    write(dir, "b.txt", "two\n")
    const before = await checkpoints.capture(dir)
    write(dir, "a.txt", "uno\n")
    write(dir, "b.txt", "dos\n")

    const working = await checkpoints.diff(dir, before!, "working")
    expect(working).toContain("-one")
    expect(working).toContain("+uno")
    expect(working).toContain("+dos")

    const after = await checkpoints.capture(dir)
    const limited = await checkpoints.diff(dir, before!, after!, ["b.txt"])
    expect(limited).toContain("+dos")
    expect(limited).not.toContain("a.txt")
    expect(await checkpoints.diff(dir, before!, after!, [])).toBe("")
  })

  test("handles file names with spaces, unicode and glob characters", async () => {
    const { checkpoints, dir } = setup()
    const names = ["with space.txt", "dïr ü/naïve file.md", "star*.txt"]
    for (const name of names) write(dir, name, "before")
    write(dir, "starX.txt", "unrelated")
    const before = await checkpoints.capture(dir)
    for (const name of names) write(dir, name, "after")
    write(dir, "starX.txt", "unrelated edit")
    const after = await checkpoints.capture(dir)
    const changed = await checkpoints.changedFiles(dir, before!, after!)
    expect(changed.sort()).toEqual([...names, "starX.txt"].sort())

    await checkpoints.restore(dir, before!, names)
    for (const name of names) expect(read(dir, name)).toBe("before")
    expect(read(dir, "starX.txt")).toBe("unrelated edit")
    expect(await checkpoints.diff(dir, before!, after!, ["with space.txt"])).toContain("with space.txt")
  })

  test("serializes concurrent captures", async () => {
    const { checkpoints, dir } = setup()
    for (let i = 0; i < 20; i++) write(dir, `f${i}.txt`, String(i))
    const trees = await Promise.all(Array.from({ length: 8 }, () => checkpoints.capture(dir)))
    expect(trees.every((tree) => tree !== undefined && tree === trees[0])).toBe(true)
  })

  test("refuses the home directory, the root and missing directories", async () => {
    const { checkpoints, dir } = setup()
    expect(snapshotsSupported(os.homedir())).toBe(false)
    expect(snapshotsSupported("/")).toBe(false)
    expect(snapshotsSupported(path.join(dir, "missing"))).toBe(false)
    expect(snapshotsSupported(dir)).toBe(true)
    expect(await checkpoints.capture(os.homedir())).toBeUndefined()
  })

  test("rejects paths outside the work tree", async () => {
    const { checkpoints, dir } = setup()
    write(dir, "a.txt", "a")
    const tree = await checkpoints.capture(dir)
    await expect(checkpoints.restore(dir, tree!, ["../escape.txt"])).rejects.toThrow("outside the work tree")
  })

  test("returns false/empty for missing snapshot trees or directories without a shadow repo", async () => {
    const { checkpoints, dir } = setup()
    const otherDir = temp()
    write(dir, "a.txt", "before\n")
    const tree = await checkpoints.capture(dir)
    expect(tree).toBeDefined()

    expect(await checkpoints.hasTree(dir, tree!)).toBe(true)
    expect(await checkpoints.hasTree(dir, "0".repeat(40))).toBe(false)
    expect(await checkpoints.hasTree(otherDir, tree!)).toBe(false)

    expect(await checkpoints.diff(otherDir, tree!, "working", ["a.txt"])).toBe("")
    expect(await checkpoints.diff(dir, "0".repeat(40), "working", ["a.txt"])).toBe("")
  })
})
