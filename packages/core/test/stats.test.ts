// `mi stats`: what sessions record for it (turn usage, undos, permission waits) and what it computes from transcripts
// and those records.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionMessageInfo } from "@opencode/client"
import { Core } from "../src/core"
import {
  computeStats,
  formatStats,
  formatStatsTab,
  formatStatsTabs,
  normalizeCommand,
  parsePeriod,
  readStats,
  sanitizeCommandPrefix,
  type StatsGitRunner,
} from "../src/stats"
import { Store, type SessionRecord } from "../src/store"
import { ZERO_TOKENS } from "../src/view"
import { FakeDriver, settle } from "./fake-driver"
import { initRepo } from "./fixture"

let root: string
let project: string

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mi-stats-"))
  project = mkdtempSync(path.join(os.tmpdir(), "mi-project-"))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
})

const tokens = (input: number, output: number) => ({ ...ZERO_TOKENS, input, output })

describe("what sessions record", () => {
  let core: Core
  let fake: FakeDriver

  beforeEach(() => {
    fake = new FakeDriver("fake", "Fake")
    core = new Core({ dataDir: root, configFile: path.join(root, "config.json"), log: () => {}, drivers: [fake], flushMs: 0 })
  })

  afterEach(() => core.close())

  const prompt = (session: string, id: string, text: string) => core.prompt(session, { id, text, files: [], delivery: "steer" })

  test("a turn's usage counts each request once, and outlives an undo of the turn", async () => {
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
    await prompt(id, "msg_1", "keep")
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()
    await prompt(id, "msg_2", "undo this")
    const { host } = fake.last
    // One request reported as it streams, then a second request with a longer prompt.
    host.emit({ type: "usage", context: tokens(1000, 10) })
    host.emit({ type: "usage", context: tokens(1000, 50) })
    host.emit({ type: "usage", context: tokens(1200, 30) })
    host.emit({ type: "usage", cost: 0.25 })
    host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    const turn = core.store.events().find((event) => event.kind === "turn" && event.message === "msg_2")
    expect(turn).toMatchObject({
      harness: "fake",
      model: "m1",
      outcome: "succeeded",
      cost: 0.25,
      tokens: { input: 2200, output: 80, cacheRead: 0, cacheWrite: 0, uncachedInput: 2200, reasoning: 0 },
      requests: 2,
    })

    await core.session(id).stageRevert("msg_2", false)
    await core.session(id).commitRevert()
    expect(core.store.events().filter((event) => event.kind === "undo")).toMatchObject([{ session: id, harness: "fake", turns: 1 }])

    const stats = computeStats(core.store)
    expect(stats.turns).toBe(2)
    expect(stats.usage).toMatchObject([{ harness: "fake", model: "m1", turns: 2, cost: 0.25, input: 2200, output: 80, estimated: false }])
    expect(stats.quality).toMatchObject({ undone: 1, undoBase: 2 })
  })

  test("a prompt's answer records how long the user took", async () => {
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "ask" })
    await prompt(id, "msg_1", "go")
    const call = { id: "c1", name: "bash", input: { command: "git push" }, native: { name: "Bash", input: { command: "git push" } } }
    fake.last.host.emit({ type: "tool.started", call })
    const answer = fake.last.host.permission(call, new AbortController().signal)
    await settle()
    await Bun.sleep(20)
    core.session(id).reply(core.view(id).permissions[0]!.id, { decision: "once" })
    await answer
    fake.last.host.emit({ type: "tool.done", id: "c1", output: "" })
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    const stats = computeStats(core.store)
    expect(stats.time.prompts).toBe(1)
    expect(stats.time.promptsTimed).toBe(1)
    expect(stats.time.promptWaitMs).toBeGreaterThanOrEqual(20)
    expect(stats.friction.approved).toEqual([{ key: "git push", count: 1, asked: 1, sessions: 1 }])
  })

  test("turn events accumulate cache breakdown across multiple requests and preserve it after undo", async () => {
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
    await prompt(id, "msg_1", "first")
    const { host } = fake.last
    // Request 1 (cold write, streamed twice): 200 uncached + 800 cache write = 1000 prompt tokens.
    host.emit({ type: "usage", context: { input: 200, output: 10, reasoning: 5, cache: { read: 0, write: 800 } } })
    host.emit({ type: "usage", context: { input: 200, output: 40, reasoning: 15, cache: { read: 0, write: 800 } } })
    // Request 2 (warm hit): 100 uncached + 900 cache read + 100 cache write = 1100 prompt tokens.
    host.emit({ type: "usage", context: { input: 100, output: 20, reasoning: 5, cache: { read: 900, write: 100 } } })
    host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    const turnEvent = core.store.events().find((event) => event.kind === "turn" && event.message === "msg_1")
    expect(turnEvent).toMatchObject({
      tokens: { input: 2100, output: 80, cacheRead: 900, cacheWrite: 900, uncachedInput: 300, reasoning: 20 },
      requests: 2,
    })

    // Transcript step only keeps the last request's tokens, so stats should use the event's summed cache tokens.
    const beforeUndo = computeStats(core.store, { checkDiffKept: false })
    expect(beforeUndo.efficiency.cacheReadTokens).toBe(900)
    expect(beforeUndo.efficiency.cacheWriteTokens).toBe(900)
    expect(beforeUndo.efficiency.uncachedInputTokens).toBe(300)
    expect(beforeUndo.efficiency.reasoningTokens).toBe(20)
    expect(beforeUndo.efficiency.cacheHitRate).toBeCloseTo(900 / 2100, 3)

    // Undo the turn: cache breakdown should survive from the lost turn event.
    await core.session(id).stageRevert("msg_1", false)
    await core.session(id).commitRevert()
    const afterUndo = computeStats(core.store, { checkDiffKept: false })
    expect(afterUndo.efficiency.cacheReadTokens).toBe(900)
    expect(afterUndo.efficiency.cacheWriteTokens).toBe(900)
    expect(afterUndo.efficiency.uncachedInputTokens).toBe(300)
    expect(afterUndo.efficiency.cacheHitRate).toBeCloseTo(900 / 2100, 3)
    expect(afterUndo.efficiency.cacheByModel).toEqual([
      { harness: "fake", model: "m1", turns: 1, hitRate: 900 / 2100, readTokens: 900, writeTokens: 900, uncachedTokens: 300, estimated: false },
    ])
  })

  test("nativeCost is persisted on NativeRef and passed back as resumeCost on reopen", async () => {
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
    await prompt(id, "msg_1", "first")
    fake.last.host.emit({ type: "native", id: "nat_1" })
    fake.last.host.emit({ type: "usage", cost: 2.5, nativeCost: 2.5 })
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    expect(core.store.session(id)?.natives).toEqual([{ harness: "fake", id: "nat_1", seen: 1, cost: 2.5 }])

    await core.session(id).closeDriver()
    await prompt(id, "msg_2", "second")
    expect(fake.last.input.resume).toBe("nat_1")
    expect(fake.last.input.resumeCost).toBe(2.5)
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()
  })
})

describe("computed from transcripts", () => {
  let store: Store

  beforeEach(() => {
    store = new Store(":memory:")
  })

  afterEach(() => store.close())

  let clock = 1_000_000
  const session = (patch: Partial<SessionRecord> & { id: string }, messages: SessionMessageInfo[]) => {
    const record: SessionRecord = {
      directory: project,
      title: patch.id,
      harness: "claude",
      model: "opus",
      agent: "build",
      mode: "full-access",
      created: clock,
      updated: 10_000_000,
      approved: [],
      natives: [],
      tokens: ZERO_TOKENS,
      cost: 0,
      ...patch,
    }
    store.saveSession(record)
    store.saveMessages(record.id, messages, 0)
    return record
  }
  const user = (id: string, at: number) => ({ id, type: "user", text: id, time: { created: at } }) as SessionMessageInfo
  const tool = (name: string, input: Record<string, unknown>, state: Record<string, unknown> = { status: "completed", content: [{ type: "text", text: "" }] }) => ({
    type: "tool",
    id: `t${clock++}`,
    name,
    state: { input, metadata: {}, ...state },
    time: { created: 0 },
  })
  const assistant = (at: number, options: { harness?: string; model?: string; tools?: unknown[]; finish?: string; duration?: number } = {}) =>
    ({
      id: `a${clock++}`,
      type: "assistant",
      agent: "build",
      model: { providerID: options.harness ?? "claude", id: options.model ?? "opus" },
      content: options.tools ?? [],
      tokens: tokens(100, 10),
      finish: options.finish ?? "stop",
      time: { created: at, completed: at + (options.duration ?? 60_000) },
    }) as unknown as SessionMessageInfo
  const failing = (command: string) => tool("bash", { command }, { status: "error", error: { type: "tool", message: "Exit code 1" } })

  test("matches reused prompt IDs within their own sessions and keeps background turns separate", () => {
    for (const [id, cost] of [["first", 1], ["second", 2]] as const) {
      session({ id }, [assistant(100), user("same", 200), assistant(201)])
      const event = {
        kind: "turn", session: id, harness: "claude", model: "opus", outcome: "succeeded",
        tokens: { input: 10, output: 1 }, requests: 1,
      } as const
      store.addEvent({ ...event, message: "same", started: 200, time: 250, cost })
      store.addEvent({ ...event, started: 90, time: 150, cost: 3 })
    }
    const stats = computeStats(store, { since: 200 })
    expect(stats.turns).toBe(2)
    expect(stats.usage).toMatchObject([{ turns: 2, cost: 3, estimated: false }])
    expect(computeStats(store).usage).toMatchObject([{ turns: 4, cost: 9, estimated: false }])
  })

  test("usage, switches, friction, subagents and suggestions", () => {
    const allowed = (command: string) => tool("bash", { command }, { status: "completed", content: [{ type: "text", text: "" }], metadata: { permission: { effect: "allow", waited: 5000 } } })
    const denied = tool("bash", { command: "rm -rf /" }, { status: "error", error: { type: "permission", message: "no" }, metadata: { permission: { effect: "deny", rule: "deny rm" } } })
    const read = (file: string) => tool("read", { path: path.join(project, file) })
    session({ id: "s1", cost: 3 }, [
      user("u1", 10_000),
      assistant(10_001, { tools: [failing("npm test"), read("src/a.ts"), allowed("bun run check"), denied] }),
      user("u2", 200_000),
      assistant(200_001, { tools: [failing("npm   test"), read("src/a.ts"), tool("mcp__mi__switch_harness", { harness: "codex" })] }),
      user("u3", 400_000),
      assistant(400_001, { harness: "codex", model: "gpt", tools: [failing("npm test"), allowed("bun run check"), allowed("bun run check")], finish: "unknown" }),
    ])
    session({ id: "s2", cost: 0 }, [user("u4", 500_000), assistant(500_001, { tools: [read("src/a.ts"), read("src/a.ts"), read("src/a.ts")] })])
    session({ id: "child", parent: "s1", harness: "codex", model: "gpt" }, [user("u5", 600_000), assistant(600_001, { harness: "codex", model: "gpt", finish: "error" })])
    session({ id: "elsewhere", directory: "/somewhere/else" }, [user("u6", 700_000), assistant(700_001)])

    const stats = computeStats(store, { directory: project })
    expect(stats.sessions).toBe(3)
    expect(stats.turns).toBe(5)
    // s1's $3 is spread only over its cost-reporting (claude) turns, not leaked onto codex.
    expect(stats.usage).toEqual([
      { harness: "claude", model: "opus", turns: 3, input: 300, output: 30, cost: 3, estimated: true },
      { harness: "codex", model: "gpt", turns: 2, input: 200, output: 20, cost: 0, estimated: true },
    ])
    expect(stats.switches).toEqual([{ from: "claude", to: "codex", by: "agent", count: 1 }])
    expect(stats.friction.failedCommands).toEqual([{ key: "npm test", count: 3, sessions: 1 }])
    expect(stats.friction.denied).toEqual([{ key: "rm -rf /", count: 1, sessions: 1 }])
    expect(stats.friction.approved).toEqual([{ key: "bun run check", count: 3, asked: 3, sessions: 1 }])
    expect(stats.friction.rereadFiles).toEqual([{ key: "src/a.ts", count: 5, sessions: 2 }])
    expect(stats.time).toMatchObject({ prompts: 3, promptWaitMs: 15_000, promptsTimed: 3, interrupted: { turns: 1, ms: 60_001 }, failed: { turns: 1, ms: 60_001 }, looping: 1 })
    expect(stats.subagents).toEqual({ total: 1, crossHarness: 1, targets: [{ harness: "codex", model: "gpt", count: 1, failed: 1 }] })
    expect(stats.quality.undone).toBeUndefined()
    expect(stats.insights).toEqual([
      "`npm test` failed 3 times in 1 session: add a skill or an AGENTS.md note on how to run it.",
      "You approved `bun run check` 3 of 3 times: allow it in .mi/permissions.json.",
      "1 turn repeated the same tool call 3+ times in a row: check for a flaky command or a missing instruction.",
    ])

    const markdown = formatStats(stats, "md", (id) => ({ claude: "Claude Code", codex: "Codex" })[id] ?? id)
    expect(markdown).toContain("## Usage and spend")
    expect(markdown).toContain("| Claude Code | opus | 3 | 60% | 300 | 30 | — | $3.00* |")
    expect(markdown).toContain("| Codex | gpt | 2 | 40% | 200 | 20 | — | — |")
    expect(markdown).toContain("| `npm test` | 3 | 1 |")
    expect(markdown).toContain("- You approved `bun run check` 3 of 3 times")
    expect(formatStats(stats, "text")).toContain("USAGE AND SPEND")
  })

  test("tools, MCP servers, Mi tools, skills, agents, projects, activity, efficiency, and tabbed formatting", () => {
    const timedTool = (
      name: string,
      input: Record<string, unknown>,
      ms: number,
      state: Record<string, unknown> = { status: "completed", content: [{ type: "text", text: "" }] },
    ) => ({
      type: "tool",
      id: `t${clock++}`,
      name,
      state: { input, metadata: {}, ...state },
      time: { created: 1000, completed: 1000 + ms },
    })

    const day1 = new Date(2026, 5, 10, 14, 0, 0).getTime()
    const day2 = new Date(2026, 5, 11, 14, 30, 0).getTime()
    const repoA = path.join(project, "alpha")
    const repoB = path.join(project, "beta")

    session({ id: "s1", directory: repoA, cost: 1.5, agent: "build" }, [
      user("u1", day1),
      {
        ...(assistant(day1 + 100, {
          harness: "claude",
          model: "opus",
          tools: [
            timedTool("skill", { id: "release-check" }, 50),
            timedTool("mcp__browse__execute", { code: "open()" }, 500),
            timedTool("mcp__mi__worktree", {}, 300),
            timedTool("bash", { command: 'bash -lc "cd /tmp && git status"' }, 200),
            timedTool("edit", { path: path.join(repoA, "src/app.ts") }, 40),
            timedTool("question", { questions: [] }, 600_000),
            timedTool("todowrite", { todos: [] }, 300_000),
          ],
        }) as object),
        agent: "plan",
        tokens: { input: 200, output: 50, reasoning: 10, cache: { read: 800, write: 0 } },
      } as unknown as SessionMessageInfo,
    ])

    session({ id: "s2", directory: repoB, cost: 0.5, agent: "build" }, [
      user("u2", day2),
      {
        ...(assistant(day2 + 100, {
          harness: "antigravity",
          model: "gemini-2.5-pro",
          tools: [
            // SKILL.md read counts as a skill use and must NOT pollute rereadFiles friction.
            timedTool("read", { path: "/home/dev/.agents/skills/release-check/SKILL.md" }, 20),
            timedTool("read", { path: "/home/dev/.agents/skills/code-review/SKILL.md" }, 20),
            // Unprefixed MCP tool collapses onto the `browse` server discovered via `mcp__browse__execute`.
            timedTool("browse_execute", { code: "click()" }, 1000, { status: "error", error: { type: "tool", message: "timeout" } }),
            timedTool("mi_worktree", {}, 400, { status: "error", error: { type: "tool", message: "unknown base" } }),
            timedTool("edit", { path: path.join(repoB, "src/index.ts") }, 30),
          ],
        }) as object),
        agent: "build",
        tokens: { input: 500, output: 100, reasoning: 20, cache: { read: 500, write: 0 } },
      } as unknown as SessionMessageInfo,
    ])

    session({ id: "child-rev", parent: "s1", directory: repoA, harness: "claude", model: "opus", customAgent: "reviewer", agent: "plan" }, [
      user("u3", day2 + 5_000),
      assistant(day2 + 5_100, { harness: "claude", model: "opus", duration: 30_000 }),
    ])
    session({ id: "child-res", parent: "s2", directory: repoB, harness: "antigravity", model: "gemini-2.5-pro", agent: "research" }, [
      user("u4", day2 + 10_000),
      assistant(day2 + 10_100, { harness: "antigravity", model: "gemini-2.5-pro", finish: "error", duration: 20_000 }),
    ])

    const stats = computeStats(store, { now: day2 + 60_000, checkDiffKept: false })

    // Tools: cross-harness MCP collapse + question/todowrite excluded from tool execution time.
    expect(stats.tools.total).toBe(12)
    expect(stats.tools.errors).toBe(2)
    expect(stats.tools.totalMs).toBe(50 + 500 + 300 + 200 + 40 + 20 + 20 + 1000 + 400 + 30)
    expect(stats.tools.mcpServers).toEqual([
      { server: "browse", calls: 2, errors: 1, ms: 1500, tools: 1, sessions: 2 },
    ])
    expect(stats.tools.miTools).toEqual([
      { name: "worktree", calls: 2, errors: 1, ms: 700, timed: 2, sessions: 2 },
    ])
    expect(stats.tools.topBash).toEqual([
      { prefix: "git status", calls: 1, errors: 0, sessions: 1 },
    ])

    // Skills: combines explicit `skill` tool and `SKILL.md` reads; excludes SKILL.md from rereadFiles.
    expect(stats.skills.total).toBe(3)
    expect(stats.skills.unique).toBe(2)
    expect(stats.skills.bySkill).toEqual([
      { name: "release-check", uses: 2, sessions: 2, harnesses: ["antigravity", "claude"] },
      { name: "code-review", uses: 1, sessions: 1, harnesses: ["antigravity"] },
    ])
    expect(stats.friction.rereadFiles).toEqual([])

    // Agents: primary modes + subagent roles/presets.
    expect(stats.agents.modes.map((m) => [m.name, m.turns])).toEqual([
      ["build", 1],
      ["plan", 1],
    ])
    expect(stats.agents.subagents).toEqual([
      { name: "research", runs: 1, succeeded: 0, failed: 1, turns: 1, ms: 20_100, cost: 0, harnesses: ["antigravity"] },
      { name: "reviewer", runs: 1, succeeded: 1, failed: 0, turns: 1, ms: 30_100, cost: 0, harnesses: ["claude"] },
    ])

    // Projects, activity, efficiency.
    expect(stats.projects.map((p) => [p.name, p.turns])).toEqual([
      ["alpha", 2],
      ["beta", 2],
    ])
    expect(stats.activity.activeDays).toBe(2)
    expect(stats.activity.currentStreakDays).toBe(2)
    expect(stats.activity.longestStreakDays).toBe(2)
    expect(stats.activity.peakHour).toEqual({ hour: 14, turns: 4 })
    // 800 + 500 cached out of 200+800 + 500+500 = 1300 / 2000 (the two child sessions reported no cache tokens).
    expect(stats.efficiency.cacheHitRate).toBeCloseTo(1300 / 2000, 3)
    expect(stats.efficiency.editedFiles).toEqual([
      { key: "src/app.ts", count: 1, sessions: 1 },
      { key: "src/index.ts", count: 1, sessions: 1 },
    ])

    // Tabbed and full formatting.
    const tabs = formatStatsTabs(stats)
    expect(tabs.overview).toContain("ACTIVITY")
    expect(tabs.overview).toContain("PROJECTS")
    expect(tabs.tools).toContain("TOOL USAGE")
    expect(tabs.tools).toContain("SKILLS")
    expect(tabs.tools).toContain("MCP SERVERS")
    expect(tabs.tools).toContain("MI BUILT-IN TOOLS")
    expect(tabs.tools).toContain("TOP SHELL COMMANDS")
    expect(tabs.agents).toContain("PRIMARY AGENTS & MODES")
    expect(tabs.agents).toContain("reviewer")
    expect(tabs.quality).toContain("Prompt cache hit rate:")
    expect(tabs.quality).toContain("MOST-EDITED FILES")
    expect(formatStatsTab(stats, "tools", "md")).toContain("## Skills")
    expect(formatStats(stats, "md")).toContain("## Tool usage")
    expect(formatStats(stats, "md")).toContain("## Primary agents & modes")
  })

  test("the period counts turns that started in it", () => {
    session({ id: "s1" }, [user("old", 1_000), assistant(1_001), user("new", 5_000_000), assistant(5_000_001)])
    expect(computeStats(store, { since: 4_000_000 }).turns).toBe(1)
    expect(computeStats(store).turns).toBe(2)
  })

  test("readStats opens the database read-only, and a missing one reads as no turns", () => {
    store.close()
    store = new Store(path.join(root, "mi.db"))
    session({ id: "s1" }, [user("u1", 1_000), assistant(1_001)])
    expect(readStats(root).turns).toBe(1)
    expect(readStats(path.join(root, "nowhere")).turns).toBe(0)
    expect(formatStats(readStats(path.join(root, "nowhere")))).toContain("No agent turns in this period.")
  })

  test("diffKept checks committed, dirty, discarded, and reverted turns via gitRunner and emits model-fit insight", () => {
    const repoDir = path.join(project, "repo")
    const baseTime = 1_700_000_000_000
    // 3 turns on expensive frontier model (opus, $1.00/turn): 2 kept, 1 discarded -> 67%
    // 3 turns on cheaper model (sonnet, $0.20/turn): 3 kept -> 100%
    session({ id: "s-opus", directory: repoDir, cost: 3.0 }, [
      user("o1", baseTime + 10_000),
      assistant(baseTime + 10_001, { harness: "claude", model: "opus" }),
      user("o2", baseTime + 20_000),
      assistant(baseTime + 20_001, { harness: "claude", model: "opus" }),
      user("o3", baseTime + 30_000),
      assistant(baseTime + 30_001, { harness: "claude", model: "opus" }),
    ])
    session({ id: "s-sonnet", directory: repoDir, cost: 0.6 }, [
      user("n1", baseTime + 40_000),
      assistant(baseTime + 40_001, { harness: "claude", model: "sonnet" }),
      user("n2", baseTime + 50_000),
      assistant(baseTime + 50_001, { harness: "claude", model: "sonnet" }),
      user("n3", baseTime + 60_000),
      assistant(baseTime + 60_001, { harness: "claude", model: "sonnet" }),
    ])
    store.saveTurn({ sessionID: "s-opus", messageID: "o1", harness: "claude", files: ["src/kept-committed.ts"] })
    store.saveTurn({ sessionID: "s-opus", messageID: "o2", harness: "claude", files: ["src/kept-dirty.ts"] })
    store.saveTurn({ sessionID: "s-opus", messageID: "o3", harness: "claude", files: ["src/reverted.ts"] })
    store.saveTurn({ sessionID: "s-sonnet", messageID: "n1", harness: "claude", files: ["src/sonnet1.ts"] })
    store.saveTurn({ sessionID: "s-sonnet", messageID: "n2", harness: "claude", files: ["src/sonnet2.ts"] })
    store.saveTurn({ sessionID: "s-sonnet", messageID: "n3", harness: "claude", files: ["src/sonnet3.ts"] })

    const sec = (offsetMs: number) => Math.floor((baseTime + offsetMs) / 1000)
    let gitCalls = 0
    const gitRunner: StatsGitRunner = (_cwd, args) => {
      gitCalls++
      if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") return "true\n"
      if (args[0] === "rev-parse" && args[1] === "--show-prefix") return ""
      if (args[0] === "status") return " M src/kept-dirty.ts\n?? src/sonnet3.ts\n"
      if (args[0] === "log") {
        return [
          `MI_COMMIT:${sec(70_000)}:Revert "bad opus change"`,
          "M\tsrc/reverted.ts",
          `MI_COMMIT:${sec(55_000)}:feat: sonnet changes`,
          "M\tsrc/sonnet1.ts",
          "A\tsrc/sonnet2.ts",
          `MI_COMMIT:${sec(35_000)}:feat: initial opus changes`,
          "M\tsrc/kept-committed.ts",
          "M\tsrc/reverted.ts",
        ].join("\n")
      }
      return undefined
    }

    const stats = computeStats(store, { checkDiffKept: true, gitRunner })
    expect(stats.quality.diffKept).toEqual({
      kept: 5,
      checked: 6,
      byModel: [
        { harness: "claude", model: "sonnet", kept: 3, checked: 3 },
        { harness: "claude", model: "opus", kept: 2, checked: 3 },
      ],
    })
    expect(stats.insights.some((line) => line.includes("sonnet") && line.includes("opus") && line.includes("diff-kept"))).toBe(true)

    const text = formatStats(stats, "text")
    const md = formatStats(stats, "md")
    expect(text).toContain("Diff-kept rate: 83% (5 of 6 file-changing turns kept in git).")
    expect(md).toContain("- Diff-kept rate: 83% (5 of 6 file-changing turns kept in git).")
    expect(md).toContain("| claude | sonnet | 3 | 3 | 100% |")

    // Disabling checkDiffKept avoids invoking gitRunner at all.
    const before = gitCalls
    const skipped = computeStats(store, { checkDiffKept: false, gitRunner })
    expect(skipped.quality.diffKept).toBeUndefined()
    expect(gitCalls).toBe(before)

    // Single non-quality sections (overview, tools, agents) skip git diff-kept checks and per-session turns queries.
    for (const section of ["overview", "tools", "agents"] as const) {
      let sectionGitCalls = 0
      let turnsCalls = 0
      const trackedStore = {
        sessions: () => store.sessions(),
        messages: (id: string) => store.messages(id),
        events: (since?: number) => store.events(since),
        turns: (id: string) => {
          turnsCalls++
          return store.turns(id)
        },
      }
      const sectionStats = computeStats(trackedStore, {
        section,
        gitRunner: (cwd, args) => {
          sectionGitCalls++
          return gitRunner(cwd, args)
        },
      })
      expect(sectionGitCalls).toBe(0)
      expect(turnsCalls).toBe(0)
      expect(sectionStats.quality.diffKept).toBeUndefined()
      expect(sectionStats.turns).toBeGreaterThan(0)
    }

    // Quality section still runs git diff-kept checks by default.
    let qualityGitCalls = 0
    const qualityStats = computeStats(store, {
      section: "quality",
      gitRunner: (cwd, args) => {
        qualityGitCalls++
        return gitRunner(cwd, args)
      },
    })
    expect(qualityGitCalls).toBeGreaterThan(0)
    expect(qualityStats.quality.diffKept).toBeDefined()

    // Non-git repo gracefully returns undefined.
    const nonGit = computeStats(store, { checkDiffKept: true, gitRunner: () => undefined })
    expect(nonGit.quality.diffKept).toBeUndefined()
  })

  test("diffKept works end-to-end against a real git repository", () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "mi-real-git-"))
    try {
      initRepo(repo, { "kept.ts": "export const a = 1\n", "discarded.ts": "export const b = 1\n" })

      // Turn 1 edits kept.ts and remains modified in working tree; Turn 2 edited discarded.ts then was restored.
      const now = Date.now() + 10_000
      writeFileSync(path.join(repo, "kept.ts"), "export const a = 2\n")
      session({ id: "git-s1", directory: repo }, [
        user("g1", now),
        assistant(now + 100, { harness: "claude", model: "sonnet" }),
        user("g2", now + 2_000),
        assistant(now + 2_100, { harness: "claude", model: "sonnet" }),
      ])
      store.saveTurn({ sessionID: "git-s1", messageID: "g1", harness: "claude", files: ["kept.ts"] })
      store.saveTurn({ sessionID: "git-s1", messageID: "g2", harness: "claude", files: ["discarded.ts"] })

      const stats = computeStats(store, { directory: repo, checkDiffKept: true })
      expect(stats.quality.diffKept).toEqual({
        kept: 1,
        checked: 2,
        byModel: [{ harness: "claude", model: "sonnet", kept: 1, checked: 2 }],
      })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  test("prompt cache breakdown groups by harness and model, excludes non-reporting harnesses from dilution, and handles cold writes and legacy events", () => {
    const withTokens = (
      at: number,
      harness: string,
      model: string,
      usage: { input: number; output: number; read?: number; write?: number },
    ) =>
      ({
        ...(assistant(at, { harness, model }) as object),
        tokens: { input: usage.input, output: usage.output, reasoning: 0, cache: { read: usage.read ?? 0, write: usage.write ?? 0 } },
      }) as unknown as SessionMessageInfo

    // Claude opus: warm cache (8000 read, 1000 write, 1000 uncached -> 80% hit)
    // Claude sonnet: cold write only (0 read, 4000 write, 1000 uncached -> 0% hit, still reported)
    session({ id: "c1", harness: "claude", model: "opus", cost: 2 }, [
      user("u1", 10_000),
      withTokens(10_001, "claude", "opus", { input: 1000, output: 100, read: 8000, write: 1000 }),
      user("u2", 20_000),
      withTokens(20_001, "claude", "sonnet", { input: 1000, output: 50, read: 0, write: 4000 }),
    ])
    // Legacy turn event without cache breakdown for u1 should fall back to transcript cache tokens.
    store.addEvent({
      kind: "turn",
      time: 10_500,
      session: "c1",
      message: "u1",
      harness: "claude",
      model: "opus",
      started: 10_000,
      outcome: "succeeded",
      cost: 1.5,
      tokens: { input: 10_000, output: 100 },
      requests: 1,
    })

    // Codex gpt-5: cold first turn (0 read/write) + warm second turn (9000 read) in the same session -> cold turn still counts!
    session({ id: "x1", harness: "codex", model: "gpt-5", cost: 1 }, [
      user("u3a", 29_000),
      withTokens(29_001, "codex", "gpt-5", { input: 1000, output: 50, read: 0, write: 0 }),
      user("u3b", 30_000),
      withTokens(30_001, "codex", "gpt-5", { input: 1000, output: 100, read: 9000, write: 0 }),
    ])

    // Same harness + model as a cache-reporting session (e.g. antigravity main ACP vs brain subagent):
    // a session that NEVER reports cache tokens must NOT dilute the hit rate even for the same (harness, model).
    session({ id: "x-acp", harness: "codex", model: "gpt-5", cost: 0 }, [
      user("u3c", 35_000),
      withTokens(35_001, "codex", "gpt-5", { input: 50_000, output: 0, read: 0, write: 0 }),
    ])

    // Kiro (non-cache-reporting harness): huge uncached input, zero cache read/write — must NOT dilute cacheHitRate!
    session({ id: "k1", harness: "kiro", model: "default", cost: 0 }, [
      user("u4", 40_000),
      withTokens(40_001, "kiro", "default", { input: 100_000, output: 500, read: 0, write: 0 }),
    ])

    const stats = computeStats(store, { checkDiffKept: false })
    // Total across cache-reporting sessions: (8000 + 0 + 9000) / (10000 + 5000 + 11000) = 17000 / 26000
    expect(stats.efficiency.cacheReadTokens).toBe(17_000)
    expect(stats.efficiency.cacheWriteTokens).toBe(5_000)
    expect(stats.efficiency.uncachedInputTokens).toBe(4_000)
    expect(stats.efficiency.cacheHitRate).toBeCloseTo(17_000 / 26_000, 4)

    expect(stats.efficiency.cacheByHarness).toEqual([
      { harness: "claude", turns: 2, hitRate: 8_000 / 15_000, readTokens: 8_000, writeTokens: 5_000, uncachedTokens: 2_000, estimated: true },
      { harness: "codex", turns: 2, hitRate: 9_000 / 11_000, readTokens: 9_000, writeTokens: 0, uncachedTokens: 2_000, estimated: true },
    ])
    expect(stats.efficiency.cacheByModel).toEqual([
      { harness: "codex", model: "gpt-5", turns: 2, hitRate: 9_000 / 11_000, readTokens: 9_000, writeTokens: 0, uncachedTokens: 2_000, estimated: true },
      { harness: "claude", model: "opus", turns: 1, hitRate: 0.8, readTokens: 8_000, writeTokens: 1_000, uncachedTokens: 1_000, estimated: true },
      { harness: "claude", model: "sonnet", turns: 1, hitRate: 0, readTokens: 0, writeTokens: 4_000, uncachedTokens: 1_000, estimated: true },
    ])

    const usageByKey = new Map(stats.usage.map((row) => [`${row.harness}/${row.model}`, row]))
    expect(usageByKey.get("claude/opus")?.cacheHitRate).toBeCloseTo(0.8, 4)
    expect(usageByKey.get("claude/sonnet")?.cacheHitRate).toBe(0)
    expect(usageByKey.get("codex/gpt-5")?.cacheHitRate).toBeCloseTo(9_000 / 11_000, 4)
    expect(usageByKey.get("kiro/default")?.cacheHitRate).toBeUndefined()

    const names = (id: string) => ({ claude: "Claude Code", codex: "Codex", kiro: "Kiro" })[id] ?? id
    const md = formatStats(stats, "md", names)
    expect(md).toContain("| Claude Code | opus | 1 | 17% | 10.0k | 100 | 80% | $1.50 |")
    expect(md).toContain("| Kiro | default | 1 | 17% | 100.0k | 500 | — | $0.00 |")
    expect(md).toContain("Prompt cache hit rate: 65% (17.0k read, 5.0k write, 4.0k uncached / 26.0k prompt tokens across 4 of 6 turns).")
    expect(md).toContain("## Prompt cache")
    expect(md).toContain("## Prompt cache by model")
    // Both per-harness rollup and per-model tables render when >1 harness and >1 model on a harness.
    expect(md).toContain("| Harness | Turns | Hit % | Cache read | Cache write | Uncached |")
    expect(md).toContain("| Claude Code | 2 | 53%* | 8.0k | 5.0k | 2.0k |")
    expect(md).toContain("| Harness | Model | Turns | Hit % | Cache read | Cache write | Uncached |")
    expect(md).toContain("| Codex | gpt-5 | 2 | 82%* | 9.0k | 0 | 2.0k |")
    expect(md).toContain("Based on last request per turn")

    const tabs = formatStatsTabs(stats, names)
    expect(tabs.overview).toContain("Cache")
    expect(tabs.quality).toContain("PROMPT CACHE")
    expect(tabs.quality).toContain("PROMPT CACHE BY MODEL")
  })

  test("ignores zero-activity ghost turn costs and does not leak legacy claude cost onto antigravity", () => {
    // Mixed session: 1 legacy claude turn + 1 antigravity turn + 1 zero-activity ghost event ($15.98).
    session({ id: "mixed", harness: "antigravity", model: "gemini-2.5-pro", cost: 20.98 }, [
      user("m1", 10_000),
      assistant(10_001, { harness: "claude", model: "opus" }),
      user("m2", 20_000),
      assistant(20_001, { harness: "antigravity", model: "gemini-2.5-pro" }),
    ])
    store.addEvent({
      kind: "turn",
      time: 15_000,
      session: "mixed",
      harness: "claude",
      model: "opus",
      started: 14_900,
      outcome: "failed",
      cost: 15.98,
      tokens: { input: 0, output: 0 },
      requests: 0,
    })

    const stats = computeStats(store, { checkDiffKept: false })
    const byHarness = new Map(stats.usage.map((row) => [row.harness, row]))
    // $20.98 - $15.98 (ghost event subtracted before spreading) = $5.00 assigned only to claude; ghost event contributes $0.
    expect(byHarness.get("claude")?.cost).toBeCloseTo(5, 4)
    expect(byHarness.get("antigravity")?.cost).toBe(0)
    expect(formatStats(stats, "md")).toContain("| antigravity | gemini-2.5-pro | 1 | 33% | 100 | 10 | — | — |")
  })
})

test("periods, commands, and sanitization", () => {
  expect(parsePeriod("all")).toBeUndefined()
  expect(parsePeriod("7d", 10 * 86_400_000)).toBe(3 * 86_400_000)
  expect(parsePeriod("2w", 30 * 86_400_000)).toBe(16 * 86_400_000)
  expect(() => parsePeriod("0d")).toThrow("unknown period")
  expect(() => parsePeriod("month")).toThrow("unknown period")
  expect(normalizeCommand("  bun   test \n --watch")).toBe("bun test")
  expect(sanitizeCommandPrefix("FOO=bar sudo /usr/bin/git push origin main --force")).toBe("git push")
  expect(sanitizeCommandPrefix("python3 /home/bob/secret.py --flag")).toBe("python3")
  expect(sanitizeCommandPrefix("./deploy-secret.sh arg")).toBe("script")
})
