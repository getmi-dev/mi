import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Store, type SessionRecord } from "../../core/src/store"
import { IMPROVE_HELP, parseImproveArgs, runImprove } from "../src/improve"

type SessionMessageInfo = Parameters<Store["saveMessages"]>[1][number]

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const ZERO_TOKENS = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

function makeDir(prefix: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}

test("parseImproveArgs parses all options and rejects invalid values", () => {
  expect(parseImproveArgs([], "/work")).toEqual({
    period: "30d",
    format: "text",
    scope: "project",
    includePr: false,
    ai: false,
    agent: false,
    help: false,
  })
  expect(
    parseImproveArgs(
      ["--period", "all", "--project", "sub", "--pr", "--scope", "developer", "--format", "md", "--ai", "--harness", "claude/sonnet", "--apply", "all"],
      "/work",
    ),
  ).toEqual({
    period: "all",
    directory: "/work/sub",
    includePr: true,
    ai: true,
    harness: "claude/sonnet",
    scope: "developer",
    format: "md",
    apply: "all",
    agent: false,
    help: false,
  })
  expect(
    parseImproveArgs(["--agent", "--harness", "codex/gpt-5", "--format", "json"], "/work"),
  ).toEqual({
    period: "30d",
    format: "json",
    scope: "project",
    includePr: false,
    ai: false,
    agent: true,
    harness: "codex/gpt-5",
    help: false,
  })
  expect(parseImproveArgs(["--project"], "/work").directory).toBe("/work")
  expect(parseImproveArgs(["-h"]).help).toBe(true)
  expect(() => parseImproveArgs(["--format", "yaml"])).toThrow("unknown format")
  expect(() => parseImproveArgs(["--scope", "org"])).toThrow("unknown scope")
  expect(() => parseImproveArgs(["--apply", "  "])).toThrow("requires a proposal id")
  expect(() => parseImproveArgs(["--apply", "all", "--agent"])).toThrow("cannot be combined")
  expect(() => parseImproveArgs(["--ai", "--agent"])).toThrow("cannot be combined")
  expect(() => parseImproveArgs(["--harness", "  ", "--ai"])).toThrow("requires a harness")
  expect(() => parseImproveArgs(["--harness", "codex/gpt-5"])).toThrow("requires `--ai` or `--agent`")
  expect(() => parseImproveArgs(["--offline"])).toThrow()
  expect(() => parseImproveArgs(["--writer", "claude/sonnet"])).toThrow()
  expect(() => parseImproveArgs(["--model", "gpt-5"])).toThrow()
  expect(() => parseImproveArgs(["--proposal", "p1"])).toThrow()
  expect(() => parseImproveArgs(["--mode", "plan"])).toThrow()
  expect(() => parseImproveArgs(["--no-tui"])).toThrow()
  expect(() => parseImproveArgs(["stray"])).toThrow("unexpected argument")
})

test("runImprove prints help, reports proposals in text/md/json, and applies proposals idempotently", async () => {
  const dataDir = makeDir("mi-improve-cli-data-")
  const projectDir = makeDir("mi-improve-cli-proj-")
  const homeDir = makeDir("mi-improve-cli-home-")

  const store = new Store(path.join(dataDir, "mi.db"))
  const now = Date.now()
  for (const i of [1, 2, 3]) {
    const record: SessionRecord = {
      id: `s${i}`,
      directory: projectDir,
      title: `s${i}`,
      harness: "claude",
      model: "sonnet",
      agent: "build",
      mode: "ask",
      created: now - 10_000,
      updated: now,
      approved: [],
      natives: [],
      tokens: ZERO_TOKENS,
      cost: 0,
    }
    store.saveSession(record)
    store.saveMessages(
      record.id,
      [
        { id: `u${i}`, type: "user", text: "run tests", time: { created: now - 5_000 } } as SessionMessageInfo,
        {
          id: `a${i}`,
          type: "assistant",
          agent: "build",
          model: { providerID: "claude", id: "sonnet" },
          content: [
            {
              type: "tool",
              id: `t${i}`,
              name: "bash",
              state: {
                status: "completed",
                input: { command: "bun test" },
                content: [{ type: "text", text: "" }],
                metadata: { permission: { effect: "allow", waited: 4_000 } },
              },
              time: { created: now - 4_000, completed: now - 3_000 },
            },
          ],
          tokens: ZERO_TOKENS,
          finish: "stop",
          time: { created: now - 4_500, completed: now - 2_000 },
        } as unknown as SessionMessageInfo,
      ],
      0,
    )
  }
  store.close()

  const capture = async (argv: string[]) => {
    let out = ""
    let err = ""
    const code = await runImprove(argv, {
      cwd: projectDir,
      dataDir,
      homeDir,
      prFetcher: async () => ({
        comments: [
          { prNumber: 7, prTitle: "Fix parser", author: "alice", body: "Please add error handling for null input." },
          { prNumber: 9, prTitle: "Add validator", author: "bob", body: "Missing error handling and undefined guard." },
        ],
      }),
      stdout: (text) => {
        out += text
      },
      stderr: (text) => {
        err += text
      },
    })
    return { code, out, err }
  }

  const help = await capture(["--help"])
  expect(help.code).toBe(0)
  expect(help.out).toContain(IMPROVE_HELP)

  const json = await capture(["--project", "--pr", "--format", "json"])
  expect(json.code).toBe(0)
  const parsed = JSON.parse(json.out) as { sessionsAnalyzed: number; prCommentsAnalyzed: number; proposals: Array<{ id: string }> }
  expect(parsed.sessionsAnalyzed).toBe(3)
  expect(parsed.prCommentsAnalyzed).toBe(2)
  expect(parsed.proposals.map((p) => p.id)).toContain("perm-allow-bun-test")
  expect(parsed.proposals.map((p) => p.id)).toContain("pr-review-error-handling")

  const md = await capture(["--project", "--format", "md"])
  expect(md.code).toBe(0)
  expect(md.out).toContain("# Mi improve:")
  expect(md.out).toContain("perm-allow-bun-test")

  const missing = await capture(["--project", "--apply", "does-not-exist"])
  expect(missing.code).toBe(2)
  expect(missing.err).toContain('unknown proposal id "does-not-exist"')

  const applyOne = await capture(["--project", "--apply", "perm-allow-bun-test"])
  expect(applyOne.code).toBe(0)
  expect(applyOne.out).toContain("created")
  const permFile = path.join(projectDir, ".mi", "permissions.json")
  expect(existsSync(permFile)).toBe(true)
  expect(JSON.parse(readFileSync(permFile, "utf8"))).toEqual({ shell: { "bun test*": "allow" } })

  // Re-applying is idempotent
  const applyAgain = await capture(["--project", "--apply", "perm-allow-bun-test"])
  expect(applyAgain.code).toBe(0)
  expect(applyAgain.out).toContain("unchanged")

  // Applying all with --pr also creates AGENTS.md
  const applyAll = await capture(["--project", "--pr", "--apply", "all", "--format", "json"])
  expect(applyAll.code).toBe(0)
  expect(existsSync(path.join(projectDir, "AGENTS.md"))).toBe(true)
  expect(readFileSync(path.join(projectDir, "AGENTS.md"), "utf8")).toContain("pr-review-error-handling")

  // Invalid period returns exit code 2
  const badPeriod = await capture(["--period", "0d"])
  expect(badPeriod.code).toBe(2)
  expect(badPeriod.err).toContain("unknown period")
})

test("runImprove supports hybrid synthesis (--ai / --harness) and --agent with picker or --harness", async () => {
  const dataDir = makeDir("mi-improve-cli-hyb-data-")
  const projectDir = makeDir("mi-improve-cli-hyb-proj-")
  const store = new Store(path.join(dataDir, "mi.db"))
  const now = Date.now()
  for (const i of [1, 2, 3]) {
    store.saveSession({
      id: `hs${i}`,
      directory: projectDir,
      title: `hs${i}`,
      harness: "claude",
      model: "sonnet",
      agent: "build",
      mode: "ask",
      created: now - 10_000,
      updated: now,
      approved: [],
      natives: [],
      tokens: ZERO_TOKENS,
      cost: 0,
    })
    store.saveMessages(
      `hs${i}`,
      [
        { id: `hu${i}`, type: "user", text: "run tests", time: { created: now - 5_000 } } as SessionMessageInfo,
        {
          id: `ha${i}`,
          type: "assistant",
          agent: "build",
          model: { providerID: "claude", id: "sonnet" },
          content: [
            {
              type: "tool",
              id: `ht${i}`,
              name: "bash",
              state: {
                status: "completed",
                input: { command: "bun test" },
                content: [{ type: "text", text: "" }],
                metadata: { permission: { effect: "allow", waited: 3_000 } },
              },
              time: { created: now - 4_000, completed: now - 3_000 },
            },
          ],
          tokens: ZERO_TOKENS,
          finish: "stop",
          time: { created: now - 4_500, completed: now - 2_000 },
        } as unknown as SessionMessageInfo,
      ],
      0,
    )
  }
  store.close()

  // Default `mi improve` stays deterministic (on-demand only: synthesizer is NOT called without `--ai`).
  let defaultOut = ""
  let synthCalls = 0
  const defaultCode = await runImprove(["--project", "--format", "json"], {
    cwd: projectDir,
    dataDir,
    synthesizer: async () => {
      synthCalls++
      return { harness: "codex", model: "gpt-5", reply: '{"proposals":[]}' }
    },
    stdout: (t) => {
      defaultOut += t
    },
  })
  expect(defaultCode).toBe(0)
  expect(synthCalls).toBe(0)
  expect((JSON.parse(defaultOut) as { mode: string }).mode).toBe("deterministic")

  // With `--ai --harness`, on-demand synthesis runs and forwards the writer override.
  let out = ""
  let seenWriter: string | undefined
  const synthCode = await runImprove(["--project", "--ai", "--harness", "codex/gpt-5", "--format", "json"], {
    cwd: projectDir,
    dataDir,
    synthesizer: async (input) => {
      seenWriter = input.writer
      return {
        harness: "codex",
        model: "gpt-5",
        reply: JSON.stringify({
          proposals: [
            {
              id: "synth-bun-guide",
              kind: "agents_md",
              confidence: "measured",
              title: "Use bun test",
              summary: "Run tests with bun test",
              evidence: ["Observed 3x"],
              targetPath: "AGENTS.md",
              content: "<!-- mi-improve:synth-bun-guide -->\n## Tests\n\n- Run `bun test`.\n",
            },
          ],
        }),
      }
    },
    stdout: (t) => {
      out += t
    },
  })
  expect(synthCode).toBe(0)
  expect(seenWriter).toBe("codex/gpt-5")
  const synthJson = JSON.parse(out) as { mode: string; synthesizedBy?: { harness: string; model?: string }; proposals: Array<{ id: string }> }
  expect(synthJson.mode).toBe("hybrid")
  expect(synthJson.synthesizedBy).toEqual({ harness: "codex", model: "gpt-5" })
  expect(synthJson.proposals.map((p) => p.id)).toContain("synth-bun-guide")

  // --agent picks agent via pickAgent and launches investigation
  let launched: Record<string, unknown> | undefined
  let agentOut = ""
  const agentCode = await runImprove(["--agent", "--format", "json"], {
    cwd: projectDir,
    dataDir,
    listAgents: async () => [
      { harness: "claude", name: "Claude Code", model: "sonnet", models: ["sonnet", "opus"] },
      { harness: "codex", name: "Codex", model: "gpt-5", models: ["gpt-5"] },
    ],
    pickAgent: async (choices) => ({ harness: choices[1]!.harness, model: choices[1]!.model }),
    investigate: async (input) => {
      launched = input as Record<string, unknown>
      return { sessionID: "ses_inv_1", harness: input.harness ?? "codex", model: input.model ?? "gpt-5", title: "Improve" }
    },
    stdout: (t) => {
      agentOut += t
    },
  })
  expect(agentCode).toBe(0)
  expect(launched).toMatchObject({
    harness: "codex",
    model: "gpt-5",
  })
  expect(JSON.parse(agentOut)).toMatchObject({ sessionID: "ses_inv_1", harness: "codex", model: "gpt-5" })

  // --agent --harness skips picker and forwards harness/model directly
  let directLaunched: Record<string, unknown> | undefined
  const directCode = await runImprove(["--agent", "--harness", "claude/opus", "--format", "json"], {
    cwd: projectDir,
    dataDir,
    investigate: async (input) => {
      directLaunched = input as Record<string, unknown>
      return { sessionID: "ses_inv_2", harness: "claude", model: "opus", title: "Improve" }
    },
    stdout: () => {},
  })
  expect(directCode).toBe(0)
  expect(directLaunched).toMatchObject({ harness: "claude/opus" })
})
