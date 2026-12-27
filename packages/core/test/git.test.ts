// Subprocess helper (`git.ts`) and utility turn writer (`writer.ts`) tests.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { run } from "../src/git"
import { buildPrompt, DEFAULT_PROMPTS, parseReply, parseWriter, parseWriterConfig } from "../src/writer"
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

describe("writer", () => {
  test("parses a bare, fenced or wrapped JSON reply and checks its fields", () => {
    expect(parseReply("title", '{"title":"Fix auth bug"}')).toEqual({ title: "Fix auth bug" })
    expect(parseReply("title", 'Here:\n```json\n{"title":"Refactor parser"}\n```')).toEqual({ title: "Refactor parser" })
    expect(parseReply("title", 'Sure. {"title":"Add skills sync"} done')).toEqual({ title: "Add skills sync" })
    expect(() => parseReply("title", '{"title":"   "}')).toThrow("no title")
    expect(() => parseReply("title", "no json here")).toThrow("didn't reply with JSON")
  })

  test("prompts: built-in instructions, user request, and fenced context", () => {
    const prompt = buildPrompt("title", [["prompt", "add tests"], ["Empty", " "]], "short")
    expect(prompt).toBe(`${DEFAULT_PROMPTS.title}\n\nThe user asked: short\n\n<context name="prompt">\nadd tests\n</context>`)
  })

  test("writer setting parsing", () => {
    const harnesses = [
      { id: "claude", name: "Claude Code" },
      { id: "codex", name: "Codex" },
    ]
    expect(parseWriter("claude-code/haiku", harnesses)).toEqual({ harness: "claude", model: "haiku" })
    expect(parseWriter("codex", harnesses)).toEqual({ harness: "codex" })
    expect(() => parseWriter("nope/x", harnesses)).toThrow("claude, codex")
    expect(parseWriterConfig(" claude/haiku ")).toBe("claude/haiku")
    expect(parseWriterConfig("   ")).toBeUndefined()
    expect(parseWriterConfig(false)).toBeUndefined()
  })
})
