import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseStatsArgs } from "../src/stats"
import { isolatedSubprocessEnv } from "../../core/test/fixture"

const cliEntry = path.resolve(import.meta.dir, "../src/main.ts")
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("mi stats arguments", () => {
  expect(parseStatsArgs([], "/work")).toEqual({
    period: "30d",
    format: "text",
    section: "all",
    diffKept: true,
    help: false,
  })
  expect(parseStatsArgs(["--period", "all", "--format", "md", "--section", "tools", "--project", "--no-diff-kept"], "/work")).toEqual({
    period: "all",
    format: "md",
    section: "tools",
    directory: "/work",
    diffKept: false,
    help: false,
  })
  expect(parseStatsArgs(["--project", "sub"], "/work").directory).toBe("/work/sub")
  expect(() => parseStatsArgs(["--format", "xml"])).toThrow("unknown format")
  expect(() => parseStatsArgs(["--section", "nope"])).toThrow("unknown section")
  expect(() => parseStatsArgs(["stray"])).toThrow("unexpected argument")
})

test("mi stats reads without starting the host and writes nothing", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "mi-stats-cli-"))
  roots.push(home)
  const run = (...args: string[]) =>
    Bun.spawnSync([process.execPath, cliEntry, "stats", ...args], { stdout: "pipe", stderr: "pipe", env: isolatedSubprocessEnv(home) })

  const empty = run("--format", "json")
  expect(empty.exitCode).toBe(0)
  expect(JSON.parse(empty.stdout.toString())).toMatchObject({ turns: 0, sessions: 0 })
  expect(existsSync(path.join(home, "data"))).toBe(false)

  const overviewJson = run("--section", "overview", "--format", "json")
  expect(overviewJson.exitCode).toBe(0)
  expect(JSON.parse(overviewJson.stdout.toString())).toMatchObject({
    turns: 0,
    sessions: 0,
    usage: [],
    projects: [],
  })

  const help = run("--help")
  expect(help.exitCode).toBe(0)
  expect(help.stdout.toString()).toContain("--no-diff-kept")

  const bad = run("--period", "soon")
  expect(bad.exitCode).toBe(2)
  expect(bad.stderr.toString()).toContain("mi stats: unknown period")
})
