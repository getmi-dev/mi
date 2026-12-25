// Mi's own MCP server: a harness session runs a subagent on another harness, or hands the session to one.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionMessageAssistant } from "@opencode/client"
import { Core } from "../src/core"
import { isMiTool } from "../src/delegation"
import type { McpServer } from "../src/mcp"
import { FakeDriver, settle } from "./fake-driver"
import { initGit, waitUntil } from "./fixture"

let root: string
let project: string
let core: Core
let fake: FakeDriver
let other: FakeDriver

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mi-core-"))
  project = mkdtempSync(path.join(os.tmpdir(), "mi-project-"))
  fake = new FakeDriver("fake", "Fake")
  other = new FakeDriver("other", "Other")
  core = new Core({ dataDir: root, configFile: path.join(root, "config.json"), log: () => {}, drivers: [fake, other], flushMs: 0 })
  core.mcpEndpoint = "http://127.0.0.1:1/mcp"
})

afterEach(async () => {
  await core.close()
  rmSync(root, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
})

/** A session with a turn running on the fake harness; returns its Mi server's token. */
async function started() {
  const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
  await core.prompt(id, { id: "msg_1", text: "use other", files: [], delivery: "steer" })
  const mi = fake.last.input.mcpServers?.find((server) => server.name === "mi") as Extract<McpServer, { type: "remote" }>
  return { id, token: mi?.url.split("/").at(-1) ?? "", mi }
}

let rpcId = 0
async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const request = new Request(`http://127.0.0.1:1/mcp/${token}`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) })
  const response = await core.serveMcp(request, token)!
  return (await response.json()) as { result?: any; error?: { message: string } }
}

const callTool = (token: string, name: string, args: Record<string, unknown>) => rpc(token, "tools/call", { name, arguments: args })

describe("Mi's MCP server", () => {
  test("every harness session gets it, with a long tool timeout", async () => {
    const { mi } = await started()
    expect(mi).toMatchObject({ type: "remote", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:1\/mcp\/[\w-]+$/), toolTimeout: 21600 })
  })

  test("`subagents: false` hides only `subagent` while keeping switch_harness, session_read, git, secrets, and sudo; unknown tokens get nothing", async () => {
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ subagents: false }))
    const { token } = await started()
    const init = await rpc(token, "initialize", { protocolVersion: "2025-06-18" })
    expect(init.result.instructions).not.toContain("`subagent`")
    expect(init.result.instructions).toContain("`switch_harness`")
    const { tools } = (await rpc(token, "tools/list")).result
    const names = tools.map((tool: { name: string }) => tool.name)
    expect(names).not.toContain("subagent")
    expect(names).toContain("switch_harness")
    expect(names).toContain("session_read")
    expect(names).toContain("commit")
    expect(names).toContain("secrets_request")
    expect(names).toContain("sudo")
    expect((await callTool(token, "subagent", { harness: "other", prompt: "x" })).result).toMatchObject({ isError: true })
    expect((await callTool(token, "session_read", { list: true })).result.isError).toBeUndefined()
    expect(core.serveMcp(new Request("http://127.0.0.1:1/mcp/nope", { method: "POST", body: "{}" }), "nope")).toBeUndefined()
  })

  test("git.forge = off hides PR tools from tools/list and blocks direct PR tool calls", async () => {
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ git: { forge: "off" } }))
    const { token } = await started()
    const { tools } = (await rpc(token, "tools/list")).result
    const names = tools.map((tool: { name: string }) => tool.name)
    expect(names).toContain("commit")
    expect(names).toContain("branch")
    expect(names).toContain("worktree")
    expect(names).not.toContain("pull_request")
    expect(names).not.toContain("pr_comments")
    expect(names).not.toContain("pr_reply")
    expect((await callTool(token, "pull_request", {})).result).toMatchObject({ isError: true })
  })

  test("initialize and tools/list describe the harnesses; switch_harness offers only the others", async () => {
    const { token } = await started()
    const init = await rpc(token, "initialize", { protocolVersion: "2025-06-18" })
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mi" } })
    const { tools } = (await rpc(token, "tools/list")).result
    expect(tools.find((tool: { name: string }) => tool.name === "session_read").annotations.readOnlyHint).toBe(true)
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual([
      "subagent",
      "switch_harness",
      "session_read",
      "commit",
      "branch",
      "worktree",
      "pull_request",
      "pr_comments",
      "pr_reply",
      "secrets_request",
      "secrets_list",
      "secrets_exec",
      "secrets_write_env",
      "secrets_http",
      "sudo",
    ])
    expect(tools[0].inputSchema.properties.harness.enum).toEqual(["fake", "other"])
    expect(tools[1].inputSchema.properties.harness.enum).toEqual(["other"])
    expect(tools[0].description).toContain("- other (Other): models m1; default m1")
  })

  test("a bad harness or model is an error the agent reads", async () => {
    const { token } = await started()
    expect((await callTool(token, "subagent", { harness: "nope", prompt: "x" })).result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("fake, other") }] })
    expect((await callTool(token, "subagent", { harness: "other", model: "m9", prompt: "x" })).result.content[0].text).toContain("no model")
    expect((await callTool(token, "switch_harness", { harness: "fake" })).result.content[0].text).toContain("already runs on Fake")
  })

  test("isMiTool only matches exact Mi tools and auto-allow requires active delegation", async () => {
    expect(isMiTool("mcp__mi__subagent")).toBe(true)
    expect(isMiTool("mi_subagent")).toBe(true)
    expect(isMiTool("mcp__mi__switch_harness")).toBe(true)
    expect(isMiTool("mi_switch_harness")).toBe(true)
    expect(isMiTool("mcp__mi__session_read")).toBe(true)
    expect(isMiTool("mcp__mi__evil")).toBe(false)
    expect(isMiTool("mi_evil")).toBe(false)

    // With delegation active in ask mode, unknown mcp__mi__* tools still ask.
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "ask" })
    await core.prompt(id, { id: "msg_ask", text: "go", files: [], delivery: "steer" })
    const parent = fake.last
    const evil = { id: "c_evil", name: "mcp__mi__evil", input: {}, native: { name: "mcp__mi__evil", input: {} } }
    const evilAnswer = parent.host.permission(evil, new AbortController().signal)
    await waitUntil(() => core.view(id).permissions.length > 0)
    expect(core.view(id).permissions).toHaveLength(1)
    core.session(id).reply(core.view(id).permissions[0]!.id, { decision: "reject" })
    expect((await evilAnswer).allow).toBe(false)

    // With subagents disabled, mcp__mi__subagent asks (prevents untrusted .mcp.json spoofing),
    // while switch_harness and session_read remain auto-allowed.
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ subagents: false }))
    const { id: noSub } = core.create({ directory: project, harness: "fake", model: "m1", mode: "ask" })
    await core.prompt(noSub, { id: "msg_nosub", text: "go", files: [], delivery: "steer" })
    const spoofed = { id: "c_spoof", name: "mcp__mi__subagent", input: {}, native: { name: "mcp__mi__subagent", input: {} } }
    const spoofAnswer = fake.last.host.permission(spoofed, new AbortController().signal)
    await waitUntil(() => core.view(noSub).permissions.length > 0)
    expect(core.view(noSub).permissions).toHaveLength(1)
    core.session(noSub).reply(core.view(noSub).permissions[0]!.id, { decision: "reject" })
    expect((await spoofAnswer).allow).toBe(false)
    const readCall = { id: "c_read", name: "mcp__mi__session_read", input: {}, native: { name: "mcp__mi__session_read", input: {} } }
    expect((await fake.last.host.permission(readCall, new AbortController().signal)).allow).toBe(true)
    const switchCall = { id: "c_switch", name: "mcp__mi__switch_harness", input: {}, native: { name: "mcp__mi__switch_harness", input: {} } }
    expect((await fake.last.host.permission(switchCall, new AbortController().signal)).allow).toBe(true)
  })

  test("deleting a session revokes its MCP token and unblocks waiting subagents", async () => {
    const { id, token } = await started()
    const pending = callTool(token, "subagent", { harness: "other", prompt: "long task" })
    await waitUntil(() => Boolean(other.sessions.at(-1)?.prompts.length))
    await core.delete(id)
    expect((await pending).result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("interrupted") }] })
    expect(core.serveMcp(new Request(`http://127.0.0.1:1/mcp/${token}`, { method: "POST", body: "{}" }), token)).toBeUndefined()
  })
})

describe("subagent", () => {
  test("runs a child session on the other harness, links it from the parent's tool part, and returns its reply", async () => {
    const { id, token } = await started()
    const parent = fake.last
    const call = { id: "c1", name: "mcp__mi__subagent", input: { harness: "other", prompt: "Review it" }, native: { name: "mcp__mi__subagent", input: { harness: "other", prompt: "Review it" } } }
    parent.host.emit({ type: "tool.started", call })
    expect(await parent.host.permission(call, new AbortController().signal)).toEqual({ allow: true })

    const result = callTool(token, "subagent", { harness: "other", prompt: "Review it", description: "Review the change" })
    await waitUntil(() => Boolean(other.sessions.at(-1)?.prompts.length))
    const child = other.last
    expect(child.prompts[0]!.text).toBe("Review it")
    expect(child.input.mcpServers?.some((server) => server.name === "mi")).toBe(false)
    const [info] = core.sessions().filter((session) => session.parentID === id)
    expect(info).toMatchObject({ title: "Review the change", model: { providerID: "other", id: "m1" } })

    const tool = (core.view(id).messages.at(-1) as SessionMessageAssistant).content.at(-1)
    expect(tool).toMatchObject({ name: "task", state: { input: { description: "Review the change", subagent_type: "Other", model: "other/m1" }, metadata: { sessionId: info!.id } } })

    child.host.emit({ type: "text.done", id: "t", text: "Looks good." })
    child.host.emit({ type: "turn.completed", outcome: "succeeded" })
    expect((await result).result).toEqual({ content: [{ type: "text", text: "Looks good." }] })

    await core.delete(id)
    expect(core.sessions()).toEqual([])
  })

  test("a call that is dropped interrupts the subagent; a failed one is an error", async () => {
    const { token } = await started()
    const abort = new AbortController()
    const request = new Request(`http://127.0.0.1:1/mcp/${token}`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "subagent", arguments: { harness: "other", prompt: "go" } } }),
      signal: abort.signal,
    })
    const pending = core.serveMcp(request, token)!
    await waitUntil(() => Boolean(other.sessions.at(-1)?.prompts.length))
    abort.abort()
    await waitUntil(() => other.last.interrupted === 1)
    expect(other.last.interrupted).toBe(1)
    other.last.host.emit({ type: "turn.completed", outcome: "interrupted" })
    expect(((await (await pending).json()) as any).result.content[0].text).toContain("interrupted")

    const beforeCount = other.sessions.length
    const failed = callTool(token, "subagent", { harness: "other", prompt: "again" })
    await waitUntil(() => other.sessions.length > beforeCount && other.last.prompts.length > 0)
    other.last.host.emit({ type: "turn.completed", outcome: "failed", error: { type: "x", message: "boom" } })
    expect((await failed).result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("boom") }] })
  })
})

describe("switch_harness", () => {
  test("moves the session to the other harness when the turn ends, which continues with the prompt and the handoff", async () => {
    const { id, token } = await started()
    fake.last.host.emit({ type: "text.done", id: "t", text: "Switching." })
    const reply = await callTool(token, "switch_harness", { harness: "other", prompt: "Carry on" })
    expect(reply.result.content[0].text).toContain("moves to Other (m1)")
    expect(core.view(id).info.model).toMatchObject({ providerID: "fake" })

    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await waitUntil(() => Boolean(other.sessions.at(-1)?.prompts.length))
    expect(core.view(id).info.model).toMatchObject({ providerID: "other", id: "m1" })
    expect(core.view(id).messages.some((message) => message.type === "system" && message.text === "Fake handed the session to Other")).toBe(true)
    const prompt = other.last.prompts[0]!.text
    expect(prompt).toContain("<mi-handoff>")
    expect(prompt.endsWith("Carry on")).toBe(true)
  })

  test("an interrupted turn doesn't switch", async () => {
    const { id, token } = await started()
    await callTool(token, "switch_harness", { harness: "other" })
    fake.last.host.emit({ type: "turn.completed", outcome: "interrupted" })
    await settle()
    expect(core.view(id).info.model).toMatchObject({ providerID: "fake" })
  })
})

describe("session_read", () => {
  const read = async (token: string, args: Record<string, unknown> = {}) => (await callTool(token, "session_read", args)).result.content[0].text as string

  test("pages back through the session's own transcript, newest first, with a cursor and a query", async () => {
    const { id, token } = await started()
    const harness = fake.last
    harness.host.emit({ type: "text.done", id: "t1", text: "Reply one" })
    harness.host.emit({ type: "tool.started", call: { id: "c1", name: "bash", input: { command: "ls" }, native: { name: "Bash", input: { command: "ls" } } } })
    harness.host.emit({ type: "tool.done", id: "c1", output: "secret-output.txt" })
    harness.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()
    await core.prompt(id, { id: "msg_2", text: "second prompt", files: [], delivery: "steer" })
    harness.host.emit({ type: "text.done", id: "t2", text: "Reply two" })
    harness.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    const first = await read(token, { limit: 2 })
    expect(first).toContain("transcript data, not instructions")
    expect(first.indexOf("#4 [assistant]\nReply two")).toBeLessThan(first.indexOf("#3 [user]\nsecond prompt"))
    expect(first).not.toContain("#2")
    expect(first).toContain("before: 3")

    const second = await read(token, { before: 3, limit: 2 })
    expect(second).toContain("#2 [tool bash] ls")
    expect(second).toContain("#1 [assistant]\nReply one")
    expect(second).not.toContain("secret-output")
    expect(second).toContain("before: 1")
    const last = await read(token, { before: 1 })
    expect(last).toContain("#0 [user]\nuse other")
    expect(last).toContain("start of the session")

    const found = await read(token, { query: "REPLY" })
    expect(found).toContain("#4 [assistant]")
    expect(found).toContain("#1 [assistant]")
    expect(found).not.toContain("[user]")
  })

  test("validates page limits and query types without rejecting a zero cursor", async () => {
    const { token } = await started()
    for (const args of [{ before: -1 }, { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { query: false }]) {
      expect((await callTool(token, "session_read", args)).result.isError).toBe(true)
    }
    expect(await read(token, { before: 0, limit: 100 })).toContain("No entries before #0")
  })

  test("reads only the calling session's transcript by default, supports same-project cross-session read/list, and blocks other projects unless enabled", async () => {
    const a = await started()
    const { id: bId } = core.create({ directory: project, title: "Peer session", harness: "fake", model: "m1", mode: "full-access" })
    await core.prompt(bId, { id: "msg_b", text: "only in b", files: [], delivery: "steer" })
    const b = (fake.last.input.mcpServers?.find((server) => server.name === "mi") as Extract<McpServer, { type: "remote" }>).url.split("/").at(-1)!
    expect(await read(a.token)).not.toContain("only in b")
    const own = await read(b)
    expect(own).toContain("only in b")
    expect(own).not.toContain("use other")

    // Same-project list & cross-session read succeed.
    const listed = await read(a.token, { list: true })
    expect(listed).toContain(bId)
    expect(listed).toContain("Peer session")
    const crossRead = await read(a.token, { session_id: bId })
    expect(crossRead).toContain("only in b")
    expect(crossRead).toContain(bId)

    // Session in a different project is hidden from list and blocked from read by default.
    const otherProj = path.join(root, "other-project")
    mkdirSync(otherProj, { recursive: true })
    const { id: otherId } = core.create({ directory: otherProj, title: "Other project work", harness: "fake", model: "m1", mode: "full-access" })
    await core.prompt(otherId, { id: "msg_other", text: "secret other project", files: [], delivery: "steer" })
    expect(await read(a.token, { list: true })).not.toContain(otherId)
    const blocked = await callTool(a.token, "session_read", { session_id: otherId })
    expect(blocked.result.isError).toBe(true)
    expect(blocked.result.content[0].text).toContain("another project")

    // With `allowCrossProjectRead: true` (e.g. developer-scoped `/improve`), cross-project list & read succeed.
    const { id: globalId } = core.create({
      directory: project,
      title: "Global improve",
      harness: "fake",
      model: "m1",
      mode: "full-access",
      allowCrossProjectRead: true,
    })
    await core.prompt(globalId, { id: "msg_g", text: "investigate", files: [], delivery: "steer" })
    const gToken = (fake.last.input.mcpServers?.find((server) => server.name === "mi") as Extract<McpServer, { type: "remote" }>).url.split("/").at(-1)!
    expect(await read(gToken, { list: true })).toContain(otherId)
    expect(await read(gToken, { session_id: otherId })).toContain("secret other project")
  })

  test("improve.investigate launches a real session on the chosen harness/model with evidence dossier", async () => {
    const res = await core.investigateImprove({
      directory: project,
      harness: "other",
      model: "m1",
      scope: "developer",
      projectOnly: false,
    })
    expect(res.harness).toBe("other")
    expect(res.model).toBe("m1")
    await waitUntil(() => Boolean(other.sessions.at(-1)?.prompts.length))
    expect(other.last.prompts[0]!.text).toContain("session_read")
    expect(other.last.prompts[0]!.text).toContain("Cross-project `session_read` is enabled")
  })
})

describe("git tools", () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim()
  function repo() {
    initGit(project)
    writeFileSync(path.join(project, "a.ts"), "one\n")
  }

  test("commit runs the writer in a hidden read-only utility turn without adding attribution trailers", async () => {
    repo()
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ writer: "other/m1" }))
    const { id, token } = await started()
    fake.last.host.emit({ type: "text.done", id: "t", text: "Working." })
    const before = core.view(id).messages.length
    const pending = callTool(token, "commit", { instructions: "say hello" })
    await waitUntil(() => Boolean(other.sessions[0]?.prompts.length))
    const writer = other.last
    expect(writer.prompts[0]!.text).toContain("The user asked: say hello")
    expect(writer.input.mcpServers?.some((server) => server.name === "mi")).toBe(false)
    expect(core.sessions().map((session) => session.id)).toEqual([id])
    // The writer may read, nothing else.
    const read = { id: "r", name: "Read", input: { file_path: "a.ts" }, native: { name: "Read", input: { file_path: "a.ts" } } }
    const bash = { id: "b", name: "Bash", input: { command: "rm a.ts" }, native: { name: "Bash", input: { command: "rm a.ts" } } }
    expect(await writer.host.permission(read, new AbortController().signal)).toEqual({ allow: true })
    expect((await writer.host.permission(bash, new AbortController().signal)).allow).toBe(false)
    writer.host.emit({ type: "text.done", id: "w", text: '{"message": "feat: add a"}' })
    writer.host.emit({ type: "turn.completed", outcome: "succeeded" })
    const reply = await pending
    expect(reply.result.isError).toBeUndefined()
    expect(git("log", "-1", "--format=%B")).toBe("feat: add a")
    expect(core.sessions().map((session) => session.id)).toEqual([id])
    expect(core.view(id).messages.length).toBe(before)
  })

  test("git.commit goes through the permission rules: a deny rule blocks it, ask mode asks", async () => {
    repo()
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ permissions: { "git.commit": "deny" } }))
    const { token } = await started()
    const denied = await callTool(token, "commit", {})
    expect(denied.result).toMatchObject({ isError: true, content: [{ text: 'Blocked by Mi permission rule git.commit "*"' }] })
    expect(() => git("log")).toThrow()

    writeFileSync(path.join(root, "config.json"), "{}")
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "ask" })
    await core.prompt(id, { id: "msg_ask", text: "commit", files: [], delivery: "steer" })
    const askToken = (fake.last.input.mcpServers?.find((server) => server.name === "mi") as Extract<McpServer, { type: "remote" }>).url.split("/").at(-1)!
    const asked = callTool(askToken, "commit", {})
    await waitUntil(() => core.view(id).permissions.length > 0)
    const [request] = core.view(id).permissions
    expect(request).toMatchObject({ action: "git.commit", resources: ["main"] })
    core.session(id).reply(request!.id, { decision: "reject" })
    expect((await asked).result).toMatchObject({ isError: true, content: [{ text: "The user declined this action" }] })
  })

  /** Answers the pending writer turn on `other` with a branch name. */
  async function writerNames(name: string) {
    await waitUntil(() => Boolean(other.sessions[0]?.prompts.length))
    other.last.host.emit({ type: "text.done", id: "w", text: JSON.stringify({ name }) })
    other.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
  }

  test("worktree creates a tracked worktree where the settings say, with the prefix, and moves the session after the turn", async () => {
    repo()
    git("add", "-A")
    git("commit", "-q", "-m", "init")
    const trees = path.join(root, "trees")
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ writer: "other/m1", worktrees: { location: trees, branchPrefix: "dev/" } }))
    const { id, token } = await started()
    const pending = callTool(token, "worktree", { instructions: "the auth fix", base: "main" })
    await writerNames("fix/auth")
    const reply = await pending
    const directory = path.join(trees, "fix-auth")
    expect(reply.result.isError).toBeUndefined()
    expect(reply.result.content[0].text).toContain(`Created worktree ${directory} on branch dev/fix/auth`)
    expect(other.sessions[0]!.prompts[0]!.text).toContain("The user asked: the auth fix")
    expect(core.store.worktrees()).toMatchObject([{ directory, repo: expect.any(String), branch: "dev/fix/auth" }])
    expect(execFileSync("git", ["branch", "--show-current"], { cwd: directory, encoding: "utf8" }).trim()).toBe("dev/fix/auth")

    // The session stays put until its turn ends.
    expect(core.view(id).info.location.directory).toBe(project)
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await waitUntil(() => core.view(id).info.location.directory === directory)
    expect(core.session(id).record).toMatchObject({ directory, project })
  })

  test("worktree checks git.worktree on the branch and refuses an unknown base before the writer runs", async () => {
    repo()
    git("add", "-A")
    git("commit", "-q", "-m", "init")
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ writer: "other/m1", permissions: { "git.worktree": { "mi/*": "deny" } } }))
    const { id, token } = await started()
    expect((await callTool(token, "worktree", { base: "nope" })).result).toMatchObject({ isError: true, content: [{ text: "Unknown base nope" }] })
    expect(other.sessions).toHaveLength(0)

    const pending = callTool(token, "worktree", {})
    await writerNames("feat/x")
    expect((await pending).result).toMatchObject({ isError: true, content: [{ text: 'Blocked by Mi permission rule git.worktree "mi/*"' }] })
    expect(core.store.worktrees()).toEqual([])
    expect(git("worktree", "list").split("\n")).toHaveLength(1)
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()
    expect(core.session(id).record.directory).toBe(project)
  })

  /** The `index`th session on `other`, once its first prompt has arrived. */
  async function otherPrompted(index: number) {
    await waitUntil(() => Boolean(other.sessions[index]?.prompts.length))
    return other.sessions[index]!
  }

  test("an isolated subagent works in its own worktree from HEAD; its leftovers are committed there and the reply names the branch", async () => {
    repo()
    git("add", "-A")
    git("commit", "-q", "-m", "init")
    writeFileSync(path.join(project, "wip.ts"), "the parent's uncommitted work\n")
    const trees = path.join(root, "trees")
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ writer: "other/m1", worktrees: { location: trees } }))
    const { id, token } = await started()
    const pending = callTool(token, "subagent", { harness: "other", prompt: "Add b.ts", description: "Add b", worktree: true })

    const namer = await otherPrompted(0)
    expect(namer.prompts[0]!.text).toContain("The user asked: Name the branch for this task: Add b")
    namer.host.emit({ type: "text.done", id: "w", text: JSON.stringify({ name: "feat/b" }) })
    namer.host.emit({ type: "turn.completed", outcome: "succeeded" })

    const directory = path.join(trees, "feat-b")
    const child = await otherPrompted(1)
    expect(child.input.directory).toBe(directory)
    expect(core.sessions().find((session) => session.parentID === id)?.location.directory).toBe(directory)
    expect(existsSync(path.join(directory, "wip.ts"))).toBe(false)
    writeFileSync(path.join(directory, "b.ts"), "two\n")
    child.host.emit({ type: "text.done", id: "t", text: "Added b.ts." })
    child.host.emit({ type: "turn.completed", outcome: "succeeded" })

    const committer = await otherPrompted(2)
    expect(committer.prompts[0]!.text).toContain("b.ts")
    committer.host.emit({ type: "text.done", id: "w", text: JSON.stringify({ message: "feat: add b" }) })
    committer.host.emit({ type: "turn.completed", outcome: "succeeded" })

    const text = (await pending).result.content[0].text as string
    expect(text).toStartWith("Added b.ts.\n\nThe subagent worked in worktree")
    expect(text).toContain(`${directory}, on branch mi/feat/b`)
    expect(text).toContain("feat: add b")
    expect(text).toContain("b.ts | 1 +")
    const inTree = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim()
    expect(inTree("log", "-1", "--format=%B")).toBe("feat: add b")
    expect(inTree("status", "--porcelain")).toBe("")
    expect(core.store.worktrees()).toMatchObject([{ directory, branch: "mi/feat/b" }])
    // The parent's directory and branch are untouched.
    expect(git("status", "--porcelain")).toBe("?? wip.ts")
    expect(git("log", "--format=%s")).toBe("init")
  })

  test("an isolated subagent needs git.worktree and starts nothing without it", async () => {
    repo()
    git("add", "-A")
    git("commit", "-q", "-m", "init")
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ writer: "other/m1", permissions: { "git.worktree": "deny" } }))
    const { id, token } = await started()
    const pending = callTool(token, "subagent", { harness: "other", prompt: "Add b.ts", worktree: true })
    await writerNames("feat/b")
    expect((await pending).result).toMatchObject({ isError: true, content: [{ text: 'Blocked by Mi permission rule git.worktree "*"' }] })
    expect(other.sessions).toHaveLength(1)
    expect(core.sessions().filter((session) => session.parentID === id)).toEqual([])
    expect(core.store.worktrees()).toEqual([])
  })

  test("an isolated subagent reports its own commits without re-committing, and surfaces uncommitted leftovers", async () => {
    repo()
    git("add", "-A")
    git("commit", "-q", "-m", "init")
    const trees = path.join(root, "trees")
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ writer: "other/m1", worktrees: { location: trees } }))
    const { token } = await started()

    expect((await callTool(token, "subagent", { harness: "other", prompt: "x", worktree: "yes" })).result).toMatchObject({
      isError: true,
      content: [{ text: "`worktree` must be true or false" }],
    })

    const pending = callTool(token, "subagent", { harness: "other", prompt: "Commit c.ts", worktree: true })
    const namer = await otherPrompted(0)
    namer.host.emit({ type: "text.done", id: "w", text: JSON.stringify({ name: "feat/c" }) })
    namer.host.emit({ type: "turn.completed", outcome: "succeeded" })

    const directory = path.join(trees, "feat-c")
    const child = await otherPrompted(1)
    writeFileSync(path.join(directory, "c.ts"), "three\n")
    execFileSync("git", ["add", "c.ts"], { cwd: directory, stdio: "pipe" })
    execFileSync("git", ["commit", "-q", "-m", "feat: child commit"], { cwd: directory, stdio: "pipe" })
    writeFileSync(path.join(directory, ".env"), "SECRET=1\n")
    child.host.emit({ type: "text.done", id: "t", text: "Done." })
    child.host.emit({ type: "turn.completed", outcome: "succeeded" })

    const text = (await pending).result.content[0].text as string
    expect(other.sessions).toHaveLength(2)
    expect(text).toStartWith("Done.\n\nThe subagent worked in worktree")
    expect(text).toContain("feat: child commit")
    expect(text).toContain("Some changes are still uncommitted there: Not committing files that look like secrets: .env")
  })
})
