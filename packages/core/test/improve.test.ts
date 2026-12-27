// `mi improve`: local session mining (6 analyzers), PR-review learning, idempotent applying, and formatting.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionMessageInfo } from "@opencode/client"
import { parseAgent } from "../src/agents"
import { Core } from "../src/core"
import {
  analyzeImprove,
  applyImproveProposal,
  buildInvestigationPrompt,
  extractStreamingProposalTitles,
  formatImproveReport,
  ImproveCancelledError,
  isBotComment,
  isProposalAlreadyApplied,
  parseImproveSynthesisReply,
  readImprove,
  type ImproveProgressEvent,
  type ImproveSynthesizer,
  type PrCommentFetcher,
} from "../src/improve"
import { FakeDriver, settle } from "./fake-driver"
import { parseRules } from "../src/permissions"
import type { StatsGitRunner } from "../src/stats"
import { Store, type SessionRecord } from "../src/store"
import { ZERO_TOKENS } from "../src/view"

let root: string
let project: string
let store: Store
let clock = 1_000_000

beforeEach(() => {
  clock = 1_000_000
  root = mkdtempSync(path.join(os.tmpdir(), "mi-improve-"))
  project = mkdtempSync(path.join(os.tmpdir(), "mi-improve-proj-"))
  store = new Store(":memory:")
})

afterEach(() => {
  store.close()
  rmSync(root, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
})

const tokens = (input: number, output: number) => ({ ...ZERO_TOKENS, input, output })

function saveSession(patch: Partial<SessionRecord> & { id: string }, messages: SessionMessageInfo[]) {
  const record: SessionRecord = {
    directory: project,
    title: patch.id,
    harness: "claude",
    model: "sonnet",
    agent: "build",
    mode: "ask",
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

const user = (id: string, text: string, at: number) =>
  ({ id, type: "user", text, time: { created: at } }) as SessionMessageInfo

const tool = (
  name: string,
  input: Record<string, unknown>,
  state: Record<string, unknown> = { status: "completed", content: [{ type: "text", text: "" }] },
) => ({
  type: "tool",
  id: `t${clock++}`,
  name,
  state: { input, metadata: {}, ...state },
  time: { created: 0 },
})

const assistant = (
  at: number,
  options: { harness?: string; model?: string; tools?: unknown[]; cost?: number; finish?: string } = {},
) =>
  ({
    id: `a${clock++}`,
    type: "assistant",
    agent: "build",
    model: { providerID: options.harness ?? "claude", id: options.model ?? "sonnet" },
    content: options.tools ?? [],
    tokens: tokens(200, 40),
    cost: options.cost ?? 0,
    finish: options.finish ?? "stop",
    time: { created: at, completed: at + 30_000 },
  }) as unknown as SessionMessageInfo

const approvedBash = (command: string, waited = 6_000) =>
  tool("bash", { command }, { status: "completed", content: [{ type: "text", text: "" }], metadata: { permission: { effect: "allow", waited } } })

const failedBash = (command: string, message = "Exit code 1") =>
  tool("bash", { command }, { status: "error", error: { type: "tool", message } })

const succeededBash = (command: string) => tool("bash", { command })

describe("local session mining analyzers", () => {
  test("1. proposes permission allow rules for repeatedly approved safe commands and skips dangerous ones", async () => {
    saveSession({ id: "s1" }, [
      user("u1", "run tests", 10_000),
      assistant(10_001, { tools: [approvedBash("bun test packages/core"), approvedBash("rm -rf tmp")] }),
    ])
    saveSession({ id: "s2" }, [
      user("u2", "run tests again", 20_000),
      assistant(20_001, { tools: [approvedBash("bun test packages/cli"), approvedBash("rm -rf dist")] }),
    ])
    saveSession({ id: "s3" }, [
      user("u3", "verify tests", 30_000),
      assistant(30_001, { tools: [approvedBash("bun test"), approvedBash("rm -rf build")] }),
    ])

    const report = await analyzeImprove(store, { directory: project, until: 100_000, checkDiffKept: false })
    const perm = report.proposals.find((p) => p.kind === "permission")
    expect(perm).toBeDefined()
    expect(perm!.id).toBe("perm-allow-bun-test")
    expect(perm!.targetPath).toBe(".mi/permissions.json")
    expect(perm!.confidence).toBe("measured")
    expect(perm!.impactEstimate).toContain("/month")
    expect(parseRules(JSON.parse(perm!.content)).rules).toEqual([{ action: "shell", resource: "bun test*", effect: "allow" }])
    // Dangerous `rm -rf` must never be proposed as an allow rule.
    expect(report.proposals.some((p) => p.id.endsWith("-rm") || p.content.includes("rm "))).toBe(false)
  })

  test("2. detects recurring failed commands across sessions and records observed recovery command", async () => {
    saveSession({ id: "s1" }, [
      user("u1", "run python tests", 10_000),
      assistant(10_001, { tools: [failedBash("pytest tests/a.py", "command not found: pytest"), succeededBash("uv run pytest tests/a.py")] }),
    ])
    saveSession({ id: "s2" }, [
      user("u2", "run python tests", 20_000),
      assistant(20_001, { tools: [failedBash("pytest tests/b.py", "command not found: pytest"), succeededBash("uv run pytest tests/b.py")] }),
    ])
    saveSession({ id: "s3" }, [
      user("u3", "run python tests", 30_000),
      assistant(30_001, { tools: [failedBash("pytest", "command not found: pytest"), succeededBash("uv run pytest")] }),
    ])

    const report = await analyzeImprove(store, { directory: project, checkDiffKept: false })
    const proposal = report.proposals.find((p) => p.id === "agents-md-failed-cmd-pytest")
    expect(proposal).toBeDefined()
    expect(proposal!.kind).toBe("agents_md")
    expect(proposal!.confidence).toBe("measured")
    expect(proposal!.evidence.some((e) => e.includes("failed 3 times across 3 sessions"))).toBe(true)
    expect(proposal!.evidence.some((e) => e.includes("uv run pytest"))).toBe(true)
    expect(proposal!.content).toContain("uv run pytest")

    // Unrelated read-only commands like `git status -sb` after a failed `bun run` must NOT be reported as a recovery.
    for (const i of [4, 5, 6]) {
      saveSession({ id: `s${i}` }, [
        user(`u${i}`, "check build", i * 10_000),
        assistant(i * 10_001, { tools: [failedBash("bun run check"), succeededBash("git status -sb")] }),
      ])
    }
    const report2 = await analyzeImprove(store, { directory: project, checkDiffKept: false })
    const bunRun = report2.proposals.find((p) => p.id === "agents-md-failed-cmd-bun-run")
    expect(bunRun).toBeDefined()
    expect(bunRun!.content).not.toContain("git status")
  })

  test("3. detects repeatedly re-read files and looping turns", async () => {
    const read = (file: string) => tool("read", { path: path.join(project, file) })
    const loopCall = () => failedBash("npm run lint")
    saveSession({ id: "s1" }, [
      user("u1", "inspect core", 10_000),
      assistant(10_001, { tools: [read("src/core.ts"), read("src/core.ts"), loopCall(), loopCall(), loopCall()] }),
    ])
    saveSession({ id: "s2" }, [
      user("u2", "check core", 20_000),
      assistant(20_001, { tools: [read("src/core.ts"), read("src/core.ts"), loopCall(), loopCall(), loopCall()] }),
    ])
    saveSession({ id: "s3" }, [
      user("u3", "fix core", 30_000),
      assistant(30_001, { tools: [read("src/core.ts")] }),
    ])

    const report = await analyzeImprove(store, { directory: project, checkDiffKept: false })
    const mapProposal = report.proposals.find((p) => p.id === "agents-md-codebase-map")
    expect(mapProposal).toBeDefined()
    expect(mapProposal!.content).toContain("src/core.ts")

    const loopProposal = report.proposals.find((p) => p.id === "agents-md-avoid-tool-loops")
    expect(loopProposal).toBeDefined()
    expect(loopProposal!.evidence.some((e) => e.includes("2 turns"))).toBe(true)
  })

  test("4. clusters repeated workflows into a reusable skill and read-only audits into a valid subagent preset", async () => {
    // 3 read-only review/audit sessions -> agent preset
    for (const i of [1, 2, 3]) {
      saveSession({ id: `rev-${i}` }, [
        user(`ru${i}`, `Please review this branch diff for security issues #${i}`, i * 10_000),
        assistant(i * 10_001, { tools: [tool("read", { path: path.join(project, "src/auth.ts") }), tool("grep", { pattern: "token" })] }),
      ])
    }
    // 3 recurring migration workflow sessions -> skill
    for (const i of [1, 2, 3]) {
      saveSession({ id: `mig-${i}` }, [
        user(`mu${i}`, `Generate database migration schema for table_${i}`, 100_000 + i * 10_000),
        assistant(100_001 + i * 10_000, {
          tools: [
            tool("read", { path: path.join(project, "src/schema.ts") }),
            tool("edit", { path: path.join(project, "src/schema.ts") }),
            succeededBash("bun run migrate"),
          ],
        }),
      ])
    }

    const report = await analyzeImprove(store, { directory: project, checkDiffKept: false })
    const agentProposal = report.proposals.find((p) => p.kind === "agent")
    expect(agentProposal).toBeDefined()
    expect(agentProposal!.targetPath).toBe(".mi/agents/reviewer.md")
    // Verify generated subagent frontmatter is valid according to Mi's own `parseAgent`!
    const parsedAgent = parseAgent(agentProposal!.content, agentProposal!.targetPath, "project")
    expect("agent" in parsedAgent).toBe(true)

    const skillProposal = report.proposals.find((p) => p.kind === "skill")
    expect(skillProposal).toBeDefined()
    expect(skillProposal!.targetPath).toMatch(/^\.agents\/skills\/.+\/SKILL\.md$/)
    expect(skillProposal!.content).toContain("bun run")
  })

  test("4b. developer scope targets ~/.config/mi/AGENTS.md, ~/.agents/skills, and ~/.config/mi/{config.json,agents}", async () => {
    const fakeHome = mkdtempSync(path.join(os.tmpdir(), "mi-improve-dev-home-"))
    try {
      for (const i of [1, 2, 3]) {
        saveSession({ id: `dev-${i}` }, [
          user(`du${i}`, `Generate database migration schema for table_${i}`, i * 10_000),
          assistant(i * 10_001, {
            tools: [
              approvedBash("bun test"),
              failedBash("pytest tests/a.py", "command not found: pytest"),
              succeededBash("uv run pytest tests/a.py"),
              tool("edit", { path: path.join(project, "src/schema.ts") }),
            ],
          }),
          user(`ds${i}`, "No, don't use npm here — use bun test instead", i * 10_000 + 5_000),
          assistant(i * 10_001 + 5_000, { tools: [] }),
        ])
      }

      const prFetcher: PrCommentFetcher = async () => ({
        comments: [
          { prNumber: 12, prTitle: "Fix billing", author: "alice", path: "packages/core/src/a.ts", body: "Please handle errors for null payload." },
          { prNumber: 15, prTitle: "Fix invoices", author: "bob", path: "packages/core/src/b.ts", body: "Missing error handling and null check." },
          { prNumber: 19, prTitle: "Fix refunds", author: "carol", path: "packages/core/src/c.ts", body: "Add a regression test case." },
        ],
      })

      const devReport = await analyzeImprove(store, {
        directory: project,
        homeDir: fakeHome,
        scope: "developer",
        includePr: true,
        prFetcher,
        checkDiffKept: false,
      })

      expect(devReport.proposals.some((p) => p.kind === "agents_md")).toBe(true)
      expect(devReport.proposals.filter((p) => p.kind === "agents_md").every((p) => p.targetPath === "~/.config/mi/AGENTS.md")).toBe(true)
      expect(devReport.proposals.find((p) => p.kind === "permission")?.targetPath).toBe("~/.config/mi/config.json")
      expect(devReport.proposals.find((p) => p.kind === "skill")?.targetPath).toMatch(/^~\/\.agents\/skills\/.+\/SKILL\.md$/)
      expect(devReport.proposals.find((p) => p.kind === "agent")?.targetPath).toBe("~/.config/mi/agents/reviewer.md")

      // Synthesized developer-scope proposals target ~/.config/mi/AGENTS.md and ~/.agents/skills/.
      const synthReport = await analyzeImprove(store, {
        directory: project,
        homeDir: fakeHome,
        scope: "developer",
        checkDiffKept: false,
        synthesizer: async ({ prompt }) => {
          expect(prompt).toContain("~/.config/mi/AGENTS.md")
          expect(prompt).toContain("~/.agents/skills/<slug>/SKILL.md")
          expect(prompt).not.toContain("~/.config/mi/skills/")
          return {
            harness: "claude",
            model: "sonnet",
            reply: JSON.stringify({
              proposals: [
                {
                  id: "keep-dev-agents-md",
                  kind: "agents_md",
                  confidence: "measured",
                  title: "Global developer note",
                  summary: "Synced via mi instructions",
                  evidence: ["test"],
                  targetPath: "~/.config/mi/AGENTS.md",
                  content: "<!-- mi-improve:keep-dev-agents-md -->\nPrefer bun test.\n",
                },
                {
                  id: "dev-skill-migrate",
                  kind: "skill",
                  confidence: "measured",
                  title: "Reusable migrate skill",
                  summary: "Run migrations cleanly",
                  evidence: ["3 sessions"],
                  targetPath: "~/.agents/skills/migrate/SKILL.md",
                  content: "---\nname: migrate\ndescription: Run migrations\n---\n\n# Migrate\n",
                },
              ],
            }),
          }
        },
      })
      expect(synthReport.proposals.find((p) => p.id === "keep-dev-agents-md")?.targetPath).toBe("~/.config/mi/AGENTS.md")
      expect(synthReport.proposals.find((p) => p.id === "dev-skill-migrate")?.targetPath).toBe("~/.agents/skills/migrate/SKILL.md")

      const devPrompt = buildInvestigationPrompt(devReport, { scope: "developer", directory: project })
      expect(devPrompt).toContain("~/.config/mi/AGENTS.md")
      expect(devPrompt).toContain("~/.agents/skills/")
      expect(devPrompt).not.toContain(".mi/skills/")
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })

  test("5. detects model routing opportunities: diff-kept parity, frontier zero-edit spend, and high undo rate", async () => {
    const baseTime = 1_700_000_000_000
    // 4 expensive zero-edit turns on opus ($1.00 each) + 3 editing turns on opus (2 kept) vs 3 editing turns on sonnet ($0.15 each, 3 kept)
    saveSession({ id: "ro-opus", harness: "claude", model: "opus" }, [
      user("ro1", "explain architecture", baseTime + 1_000),
      assistant(baseTime + 1_001, { model: "opus", cost: 1.0, tools: [tool("read", { path: path.join(project, "a.ts") })] }),
      user("ro2", "find where config loads", baseTime + 2_000),
      assistant(baseTime + 2_001, { model: "opus", cost: 1.0, tools: [tool("grep", { pattern: "config" })] }),
      user("ro3", "summarize logs", baseTime + 3_000),
      assistant(baseTime + 3_001, { model: "opus", cost: 1.0, tools: [tool("read", { path: path.join(project, "b.ts") })] }),
      user("ro4", "list exports", baseTime + 4_000),
      assistant(baseTime + 4_001, { model: "opus", cost: 1.0, tools: [tool("glob", { pattern: "*.ts" })] }),
      user("oe1", "edit 1", baseTime + 5_000),
      assistant(baseTime + 5_001, { model: "opus", cost: 1.0, tools: [tool("edit", { path: path.join(project, "e1.ts") })] }),
      user("oe2", "edit 2", baseTime + 6_000),
      assistant(baseTime + 6_001, { model: "opus", cost: 1.0, tools: [tool("edit", { path: path.join(project, "e2.ts") })] }),
      user("oe3", "edit 3", baseTime + 7_000),
      assistant(baseTime + 7_001, { model: "opus", cost: 1.0, tools: [tool("edit", { path: path.join(project, "e3.ts") })] }),
    ])
    saveSession({ id: "ed-sonnet", harness: "claude", model: "sonnet" }, [
      user("se1", "edit 1", baseTime + 8_000),
      assistant(baseTime + 8_001, { model: "sonnet", cost: 0.15, tools: [tool("edit", { path: path.join(project, "s1.ts") })] }),
      user("se2", "edit 2", baseTime + 9_000),
      assistant(baseTime + 9_001, { model: "sonnet", cost: 0.15, tools: [tool("edit", { path: path.join(project, "s2.ts") })] }),
      user("se3", "edit 3", baseTime + 10_000),
      assistant(baseTime + 10_001, { model: "sonnet", cost: 0.15, tools: [tool("edit", { path: path.join(project, "s3.ts") })] }),
    ])
    store.saveTurn({ sessionID: "ro-opus", messageID: "oe1", harness: "claude", files: ["e1.ts"] })
    store.saveTurn({ sessionID: "ro-opus", messageID: "oe2", harness: "claude", files: ["e2.ts"] })
    store.saveTurn({ sessionID: "ro-opus", messageID: "oe3", harness: "claude", files: ["e3.ts"] })
    store.saveTurn({ sessionID: "ed-sonnet", messageID: "se1", harness: "claude", files: ["s1.ts"] })
    store.saveTurn({ sessionID: "ed-sonnet", messageID: "se2", harness: "claude", files: ["s2.ts"] })
    store.saveTurn({ sessionID: "ed-sonnet", messageID: "se3", harness: "claude", files: ["s3.ts"] })
    // Also record high undo count on opus (3 undone out of 7 turns = 43%)
    store.addEvent({ kind: "undo", time: baseTime + 12_000, session: "ro-opus", harness: "claude", turns: 3 })

    const gitRunner: StatsGitRunner = (_cwd, args) => {
      if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") return "true\n"
      if (args[0] === "status") return " M e1.ts\n M e2.ts\n M s1.ts\n M s2.ts\n M s3.ts\n"
      return ""
    }

    const report = await analyzeImprove(store, { directory: project, checkDiffKept: true, gitRunner })
    const routingIds = report.proposals.filter((p) => p.kind === "routing").map((p) => p.id)
    expect(routingIds).toContain("routing-cheaper-model-sonnet")
    expect(routingIds).toContain("routing-readonly-scout")
    expect(routingIds).toContain("routing-high-undo-opus")

    const worker = report.proposals.find((p) => p.id === "routing-cheaper-model-sonnet")!
    expect(worker.targetPath).toBe(".mi/agents/worker.md")
    const parsedWorker = parseAgent(worker.content, worker.targetPath, "project")
    expect("agent" in parsedWorker).toBe(true)
    if ("agent" in parsedWorker) {
      expect(parsedWorker.agent.harness).toBe("claude")
      expect(parsedWorker.agent.model).toBe("sonnet")
    }

    const scout = report.proposals.find((p) => p.id === "routing-readonly-scout")!
    expect(scout.targetPath).toBe(".mi/agents/scout.md")
    const parsedScout = parseAgent(scout.content, scout.targetPath, "project")
    expect("agent" in parsedScout).toBe(true)
    if ("agent" in parsedScout) {
      expect(parsedScout.agent.harness).toBe("claude")
      expect(parsedScout.agent.model).toBe("sonnet")
    }
  })

  test("6. learns from human PR review comments, filters bots, cites PR numbers, and generates reviewer preset", async () => {
    const prFetcher: PrCommentFetcher = async () => ({
      comments: [
        { prNumber: 12, prTitle: "Add billing webhook", author: "dependabot[bot]", body: "Please add unit tests and handle errors" },
        { prNumber: 12, prTitle: "Add billing webhook", author: "coderabbitai", body: "Missing error handling and null check" },
        { prNumber: 12, prTitle: "Add billing webhook", author: "alice", path: "packages/core/src/billing.ts", body: "Please handle errors gracefully when the payload is undefined instead of throwing." },
        { prNumber: 15, prTitle: "Sync invoices", author: "bob", path: "packages/core/src/invoices.ts", body: "Missing fallback for null response — add error handling for this edge case." },
        { prNumber: 15, prTitle: "Sync invoices", author: "alice", path: "packages/core/src/invoices.ts", body: "Can we add a unit test covering the retry edge case?" },
        { prNumber: 19, prTitle: "Fix refunds", author: "carol", path: "packages/core/src/refunds.ts", body: "Please add a regression test case so this bug stays fixed." },
      ],
    })

    const report = await analyzeImprove(store, {
      directory: project,
      includePr: true,
      prFetcher,
      scope: "project",
      checkDiffKept: false,
    })

    expect(report.prCommentsAnalyzed).toBe(4) // 2 bot comments filtered out
    const errProposal = report.proposals.find((p) => p.id === "pr-review-error-handling")
    expect(errProposal).toBeDefined()
    expect(errProposal!.scope).toBe("project")
    expect(errProposal!.confidence).toBe("measured")
    expect(errProposal!.evidence[0]).toContain("#12, #15")

    const testProposal = report.proposals.find((p) => p.id === "pr-review-tests-missing")
    expect(testProposal).toBeDefined()
    expect(testProposal!.evidence[0]).toContain("#15, #19")

    const areaProposal = report.proposals.find((p) => p.id === "pr-review-area-packages-core")
    expect(areaProposal).toBeDefined()

    const reviewer = report.proposals.find((p) => p.id === "pr-review-agent-reviewer")
    expect(reviewer).toBeDefined()
    expect(reviewer!.targetPath).toBe(".mi/agents/reviewer.md")
    expect("agent" in parseAgent(reviewer!.content, reviewer!.targetPath, "project")).toBe(true)
    expect(reviewer!.content).toContain("#12, #15")
    expect(reviewer!.content).toContain("#15, #19")
  })

  test("7. mines recurring user steering corrections and filters already-applied proposals", async () => {
    saveSession({ id: "steer-1" }, [
      user("su1", "run the tests", 10_000),
      assistant(10_001, { tools: [approvedBash("bun test")] }),
      user("su2", "No, don't use npm here — use bun test instead", 12_000),
      assistant(12_001, { tools: [approvedBash("bun test")] }),
      user("su3", "Wait, never edit generated dist files directly", 14_000),
      assistant(14_001, { tools: [approvedBash("bun test")] }),
    ])
    saveSession({ id: "steer-2" }, [
      user("su4", "update docs", 20_000),
      assistant(20_001, { tools: [tool("edit", { path: path.join(project, "docs/a.md") })] }),
      user("su5", "Actually, don't touch CHANGELOG.md when editing docs", 22_000),
      assistant(22_001, { tools: [] }),
    ])

    const report = await analyzeImprove(store, { directory: project, checkDiffKept: false })
    expect(report.steeringTurnsAnalyzed).toBe(3)
    const steering = report.proposals.find((p) => p.id === "agents-md-steering-patterns")
    expect(steering).toBeDefined()
    expect(steering!.sessionIds).toContain("steer-1")
    expect(steering!.sessionIds).toContain("steer-2")

    // Apply the permission proposal, then re-run: already-applied proposals are hidden by default.
    const perm = report.proposals.find((p) => p.id === "perm-allow-bun-test")!
    applyImproveProposal(perm, project)
    expect(isProposalAlreadyApplied(perm, project)).toBe(true)

    const afterApply = await analyzeImprove(store, { directory: project, checkDiffKept: false })
    expect(afterApply.proposals.some((p) => p.id === "perm-allow-bun-test")).toBe(false)
    expect(afterApply.skippedApplied).toBe(1)

    // With `includeApplied: true` (used by `--apply`), the proposal stays selectable for idempotency.
    const withApplied = await analyzeImprove(store, { directory: project, checkDiffKept: false, includeApplied: true })
    expect(withApplied.proposals.some((p) => p.id === "perm-allow-bun-test")).toBe(true)
  })

  test("8. hybrid Stage 2 synthesis upgrades proposals, validates safety, preserves measured permissions, and falls back cleanly", async () => {
    // Write a real hot file so the miner & synthesizer see actual file context.
    writeFileSync(
      path.join(project, "src-core.ts"),
      "// Core session orchestrator and MCP bridge.\nexport function startCore() {}\n",
    )
    const readHot = () => tool("read", { path: path.join(project, "src-core.ts") })
    for (const i of [1, 2, 3]) {
      saveSession({ id: `hyb-${i}` }, [
        user(`hu${i}`, "inspect core and run tests", i * 10_000),
        assistant(i * 10_001, { tools: [readHot(), readHot(), approvedBash("bun test")] }),
      ])
    }

    // Deterministic codebase map should already inspect the file header rather than emitting placeholder text.
    const det = await analyzeImprove(store, { directory: project, checkDiffKept: false, offline: true })
    const detMap = det.proposals.find((p) => p.id === "agents-md-codebase-map")
    expect(detMap).toBeDefined()
    expect(detMap!.content).toContain("Core session orchestrator")

    // Synthesizer returns 1 valid repo-specific AGENTS.md proposal + 1 agent preset with `effort` + 1 dangerous permission (must be rejected!).
    const synthesizer: ImproveSynthesizer = async ({ prompt }) => {
      expect(prompt).toContain("Core session orchestrator")
      expect(prompt).toContain("optional `harness`, `model`, `effort`, `worktree`, `permissions`")
      expect(prompt).not.toContain("`variant`")
      return {
        harness: "claude",
        model: "sonnet",
        reply: JSON.stringify({
          proposals: [
            {
              id: "core-architecture-note",
              kind: "agents_md",
              confidence: "measured",
              title: "Document src-core.ts entrypoints",
              summary: "Summarize startCore() so agents don't reread src-core.ts every session.",
              evidence: ["src-core.ts read 6 times across 3 sessions"],
              targetPath: "AGENTS.md",
              content: "<!-- mi-improve:core-architecture-note -->\n## Core entrypoint\n\n- `src-core.ts` exports `startCore()`.\n",
              sessionIds: ["hyb-1", "hyb-2"],
            },
            {
              id: "synth-reviewer-effort",
              kind: "agent",
              confidence: "measured",
              title: "Configure reviewer preset with high effort",
              summary: "Run reviewer at high reasoning effort for core changes.",
              evidence: ["src-core.ts read 6 times across 3 sessions"],
              targetPath: ".mi/agents/reviewer.md",
              content: "---\nname: reviewer\ndescription: High-effort core reviewer\nmode: plan\neffort: high\n---\n\nReview changes to `src-core.ts` carefully.\n",
            },
            {
              id: "bad-rm-perm",
              kind: "permission",
              confidence: "measured",
              title: "Allow rm",
              summary: "Unsafe",
              evidence: [],
              targetPath: ".mi/permissions.json",
              content: JSON.stringify({ shell: { "rm -rf*": "allow" } }),
            },
          ],
        }),
      }
    }

    const hybrid = await analyzeImprove(store, { directory: project, checkDiffKept: false, synthesizer })
    expect(hybrid.mode).toBe("hybrid")
    expect(hybrid.synthesizedBy).toEqual({ harness: "claude", model: "sonnet" })
    expect(hybrid.proposals.some((p) => p.id === "core-architecture-note" && p.source === "synthesized")).toBe(true)
    const synthAgent = hybrid.proposals.find((p) => p.id === "synth-reviewer-effort")
    expect(synthAgent?.targetPath).toBe(".mi/agents/reviewer.md")
    const parsedSynthAgent = parseAgent(synthAgent!.content, synthAgent!.targetPath, "project")
    expect(parsedSynthAgent).toMatchObject({ agent: { name: "reviewer", effort: "high" } })
    // Dangerous permission must be filtered out while measured deterministic `bun test` permission is preserved.
    expect(hybrid.proposals.some((p) => p.id === "bad-rm-perm")).toBe(false)
    expect(hybrid.proposals.some((p) => p.id === "perm-allow-bun-test")).toBe(true)

    // Offline flag bypasses synthesizer completely.
    const offline = await analyzeImprove(store, { directory: project, checkDiffKept: false, synthesizer, offline: true })
    expect(offline.mode).toBe("deterministic")

    // Synthesizer errors gracefully fall back to deterministic findings with a note.
    const failing = await analyzeImprove(store, {
      directory: project,
      checkDiffKept: false,
      synthesizer: async () => {
        throw new Error("harness offline")
      },
    })
    expect(failing.mode).toBe("deterministic")
    expect(failing.synthesisNote).toContain("harness offline")
    expect(failing.proposals.length).toBeGreaterThan(0)

    // Investigation prompt references `session_read` and observed session IDs.
    const prompt = buildInvestigationPrompt(hybrid, { proposalId: "core-architecture-note", directory: project })
    expect(prompt).toContain("session_read")
    expect(prompt).toContain("hyb-1")
    expect(prompt).toContain("core-architecture-note")

    // Parser handles fenced JSON cleanly.
    expect(parseImproveSynthesisReply('```json\n{"proposals":[{"id":"a"}]}\n```')).toHaveLength(1)
  })
})

describe("applying proposals and formatting", () => {
  test("applyImproveProposal is safe, preserves existing content/rules, and is idempotent across all kinds", () => {
    const fakeHome = mkdtempSync(path.join(os.tmpdir(), "mi-improve-home-"))
    try {
      // 1. AGENTS.md append + idempotency
      const agentsMdProposal = {
        id: "agents-md-failed-cmd-pytest",
        kind: "agents_md" as const,
        scope: "project" as const,
        confidence: "measured" as const,
        title: "Document pytest",
        summary: "Use uv run pytest",
        evidence: ["failed 3 times"],
        targetPath: "AGENTS.md",
        content: "<!-- mi-improve:agents-md-failed-cmd-pytest -->\n## Running `pytest`\n\n- Use `uv run pytest`.\n",
      }
      writeFileSync(path.join(project, "AGENTS.md"), "# Existing Guide\n\nKeep this.\n")
      expect(applyImproveProposal(agentsMdProposal, project)).toEqual({ path: path.join(project, "AGENTS.md"), action: "updated" })
      const afterFirst = readFileSync(path.join(project, "AGENTS.md"), "utf8")
      expect(afterFirst).toContain("# Existing Guide")
      expect(afterFirst).toContain("Use `uv run pytest`")
      expect(applyImproveProposal(agentsMdProposal, project)).toEqual({ path: path.join(project, "AGENTS.md"), action: "unchanged" })
      expect(readFileSync(path.join(project, "AGENTS.md"), "utf8")).toBe(afterFirst)

      // 2. Permission merge preserves existing rules + idempotency
      const permDir = path.join(project, ".mi")
      const permFile = path.join(permDir, "permissions.json")
      applyImproveProposal(
        {
          id: "perm-allow-git-status",
          kind: "permission",
          scope: "project",
          confidence: "measured",
          title: "Allow git status",
          summary: "Allow git status",
          evidence: [],
          targetPath: ".mi/permissions.json",
          content: JSON.stringify({ shell: { "git status*": "allow" } }),
        },
        project,
      )
      const permProposal = {
        id: "perm-allow-bun-test",
        kind: "permission" as const,
        scope: "project" as const,
        confidence: "measured" as const,
        title: "Allow bun test",
        summary: "Allow bun test",
        evidence: [],
        targetPath: ".mi/permissions.json",
        content: JSON.stringify({ shell: { "bun test*": "allow" } }),
      }
      expect(applyImproveProposal(permProposal, project)).toEqual({ path: permFile, action: "updated" })
      const mergedRules = parseRules(JSON.parse(readFileSync(permFile, "utf8"))).rules
      expect(mergedRules).toEqual([
        { action: "shell", resource: "git status*", effect: "allow" },
        { action: "shell", resource: "bun test*", effect: "allow" },
      ])
      expect(applyImproveProposal(permProposal, project)).toEqual({ path: permFile, action: "unchanged" })

      // 3. Developer scope `~/` permission merges wrapped inside config.json
      const devPerm = {
        ...permProposal,
        scope: "developer" as const,
        targetPath: "~/.config/mi/config.json",
      }
      const devRes = applyImproveProposal(devPerm, project, { homeDir: fakeHome })
      expect(devRes).toEqual({ path: path.join(fakeHome, ".config/mi/config.json"), action: "created" })
      expect(JSON.parse(readFileSync(devRes.path, "utf8"))).toEqual({ permissions: { shell: { "bun test*": "allow" } } })
      expect(applyImproveProposal(devPerm, project, { homeDir: fakeHome }).action).toBe("unchanged")

      // 4. Skill creation + idempotency (project & developer cross-harness paths)
      const skillProposal = {
        id: "skill-repeat-migrate",
        kind: "skill" as const,
        scope: "project" as const,
        confidence: "measured" as const,
        title: "Extract migrate skill",
        summary: "Reusable skill",
        evidence: [],
        targetPath: ".agents/skills/migrate/SKILL.md",
        content: "---\nname: migrate\ndescription: Run migrations\n---\n\n# Migrate\n",
      }
      expect(applyImproveProposal(skillProposal, project).action).toBe("created")
      expect(existsSync(path.join(project, ".agents/skills/migrate/SKILL.md"))).toBe(true)
      expect(applyImproveProposal(skillProposal, project).action).toBe("unchanged")

      const devSkill = {
        ...skillProposal,
        scope: "developer" as const,
        targetPath: "~/.agents/skills/migrate/SKILL.md",
      }
      const devSkillRes = applyImproveProposal(devSkill, project, { homeDir: fakeHome })
      expect(devSkillRes).toEqual({ path: path.join(fakeHome, ".agents/skills/migrate/SKILL.md"), action: "created" })
      expect(applyImproveProposal(devSkill, project, { homeDir: fakeHome }).action).toBe("unchanged")

      // 5. Path traversal is refused
      expect(() =>
        applyImproveProposal({ ...skillProposal, targetPath: "../outside.md" }, project),
      ).toThrow("escapes base directory")
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })

  test("readImprove handles missing DB and formatImproveReport renders text and markdown cleanly", async () => {
    store.close()
    store = new Store(path.join(root, "mi.db"))
    const empty = await readImprove(path.join(root, "missing"))
    expect(empty.sessionsAnalyzed).toBe(0)
    expect(empty.proposals).toEqual([])
    expect(formatImproveReport(empty, "text")).toContain("No recurring high-signal improvements found")

    // Populate a permission proposal and format both text and markdown
    for (const i of [1, 2, 3]) {
      saveSession({ id: `fmt-${i}` }, [
        user(`fu${i}`, "check", i * 10_000),
        assistant(i * 10_001, { tools: [approvedBash("bun test")] }),
      ])
    }
    const report = await readImprove(root, { directory: project, checkDiffKept: false })
    const text = formatImproveReport(report, "text")
    const md = formatImproveReport(report, "md")
    expect(text).toContain("PROPOSALS (1)")
    expect(text).toContain("[perm-allow-bun-test]")
    expect(text).toContain("mi improve --apply <id>")
    expect(md).toContain("# Mi improve:")
    expect(md).toContain("### Allow `bun test` without prompting (`perm-allow-bun-test`)")
    expect(md).toContain("```json")
  })

  test("isBotComment detects common bot logins", () => {
    expect(isBotComment({ author: "dependabot[bot]" })).toBe(true)
    expect(isBotComment({ author: "release-bot" })).toBe(true)
    expect(isBotComment({ author: "coderabbitai" })).toBe(true)
    expect(isBotComment({ author: "alice", isBot: true })).toBe(true)
    expect(isBotComment({ author: "alice" })).toBe(false)
  })

  test("extractStreamingProposalTitles extracts completed titles from partial JSON streams", () => {
    const partial = `{"proposals": [{"id": "a", "title": "Use \\"bun test\\" by default", "summary": "x"}, {"id": "b", "title": "Allow git status"}, {"id": "c", "title": "Unfinished`
    expect(extractStreamingProposalTitles(partial)).toEqual([
      'Use "bun test" by default',
      "Allow git status",
    ])
  })

  test("analyzeImprove reports progress phases and respects cancellation signal", async () => {
    for (const i of [1, 2, 3]) {
      saveSession({ id: `prog-${i}` }, [
        user(`pu${i}`, "check", i * 10_000),
        assistant(i * 10_001, { tools: [approvedBash("bun test")] }),
      ])
    }

    const phases: string[] = []
    const controller = new AbortController()
    const synthesizer: ImproveSynthesizer = async ({ signal }) => {
      expect(signal).toBe(controller.signal)
      controller.abort()
      throw new Error("aborted")
    }

    await expect(
      analyzeImprove(store, {
        directory: project,
        checkDiffKept: false,
        synthesizer,
        signal: controller.signal,
        onProgress: (event) => phases.push(event.phase),
      }),
    ).rejects.toBeInstanceOf(ImproveCancelledError)

    expect(phases).toEqual(["mining", "context"])
  })

  test("Core.runImprove streams live progress events and supports cancellation via cancelImprove", async () => {
    const fake = new FakeDriver("fake", "Fake")
    const other = new FakeDriver("other", "Other")
    const configPath = path.join(root, "config.json")
    const core = new Core({
      dataDir: root,
      configFile: configPath,
      log: () => {},
      drivers: [fake, other],
      flushMs: 0,
    })
    try {
      await core.checkHarness("fake")
      await core.checkHarness("other")
      const now = Date.now()
      // Seed 3 sessions with an approved command so deterministic mining produces signal.
      for (const i of [1, 2, 3]) {
        const ts = now - (4 - i) * 60_000
        const record: SessionRecord = {
          id: `core-imp-${i}`,
          directory: project,
          project,
          title: `s-${i}`,
          named: true,
          harness: "fake",
          model: "m1",
          agent: "build",
          mode: "ask",
          created: ts,
          updated: ts + 100,
          approved: [],
          natives: [],
          tokens: ZERO_TOKENS,
          cost: 0,
        }
        core.store.saveSessionAndMessages(
          record,
          [
            user(`cu${i}`, "run tests", ts),
            assistant(ts + 10, { tools: [approvedBash("cargo nextest")] }),
          ],
          0,
          false,
        )
      }

      const progress: ImproveProgressEvent[] = []
      const unsub = core.subscribe((events) => {
        for (const event of events) {
          if (event.type === "mi.improve.progress") {
            progress.push(event.data as unknown as ImproveProgressEvent)
          }
        }
      })

      // 1. Live streaming synthesis emits phases, reasoning, detected titles, tokens, and done
      const runPromise = core.runImprove({
        runId: "run_live",
        directory: project,
        baseDir: project,
        synthesize: true,
        writer: "fake/m1",
      })
      for (let i = 0; i < 50 && !fake.last; i++) await settle()
      const { host } = fake.last
      host.emit({ type: "turn.started" })
      host.emit({ type: "reasoning.delta", id: "r1", delta: "Analyzing test command retries..." })
      host.emit({ type: "reasoning.done", id: "r1", text: "Analyzing test command retries..." })
      host.emit({
        type: "usage",
        context: { input: 500, output: 120, reasoning: 40, cache: { read: 0, write: 0 } },
      })
      const replyJson = JSON.stringify({
        proposals: [
          {
            id: "doc-bun-test",
            kind: "agents_md",
            confidence: "measured",
            title: "Document bun test in AGENTS.md",
            summary: "Run bun test instead of vitest",
            evidence: ["Approved bun test 3 times"],
            targetPath: "AGENTS.md",
            content: "<!-- mi-improve:doc-bun-test -->\nRun `bun test`.\n",
          },
        ],
      })
      host.emit({ type: "text.delta", id: "t1", delta: replyJson })
      host.emit({ type: "text.done", id: "t1", text: replyJson })
      host.emit({ type: "turn.completed", outcome: "succeeded" })

      const res = await runPromise
      expect(res.report.mode).toBe("hybrid")
      expect(res.report.proposals.some((p) => p.title === "Document bun test in AGENTS.md")).toBe(true)

      const phases = progress.filter((p) => p.runId === "run_live").map((p) => p.phase)
      expect(phases).toContain("mining")
      expect(phases).toContain("context")
      expect(phases).toContain("starting")
      expect(phases).toContain("thinking")
      expect(phases).toContain("streaming")
      expect(phases).toContain("validating")
      expect(phases).toContain("done")
      expect(progress.some((p) => p.reasoning?.includes("Analyzing test command retries"))).toBe(true)
      expect(progress.some((p) => p.detectedTitles?.includes("Document bun test in AGENTS.md"))).toBe(true)
      expect(progress.some((p) => p.tokens?.input === 500 && p.tokens?.output === 120)).toBe(true)

      // 2. Cancelling an in-flight run aborts the utility turn and emits `cancelled`
      const cancelPromise = core.runImprove({
        runId: "run_cancel",
        directory: project,
        baseDir: project,
        synthesize: true,
        writer: "fake/m1",
      })
      await settle()
      expect(core.cancelImprove("run_cancel")).toEqual({ cancelled: true })
      await expect(cancelPromise).rejects.toBeInstanceOf(ImproveCancelledError)
      expect(progress.some((p) => p.runId === "run_cancel" && p.phase === "cancelled")).toBe(true)
      expect(core.cancelImprove("run_cancel")).toEqual({ cancelled: false })

      // 3. `core.runImprove({ synthesize: true })` reads top-level `writer` from config.json
      writeFileSync(configPath, JSON.stringify({ writer: "other/m1" }))
      const configuredRun = core.runImprove({
        directory: project,
        baseDir: project,
        synthesize: true,
      })
      for (let i = 0; i < 50 && !other.last; i++) await settle()
      expect(other.last).toBeDefined()
      other.last.host.emit({ type: "text.done", id: "t2", text: replyJson })
      other.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
      const configuredRes = await configuredRun
      expect(configuredRes.report.synthesizedBy).toEqual({ harness: "other", model: "m1" })

      unsub()
    } finally {
      await core.close()
    }
  })

  test("loadExistingPermissionRules honors MI_HOME and XDG_CONFIG_HOME when filtering already-applied proposals", async () => {
    for (const i of [1, 2, 3]) {
      saveSession({ id: `env-perm-${i}` }, [
        user(`ep${i}`, "run tests", i * 10_000),
        assistant(i * 10_001, { tools: [approvedBash("bun test")] }),
      ])
    }

    const prevMiHome = process.env.MI_HOME
    const prevXdgConfig = process.env.XDG_CONFIG_HOME
    const miHomeDir = mkdtempSync(path.join(os.tmpdir(), "mi-improve-mihome-"))
    const xdgConfigDir = mkdtempSync(path.join(os.tmpdir(), "mi-improve-xdg-"))
    try {
      // 1. MI_HOME/config/config.json with matching permission rule hides the proposal.
      const miConfigDir = path.join(miHomeDir, "config")
      mkdirSync(miConfigDir, { recursive: true })
      writeFileSync(path.join(miConfigDir, "config.json"), JSON.stringify({ permissions: { shell: { "bun test*": "allow" } } }))
      process.env.MI_HOME = miHomeDir

      const withMiHome = await analyzeImprove(store, { directory: project, checkDiffKept: false })
      expect(withMiHome.proposals.some((p) => p.id === "perm-allow-bun-test")).toBe(false)
      expect(withMiHome.skippedApplied).toBeGreaterThanOrEqual(1)

      // 2. XDG_CONFIG_HOME/mi/config.json with matching permission rule also hides the proposal when MI_HOME is unset.
      delete process.env.MI_HOME
      const xdgMiDir = path.join(xdgConfigDir, "mi")
      mkdirSync(xdgMiDir, { recursive: true })
      writeFileSync(path.join(xdgMiDir, "config.json"), JSON.stringify({ permissions: { shell: { "bun test*": "allow" } } }))
      process.env.XDG_CONFIG_HOME = xdgConfigDir

      const withXdg = await analyzeImprove(store, { directory: project, checkDiffKept: false })
      expect(withXdg.proposals.some((p) => p.id === "perm-allow-bun-test")).toBe(false)
      expect(withXdg.skippedApplied).toBeGreaterThanOrEqual(1)
    } finally {
      if (prevMiHome === undefined) delete process.env.MI_HOME
      else process.env.MI_HOME = prevMiHome
      if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prevXdgConfig
      rmSync(miHomeDir, { recursive: true, force: true })
      rmSync(xdgConfigDir, { recursive: true, force: true })
    }
  })

  test("deduplicates identical steering bullets in agents-md-steering-patterns proposal", async () => {
    for (const i of [1, 2, 3, 4]) {
      saveSession({ id: `dup-steer-${i}` }, [
        user(`du${i}`, "run tests", i * 10_000),
        assistant(i * 10_001, { tools: [] }),
        user(`dc${i}`, "No, don't use npm here — use bun test instead", i * 10_000 + 2_000),
        assistant(i * 10_001 + 2_000, { tools: [] }),
      ])
    }

    const report = await analyzeImprove(store, { directory: project, checkDiffKept: false })
    const steering = report.proposals.find((p) => p.id === "agents-md-steering-patterns")
    expect(steering).toBeDefined()
    const bullets = steering!.content.split("\n").filter((line) => line.startsWith("- "))
    expect(bullets).toEqual(["- No, don't use npm here — use bun test instead"])
  })

  test("excludes normal no-match exit code 1 from rg/grep while still mining real exit code 2+ errors", async () => {
    for (const i of [1, 2, 3]) {
      saveSession({ id: `rg-nomatch-${i}` }, [
        user(`rgu${i}`, "search codebase", i * 10_000),
        assistant(i * 10_001, {
          tools: [
            failedBash("rg nonexistentSymbol src/", "Exit code 1"),
            failedBash("grep -rn missingToken packages/", "Command exited with code 1"),
            failedBash("cd packages && rg anotherMiss", "exit status 1"),
          ],
        }),
      ])
    }

    const noMatchReport = await analyzeImprove(store, { directory: project, checkDiffKept: false })
    expect(noMatchReport.proposals.some((p) => p.id === "agents-md-failed-cmd-rg")).toBe(false)
    expect(noMatchReport.proposals.some((p) => p.id === "agents-md-failed-cmd-grep")).toBe(false)

    // Exit code 2 (actual rg error such as invalid flag / bad regex) MUST still be mined.
    for (const i of [1, 2, 3]) {
      saveSession({ id: `rg-err2-${i}` }, [
        user(`rge${i}`, "bad regex search", 100_000 + i * 10_000),
        assistant(100_001 + i * 10_000, {
          tools: [failedBash("rg --bogus-flag pattern src/", "Exit code 2")],
        }),
      ])
    }

    const realErrReport = await analyzeImprove(store, { directory: project, checkDiffKept: false })
    expect(realErrReport.proposals.some((p) => p.id === "agents-md-failed-cmd-rg")).toBe(true)
  })
})
