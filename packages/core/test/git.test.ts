// Subprocess helper (`git.ts`) tests.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { run } from "../src/git"
import { initRepo } from "./fixture"

let repo: string

beforeEach(() => {
  repo = mkdtempSync(path.join(os.tmpdir(), "mi-git-"))
  initRepo(repo, { "a.ts": "one\n" }, "feat: start")
})

afterEach(() => rmSync(repo, { recursive: true, force: true }))

describe("git run helper", () => {
  test("runs git non-interactively and surfaces failures clearly", async () => {
    expect((await run(repo, "git", ["log", "-1", "--format=%s"])).trim()).toBe("feat: start")
    await expect(run(repo, "git", ["rev-parse", "--verify", "nope"])).rejects.toThrow("git rev-parse failed")
  })
})
