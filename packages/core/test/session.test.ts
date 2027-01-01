// Sessions through a scripted harness: the transcript, permission rules, the prompt queue and steering, handing a
// session to another harness, undo and redo with files, forks and imports.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionMessageAssistant } from "../src/types"
import { Core, type HostEvent } from "../src/core"
import { buildProcessEnv } from "../src/drivers/driver-base"
import { CustomAcpDriver } from "../src/drivers/custom-acp"
import { MI_MCP_PROXY_URL_ENV } from "../src/mcp"
import { MI_MCP_URL_ENV, callMcpTool, formatMcpToolResult, listMcpTools, resolveMcpServers } from "../src/mcp-client"
import { parsePatch } from "../src/patch"
import { makeAcpRuntime, ScriptedAcpAgent } from "./driver-testkit"
import { FakeDriver, settle } from "./fake-driver"
import { waitUntil, writeFakeMcpServer } from "./fixture"

let root: string
let project: string
let core: Core
let fake: FakeDriver
let other: FakeDriver
let events: HostEvent[]

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mi-core-"))
  project = mkdtempSync(path.join(os.tmpdir(), "mi-project-"))
  fake = new FakeDriver("fake", "Fake")
  other = new FakeDriver("other", "Other")
  core = new Core({ dataDir: root, configFile: path.join(root, "config.json"), log: () => {}, drivers: [fake, other], flushMs: 0 })
  events = []
  core.subscribe((batch) => events.push(...batch))
})

afterEach(async () => {
  await core.close()
  rmSync(root, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
})

const create = (mode: "ask" | "accept-edits" | "full-access" = "full-access") =>
  core.create({ directory: project, harness: "fake", model: "m1", mode })

const prompt = (session: string, id: string, text: string, delivery: "steer" | "queue" = "steer") =>
  core.prompt(session, { id, text, files: [], delivery })

const types = () => events.map((event) => event.type)

describe("transcript", () => {
  test("a turn's text, reasoning and tools become an assistant message; the record survives a restart", async () => {
    const dbFile = path.join(root, "mi.db")
    await core.close()
    core = new Core({ dataDir: root, configFile: path.join(root, "config.json"), log: () => {}, drivers: [fake, other], flushMs: 0, dbFile })
    events = []
    core.subscribe((batch) => events.push(...batch))

    const { id } = create()
    await prompt(id, "msg_1", "hello there\nsecond line")
    const harness = fake.last
    harness.named("n-1")
    harness.host.emit({ type: "reasoning.delta", id: "r", delta: "thinking" })
    harness.host.emit({ type: "text.delta", id: "t", delta: "Hi" })
    harness.host.emit({ type: "text.delta", id: "t", delta: "!" })
    harness.host.emit({ type: "tool.started", call: { id: "c1", name: "bash", input: { command: "ls" }, native: { name: "Bash", input: { command: "ls" } } } })
    harness.host.emit({ type: "tool.done", id: "c1", output: "a.txt" })
    harness.host.emit({ type: "turn.completed", outcome: "succeeded", checkpoint: "nm-1" })
    await settle()

    const view = core.view(id)
    expect(view.busy).toBe(false)
    expect(view.info.title).toBe("hello there")
    expect(view.messages.map((message) => message.type)).toEqual(["user", "assistant"])
    const assistant = view.messages[1] as SessionMessageAssistant
    expect(assistant.content.map((part) => part.type)).toEqual(["reasoning", "text", "tool"])
    expect(assistant.content[1]).toMatchObject({ text: "Hi!" })
    expect(assistant.content[2]).toMatchObject({ name: "bash", state: { status: "completed", content: [{ type: "text", text: "a.txt" }] } })
    expect(assistant.finish).toBe("stop")
    expect(types()).toContain("session.text.delta")
    expect(types()).toContain("session.execution.succeeded")

    await core.close()
    const again = new Core({ dataDir: root, configFile: path.join(root, "config.json"), log: () => {}, drivers: [fake, other], flushMs: 0, dbFile })
    expect(again.view(id).messages).toHaveLength(2)
    expect(again.store.session(id)!.natives).toEqual([{ harness: "fake", id: "n-1", seen: 2, checkpoint: "nm-1" }])
    core = again
  })

  test("a failed turn shows its error on the step", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "go")
    fake.last.host.emit({ type: "turn.completed", outcome: "failed", error: { type: "rate_limit", message: "Limit reached" } })
    await settle()
    const assistant = core.view(id).messages.at(-1) as SessionMessageAssistant
    expect(assistant.error).toEqual({ type: "rate_limit", message: "Limit reached" })
    expect(types()).toContain("session.execution.failed")
  })

  test("text and reasoning events emit per-kind ordinals even after tools or prior parts", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "pick stack")
    const harness = fake.last
    harness.host.emit({ type: "tool.started", call: { id: "q1", name: "question", input: {}, native: { name: "ask_question", input: {} } } })
    harness.host.emit({ type: "tool.done", id: "q1", output: "Need more context" })
    harness.host.emit({ type: "reasoning.delta", id: "r1", delta: "Gathering context" })
    harness.host.emit({ type: "reasoning.done", id: "r1", text: "Gathering context" })
    harness.host.emit({ type: "text.delta", id: "t1", delta: "Here is the context." })
    harness.host.emit({ type: "tool.started", call: { id: "q2", name: "question", input: {}, native: { name: "ask_question", input: {} } } })
    await settle()

    // While the turn is still open (e.g. waiting on a follow-up question form), ordinals must already match per-kind indices.
    expect(events.filter((event) => event.type === "session.reasoning.delta").map((event) => event.data.ordinal)).toEqual([0])
    expect(events.filter((event) => event.type === "session.reasoning.ended").map((event) => event.data.ordinal)).toEqual([0])
    expect(events.filter((event) => event.type === "session.text.delta").map((event) => event.data.ordinal)).toEqual([0])

    harness.host.emit({ type: "tool.done", id: "q2", output: "Option A" })
    harness.host.emit({ type: "reasoning.delta", id: "r2", delta: "Proceeding" })
    harness.host.emit({ type: "reasoning.done", id: "r2", text: "Proceeding" })
    harness.host.emit({ type: "text.delta", id: "t2", delta: "Done." })
    harness.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    expect(events.filter((event) => event.type === "session.reasoning.started").map((event) => event.data.ordinal)).toEqual([0, 1])
    expect(events.filter((event) => event.type === "session.text.started").map((event) => event.data.ordinal)).toEqual([0, 1])
    expect(events.filter((event) => event.type === "session.text.ended").map((event) => event.data.ordinal)).toEqual([0, 1])
  })
})

describe("MCP servers", () => {
  test("the servers in config.json's mcp are read when a harness session starts", async () => {
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ mcp: { fs: { type: "local", command: ["fs-server", "/p"] } } }))
    const { id } = create()
    await prompt(id, "msg_1", "hi")
    expect(fake.last.input.mcpServers).toEqual([{ type: "local", name: "fs", command: "fs-server", args: ["/p"], env: {} }])
  })

  test("harnesses.<id>.mcp = 'cli' skips native MCP injection while keeping MI_MCP_URL and /mcp/<token> working", async () => {
    const configFile = path.join(root, "config.json")
    writeFileSync(
      configFile,
      JSON.stringify({
        mcp: {
          fs: { type: "local", command: ["fs-server", "/p"] },
          docs: { type: "remote", url: "http://127.0.0.1:6280/mcp" },
        },
        harnesses: {
          fake: { mcp: "cli" },
        },
      }),
    )
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        const match = /^\/mcp\/([^/]+)$/.exec(url.pathname)
        if (match) {
          const response = core.serveMcp(request, match[1]!)
          if (response) return response
        }
        return new Response("Not found", { status: 404 })
      },
    })
    core.mcpEndpoint = `http://127.0.0.1:${server.port}/mcp`
    try {
      const { id } = create("ask")
      await prompt(id, "msg_1", "hi")
      // Native MCP injection is skipped for `fake`, while MI_MCP_URL stays exported.
      expect(fake.last.input.mcpServers).toEqual([])
      const miUrl = fake.last.input.env?.[MI_MCP_URL_ENV]
      expect(miUrl).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${server.port}/mcp/[\\w-]+$`))

      // `mi mcp` resolution still sees the session `mi` server and all configured servers.
      const resolved = resolveMcpServers({ configFile, env: { [MI_MCP_URL_ENV]: miUrl! } })
      expect(resolved.hasSessionMi).toBe(true)
      expect(resolved.servers.map((s) => s.name)).toEqual(["mi", "fs", "docs"])

      // The served /mcp/<token> endpoint still answers MCP requests over HTTP.
      const miServer = resolved.servers.find((s) => s.name === "mi")!
      const tools = await listMcpTools(miServer)
      expect(tools.map((t) => t.name)).toContain("session_read")

      // Because Mi did not inject its native `mi` server into `fake`, a spoofed `mcp__mi__subagent` call is NOT auto-allowed.
      const spoofed = { id: "m1", name: "mi_subagent", input: { prompt: "x" }, native: { name: "mcp__mi__subagent", input: { prompt: "x" } } }
      fake.last.host.emit({ type: "tool.started", call: spoofed })
      const answer = fake.last.host.permission(spoofed, new AbortController().signal)
      await waitUntil(() => core.view(id).permissions.length === 1)
      core.session(id).reply(core.view(id).permissions[0]!.id, { decision: "reject" })
      expect(await answer).toEqual({ allow: false, message: "The user declined this action" })
      fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
      await settle()

      // Switching to another harness without `mcp: "cli"` restores native MCP injection.
      await core.session(id).setModel({ harness: "other", model: "m1" })
      await prompt(id, "msg_2", "switch")
      expect(other.last.input.mcpServers?.map((s) => s.name)).toEqual(["fs", "docs", "mi"])
      expect(other.last.input.env?.[MI_MCP_URL_ENV]).toBe(miUrl)
      expect(other.last.input.env?.[MI_MCP_PROXY_URL_ENV]).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${server.port}/mcp-proxy/[\\w-]+$`))
    } finally {
      server.stop(true)
    }
  })

  test("MI_MCP_PROXY_URL proxies persistently via serveMcpProxy and cleans up on disable, idle eviction, delete, and close", async () => {
    const script = writeFakeMcpServer(root, "stateful-proxy-mcp.ts")
    const configFile = path.join(root, "config.json")
    const writeConfig = (enabled = true) =>
      writeFileSync(
        configFile,
        JSON.stringify({
          builtinTools: false,
          mcp: { browse: { type: "local", command: [process.execPath, script], ...(enabled ? {} : { enabled: false }) } },
          harnesses: { fake: { mcp: "cli" } },
        }),
      )
    writeConfig(true)

    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const match = /^\/mcp-proxy\/([\w-]+)\/([\w-]+)$/.exec(new URL(request.url).pathname)
        if (match) return core.serveMcpProxy(request, match[1]!, match[2]!) ?? new Response("Not found", { status: 404 })
        return new Response("Not found", { status: 404 })
      },
    })
    core.mcpEndpoint = `http://127.0.0.1:${server.port}/mcp`
    try {
      const s1 = create()
      await prompt(s1.id, "msg_1", "hi")
      // Even with builtinTools: false and mcp: "cli", MI_MCP_PROXY_URL is exported while MI_MCP_URL is omitted.
      expect(fake.last.input.mcpServers).toEqual([])
      expect(fake.last.input.env?.[MI_MCP_URL_ENV]).toBeUndefined()
      const proxyUrl1 = fake.last.input.env?.[MI_MCP_PROXY_URL_ENV]
      expect(proxyUrl1).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${server.port}/mcp-proxy/[\\w-]+$`))

      const browseServer = { type: "local" as const, name: "browse", command: "unused-when-proxied", args: [], env: {} }
      const env1 = { [MI_MCP_PROXY_URL_ENV]: proxyUrl1! }
      const c1 = JSON.parse(formatMcpToolResult(await callMcpTool(browseServer, "set", { key: "k", value: "v" }, undefined, env1))) as { pid: number; calls: number }
      const c2 = JSON.parse(formatMcpToolResult(await callMcpTool(browseServer, "get", { key: "k" }, undefined, env1))) as { pid: number; calls: number; value: string }
      expect(c2).toMatchObject({ pid: c1.pid, calls: 2, value: "v" })
      expect(isAlive(c1.pid)).toBe(true)

      // Unknown server returns HTTP 404 cleanly.
      const unknownRes = await fetch(`${proxyUrl1}/nonexistent`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }),
      })
      expect(unknownRes.status).toBe(404)
      expect(await unknownRes.text()).toContain('Unknown or disabled MCP server "nonexistent"')

      // Disabling a previously pooled server in config.json tears down its running child process.
      writeConfig(false)
      const disabledRes = await fetch(`${proxyUrl1}/browse`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list", params: {} }),
      })
      expect(disabledRes.status).toBe(404)
      await waitUntil(() => !isAlive(c1.pid))
      expect(isAlive(c1.pid)).toBe(false)

      // Re-enable server, spawn again, then verify deleting the session terminates its child and invalidates its token.
      writeConfig(true)
      const c1b = JSON.parse(formatMcpToolResult(await callMcpTool(browseServer, "set", { key: "k", value: "v2" }, undefined, env1))) as { pid: number; calls: number }
      expect(isAlive(c1b.pid)).toBe(true)
      await core.delete(s1.id)
      await waitUntil(() => !isAlive(c1b.pid))
      expect(isAlive(c1b.pid)).toBe(false)
      expect(
        (
          await fetch(`${proxyUrl1}/browse`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }),
          })
        ).status,
      ).toBe(404)

      // Idle eviction (`onIdle`) closes pooled MCP servers and invalidates the evicted session token.
      const sIdle = create()
      await prompt(sIdle.id, "msg_idle", "idle-check")
      const proxyUrlIdle = fake.last.input.env?.[MI_MCP_PROXY_URL_ENV]!
      const cIdle = JSON.parse(
        formatMcpToolResult(await callMcpTool(browseServer, "set", { key: "k", value: "idle" }, undefined, { [MI_MCP_PROXY_URL_ENV]: proxyUrlIdle })),
      ) as { pid: number; calls: number }
      expect(isAlive(cIdle.pid)).toBe(true)
      fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
      await settle()
      expect(await core.session(sIdle.id).evictIdle()).toBe(true)
      await waitUntil(() => !isAlive(cIdle.pid))
      expect(isAlive(cIdle.pid)).toBe(false)
      expect(
        (
          await fetch(`${proxyUrlIdle}/browse`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping" }),
          })
        ).status,
      ).toBe(404)

      // Closing Core terminates pooled MCP child processes for remaining sessions.
      const s2 = create()
      await prompt(s2.id, "msg_2", "second")
      const proxyUrl2 = fake.last.input.env?.[MI_MCP_PROXY_URL_ENV]!
      const c3 = JSON.parse(
        formatMcpToolResult(await callMcpTool(browseServer, "set", { key: "k", value: "close" }, undefined, { [MI_MCP_PROXY_URL_ENV]: proxyUrl2 })),
      ) as { pid: number; calls: number }
      expect(isAlive(c3.pid)).toBe(true)
      await core.close()
      await waitUntil(() => !isAlive(c3.pid))
      expect(isAlive(c3.pid)).toBe(false)
    } finally {
      server.stop(true)
    }
  })
})

describe("permissions", () => {
  const bash = (command: string) => ({ id: "c1", name: "bash", input: { command }, native: { name: "Bash", input: { command } } })

  test("ask mode asks; the reply goes to the harness and marks the tool call", async () => {
    const { id } = create("ask")
    await prompt(id, "msg_1", "go")
    const harness = fake.last
    harness.host.emit({ type: "tool.started", call: bash("git push") })
    const answer = harness.host.permission(bash("git push"), new AbortController().signal)
    await waitUntil(() => types().includes("permission.asked"))
    const [request] = core.view(id).permissions
    expect(request).toMatchObject({ action: "shell", resources: ["git push"], save: ["git push *"] })
    expect(types()).toContain("permission.asked")
    core.session(id).reply(request!.id, { decision: "once" })
    expect(await answer).toEqual({ allow: true })
    await settle()
    expect(core.view(id).permissions).toHaveLength(0)
    const tool = (core.view(id).messages.at(-1) as SessionMessageAssistant).content[0]!
    expect(tool).toMatchObject({ state: { metadata: { permission: { effect: "allow" } } } })
  })

  test("rules from config.json decide without asking; Allow always covers later calls", async () => {
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ permissions: { shell: { "rm *": "deny" } } }))
    const { id } = create("ask")
    await prompt(id, "msg_1", "go")
    const harness = fake.last
    const signal = new AbortController().signal
    expect(await harness.host.permission(bash("rm -rf x"), signal)).toEqual({ allow: false, message: 'Blocked by Mi permission rule shell "rm *"' })

    const first = harness.host.permission(bash("git status -s"), signal)
    await waitUntil(() => core.view(id).permissions.length > 0)
    core.session(id).reply(core.view(id).permissions[0]!.id, { decision: "always" })
    expect(await first).toEqual({ allow: true })
    expect(await harness.host.permission(bash("git status"), signal)).toEqual({ allow: true })
  })

  test("an aborted request is withdrawn", async () => {
    const { id } = create("ask")
    await prompt(id, "msg_1", "go")
    const controller = new AbortController()
    const answer = fake.last.host.permission(bash("make"), controller.signal)
    await waitUntil(() => core.view(id).permissions.length > 0)
    controller.abort()
    expect((await answer).allow).toBe(false)
    await settle()
    expect(core.view(id).permissions).toHaveLength(0)
  })

  test("questions wait for the user's answers", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "go")
    const answers = fake.last.host.question({ title: "Pick", fields: [{ type: "string", key: "0", title: "Color" }] as never }, new AbortController().signal)
    await settle()
    const [form] = core.view(id).forms
    expect(form).toMatchObject({ title: "Pick" })
    core.session(id).answer(form!.id, { "0": "red" })
    expect(await answers).toEqual({ "0": "red" })
  })
})

describe("prompts while a turn runs", () => {
  test("a queued prompt waits and starts the next turn", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "first")
    await prompt(id, "msg_2", "second", "queue")
    expect(fake.last.prompts.map((item) => item.text)).toEqual(["first"])
    expect(core.view(id).queued.map((item) => item.id)).toEqual(["msg_2"])
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await waitUntil(() => fake.last.prompts.length >= 2)
    expect(fake.last.prompts.map((item) => item.text)).toEqual(["first", "second"])
    expect(core.view(id).queued).toHaveLength(0)
    expect(core.view(id).busy).toBe(true)
  })

  test("a steered prompt goes to the harness at once and shows where the harness read it", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "first")
    const harness = fake.last
    harness.host.emit({ type: "text.delta", id: "t1", delta: "working" })
    await prompt(id, "msg_2", "also this")
    expect(harness.prompts.map((item) => item.text)).toEqual(["first", "also this"])
    harness.host.emit({ type: "prompt.delivered", promptId: "msg_2" })
    harness.host.emit({ type: "text.delta", id: "t2", delta: "ok" })
    harness.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()
    expect(core.view(id).messages.map((message) => message.type)).toEqual(["user", "assistant", "user", "assistant"])
  })

  test("a steered prompt the harness hasn't read yet shows as steered, not queued", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "first")
    await prompt(id, "msg_2", "also this")
    await prompt(id, "msg_3", "after", "queue")
    await settle()
    const enqueued = events.filter((event) => event.type === "session.inbox.enqueued").map((event) => event.data)
    expect(enqueued).toContainEqual(expect.objectContaining({ inboxID: "msg_2", item: expect.objectContaining({ delivery: "steer" }) }))
    expect(enqueued).toContainEqual(expect.objectContaining({ inboxID: "msg_3", item: expect.objectContaining({ delivery: "queue" }) }))
  })

  test("a steer the turn ended before reading runs as the harness's next turn, sent once", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "first")
    const harness = fake.last
    await prompt(id, "msg_2", "late")
    harness.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()
    expect(harness.prompts.map((item) => item.text)).toEqual(["first", "late"])
    expect(core.view(id).queued.map((item) => item.id)).toEqual(["msg_2"])
    harness.host.emit({ type: "turn.started", promptId: "msg_2" })
    await settle()
    expect(core.view(id).busy).toBe(true)
    expect(core.view(id).queued).toHaveLength(0)
    expect(core.view(id).messages.map((message) => message.id)).toEqual(["msg_1", "msg_2"])
  })

  test("a steer the harness dropped goes back to the queue and runs next", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "first")
    const harness = fake.last
    await prompt(id, "msg_2", "dropped")
    harness.host.emit({ type: "turn.completed", outcome: "interrupted" })
    harness.host.emit({ type: "prompt.dropped", promptId: "msg_2" })
    await waitUntil(() => harness.prompts.length >= 3)
    expect(harness.prompts.map((item) => item.text)).toEqual(["first", "dropped", "dropped"])
    expect(core.view(id).busy).toBe(true)
  })

  test("interrupting withdraws open requests and asks the harness to stop", async () => {
    const { id } = create("ask")
    await prompt(id, "msg_1", "go")
    const answer = fake.last.host.permission({ id: "c", name: "bash", input: { command: "x" }, native: { name: "Bash", input: { command: "x" } } }, new AbortController().signal)
    await waitUntil(() => core.view(id).permissions.length > 0)
    await core.session(id).interrupt()
    expect(await answer).toMatchObject({ allow: false, interrupt: true })
    expect(fake.last.interrupted).toBe(1)
  })

  test("interrupting while a permission check is still loading rules withdraws it instead of hanging", async () => {
    const { id } = create("ask")
    await prompt(id, "msg_1", "go")
    // Call interrupt immediately without waiting for async permission rule loading to register the request.
    const answer = fake.last.host.permission({ id: "c", name: "bash", input: { command: "x" }, native: { name: "Bash", input: { command: "x" } } }, new AbortController().signal)
    await core.session(id).interrupt()
    expect(await answer).toMatchObject({ allow: false, interrupt: true })
    expect(core.view(id).permissions).toHaveLength(0)
  })
})

test("async answers steer the current turn and start a new one after completion", async () => {
  const { id } = create()
  await prompt(id, "msg_1", "go")
  const harness = fake.last
  harness.host.emit({ type: "question.answered", text: "Colour?\nblue" })
  await waitUntil(() => harness.prompts.length >= 2)
  expect(harness.prompts[1]?.text).toBe("Colour?\nblue")
  harness.host.emit({ type: "prompt.delivered", promptId: harness.prompts[1]!.id })
  harness.host.emit({ type: "turn.completed", outcome: "succeeded" })
  await settle()
  harness.host.emit({ type: "question.answered", text: "Continue?\nyes" })
  await waitUntil(() => harness.prompts.length >= 3)
  expect(harness.prompts[2]?.text).toBe("Continue?\nyes")
  expect(core.view(id).busy).toBe(true)
})

describe("handoff", () => {
  test("another harness gets the transcript it hasn't seen; the first resumes with only what's new", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "plan the work")
    fake.last.named("n-1")
    fake.last.host.emit({ type: "text.delta", id: "t", delta: "Here is the plan" })
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded", checkpoint: "nm-1" })
    await settle()

    await core.session(id).setModel({ harness: "other", model: "m1" })
    await prompt(id, "msg_2", "now build it")
    const handed = other.last.prompts[0]!.text
    expect(handed).toContain("<mi-handoff>")
    expect(handed).toContain("plan the work")
    expect(handed).toContain("Here is the plan")
    expect(handed.endsWith("now build it")).toBe(true)
    expect(core.view(id).messages.map((message) => message.type)).toEqual(["user", "assistant", "system", "user"])
    other.last.host.emit({ type: "text.delta", id: "t", delta: "Built" })
    other.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    await core.session(id).setModel({ harness: "fake", model: "m1" })
    await prompt(id, "msg_3", "review it")
    expect(fake.last.input.resume).toBe("n-1")
    const back = fake.last.prompts[0]!.text
    expect(back).toContain("now build it")
    expect(back).toContain("Built")
    expect(back).not.toContain("plan the work")
  })
})

describe("undo", () => {
  test("files the undone turns changed go back at once; redo returns them; commit cuts the transcript", async () => {
    writeFileSync(path.join(project, "a.txt"), "one\n")
    const { id } = create()
    await prompt(id, "msg_1", "add two")
    fake.last.named("n-1")
    writeFileSync(path.join(project, "a.txt"), "one\ntwo\n")
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded", checkpoint: "nm-1" })
    await waitUntil(() => core.store.turns(id).at(-1)?.after !== undefined)
    await prompt(id, "msg_2", "add three")
    writeFileSync(path.join(project, "a.txt"), "one\ntwo\nthree\n")
    writeFileSync(path.join(project, "b.txt"), "new\n")
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded", checkpoint: "nm-2" })
    await waitUntil(() => core.store.turns(id).length >= 2 && core.store.turns(id).at(-1)?.after !== undefined)
    // The user's own file is not the agent's to undo.
    writeFileSync(path.join(project, "mine.txt"), "mine\n")

    const session = core.session(id)
    await session.stageRevert("msg_2", true)
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("one\ntwo\n")
    expect(() => readFileSync(path.join(project, "b.txt"))).toThrow()
    expect(readFileSync(path.join(project, "mine.txt"), "utf8")).toBe("mine\n")
    expect(core.view(id).info.revert).toEqual({ messageID: "msg_2" })

    await session.clearRevert()
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n")
    expect(readFileSync(path.join(project, "b.txt"), "utf8")).toBe("new\n")

    await session.stageRevert("msg_2", true)
    await session.commitRevert()
    expect(core.view(id).messages.map((message) => message.id)).toEqual(["msg_1"])
    // The harness resumes its session as it was after the first turn.
    await prompt(id, "msg_3", "again")
    expect(fake.last.input).toMatchObject({ resume: "n-1", resumeAt: "nm-1" })
    expect(await session.diff()).toContain("+two")
  })
})

describe("harnesses that can't rewind", () => {
  test("an undo starts the harness afresh and hands it the transcript kept", async () => {
    fake.capabilities = { rewind: false }
    const { id } = create()
    await prompt(id, "msg_1", "keep this")
    fake.last.named("n-1")
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded", checkpoint: "c1" })
    await settle()
    await prompt(id, "msg_2", "undo this")
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded", checkpoint: "c2" })
    await settle()
    await core.session(id).stageRevert("msg_2", false)
    await prompt(id, "msg_3", "next")
    expect(fake.last.input.resume).toBeUndefined()
    expect(fake.last.prompts[0]!.text).toContain("keep this")
    expect(fake.last.prompts[0]!.text).not.toContain("undo this")
  })

  test("a harness's title replaces the first-prompt title, never one the user gave", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "fix the parser please")
    fake.last.host.emit({ type: "title", title: "Parser fix" })
    await settle()
    expect(core.view(id).info.title).toBe("Parser fix")
    await core.session(id).update({ title: "Mine", named: true })
    fake.last.host.emit({ type: "title", title: "Other" })
    await settle()
    expect(core.view(id).info.title).toBe("Mine")
  })
})

describe("fork and import", () => {
  test("a fork copies the transcript before a prompt and the harness session up to that point", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "one")
    fake.last.named("n-1")
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded", checkpoint: "nm-1" })
    await settle()
    await prompt(id, "msg_2", "two")
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded", checkpoint: "nm-2" })
    await settle()

    const info = await core.fork(id, "msg_2")
    expect(info.title).toBe("Fork of one")
    expect(core.view(info.id).messages.map((message) => message.id)[0]).toBe("msg_1")
    expect(core.view(info.id).messages).toHaveLength(1)
    expect(fake.forks).toEqual([{ directory: project, id: "n-1", upTo: "nm-1" } as never])
    expect(core.store.session(info.id)!.natives).toEqual([{ harness: "fake", id: "n-1-fork", seen: 1, checkpoint: "nm-1" }])
  })

  test("a harness's own session imports as a Mi session that continues it", async () => {
    fake.native = [
      { id: "u1", role: "user", time: 1, text: "fix the bug" },
      { id: "a1", role: "assistant", time: 2, text: "Fixed", tools: [{ id: "c1", name: "bash", input: { command: "make" }, native: { name: "Bash", input: {} }, output: "ok" }] },
    ]
    expect((await core.nativeSessions({ directory: project })).map((item) => `${item.harness}:${item.id}`)).toContain("fake:native-1")
    const info = await core.importNative({ harness: "fake", id: "native-1", directory: project, mode: "ask" })
    expect(info.title).toBe("fix the bug")
    expect(core.view(info.id).messages.map((message) => message.type)).toEqual(["user", "assistant"])
    expect((await core.nativeSessions({ directory: project })).map((item) => `${item.harness}:${item.id}`)).not.toContain("fake:native-1")
    await prompt(info.id, "msg_1", "thanks")
    expect(fake.last.input.resume).toBe("native-1")
    expect(fake.last.prompts[0]!.text).toBe("thanks")
  })
})

describe("harness-native subagents", () => {
  test("mirrors a native subagent into a child session, links its tool call, streams events, and forwards interrupt", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "investigate")
    const driver = fake.last
    driver.host.emit({
      type: "tool.started",
      call: { id: "t1", name: "task", input: { description: "Explore codebase", subagent_type: "Explore" }, native: { name: "Agent", input: {} } },
    })
    driver.host.emit({
      type: "subagent.started",
      id: "native-sub-1",
      toolCallId: "t1",
      title: "Explore codebase",
      agent: "Explore",
      prompt: "Find auth handlers",
    })
    await settle()

    const children = core.sessions().filter((session) => session.parentID === id)
    expect(children).toHaveLength(1)
    const child = children[0]!
    expect(child.title).toBe("Explore codebase")
    expect(child.agent).toBe("Explore")
    expect(core.active()).toContain(child.id)

    const parentAssistant = core.view(id).messages.find((message) => message.type === "assistant") as { content: Array<{ type: string; state?: { metadata?: Record<string, unknown> } }> }
    const taskPart = parentAssistant.content.find((part) => part.type === "tool")
    expect(taskPart?.state?.metadata?.sessionId).toBe(child.id)

    driver.host.emit({ type: "subagent.event", id: "native-sub-1", event: { type: "text.delta", id: "p1", delta: "Found auth.ts" } })
    driver.host.emit({ type: "subagent.event", id: "native-sub-1", event: { type: "text.done", id: "p1", text: "Found auth.ts" } })
    await settle()
    expect(core.view(child.id).messages.map((message) => message.type)).toEqual(["user", "assistant"])

    // Interrupting the child routes to the parent driver's stopSubagent.
    expect(await core.session(child.id).interrupt()).toBe(true)
    expect(driver.stoppedSubagents).toEqual(["native-sub-1"])

    driver.host.emit({ type: "subagent.done", id: "native-sub-1", outcome: "interrupted" })
    await settle()
    expect(core.active()).not.toContain(child.id)
  })

  test("nested native subagents attach under their parent subagent", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "work")
    const driver = fake.last
    driver.host.emit({ type: "subagent.started", id: "outer", title: "Outer", agent: "Planner" })
    driver.host.emit({ type: "subagent.started", id: "inner", parentId: "outer", title: "Inner", agent: "Explorer" })
    await settle()

    const outer = core.sessions().find((session) => session.parentID === id)!
    const inner = core.sessions().find((session) => session.parentID === outer.id)!
    expect(outer.title).toBe("Outer")
    expect(inner.title).toBe("Inner")
    expect(core.active()).toContain(outer.id)
    expect(core.active()).toContain(inner.id)

    driver.host.emit({ type: "subagent.done", id: "inner", outcome: "succeeded", summary: "Done inner" })
    driver.host.emit({ type: "subagent.done", id: "outer", outcome: "succeeded" })
    await settle()
    expect(core.active()).not.toContain(inner.id)
    expect(core.active()).not.toContain(outer.id)
    expect(core.view(inner.id).messages.at(-1)).toMatchObject({ type: "assistant", content: [{ type: "text", text: "Done inner" }] })
  })
})

describe("reliability and diffs", () => {
  test("stageRevert on an imported prompt (no prior turn record) still restores later turns' files", async () => {
    writeFileSync(path.join(project, "a.txt"), "initial\n")
    fake.native = [
      { id: "u1", role: "user", time: 1, text: "imported prompt" },
      { id: "a1", role: "assistant", time: 2, text: "done" },
    ]
    const info = await core.importNative({ harness: "fake", id: "native-revert", directory: project, mode: "full-access" })
    const importedUserId = core.view(info.id).messages[0]!.id
    await prompt(info.id, "msg_after", "edit file")
    writeFileSync(path.join(project, "a.txt"), "modified\n")
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await waitUntil(() => core.store.turns(info.id).at(-1)?.after !== undefined)

    await core.session(info.id).stageRevert(importedUserId, true)
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("initial\n")
  })

  test("a replaced driver cannot end the next turn or open requests on the same harness", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "first")
    const old = fake.last
    old.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await core.session(id).closeDriver()
    await prompt(id, "msg_2", "second")

    old.host.emit({ type: "turn.completed", outcome: "failed" })
    expect(core.view(id).busy).toBe(true)
    const signal = new AbortController().signal
    const call = { id: "c1", name: "bash", input: { command: "ls" }, native: { name: "Bash", input: { command: "ls" } } }
    expect((await old.host.permission(call, signal)).allow).toBe(false)
    const question = old.host.question({ title: "Q", fields: [] as never }, signal)
    expect(core.view(id).forms).toHaveLength(0)
    expect(await question).toBeUndefined()
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    expect(core.view(id).busy).toBe(false)
  })

  test("a failed resume preserves the rewind checkpoint until the driver starts the retry", async () => {
    const { id } = create()
    const session = core.session(id)
    session.record.natives.push({ harness: "fake", id: "n-1", seen: 0, rewindTo: "c1" })
    const start = fake.start.bind(fake)
    fake.start = (input, host) => {
      const driver = start(input, host)
      driver.prompt = async () => {
        throw new Error("resume failed")
      }
      return driver
    }
    await expect(prompt(id, "msg_1", "first")).rejects.toThrow("resume failed")
    expect(core.store.session(id)?.natives[0]?.rewindTo).toBe("c1")
    await session.closeDriver()
    fake.start = start
    await prompt(id, "msg_2", "retry")
    expect(fake.last.input.resumeAt).toBe("c1")
    fake.last.host.emit({ type: "turn.started", promptId: "msg_2" })
    expect(core.store.session(id)?.natives[0]?.rewindTo).toBeUndefined()
  })

  test("a rejected prompt restores pending context ahead of context added during delivery", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "first")
    const driver = fake.last
    driver.host.emit({ type: "turn.completed", outcome: "succeeded" })
    const session = core.session(id)
    session.addContext("first note")
    const send = driver.prompt.bind(driver)
    driver.prompt = async () => {
      session.addContext("second note")
      throw new Error("prompt rejected")
    }
    await expect(prompt(id, "msg_2", "second")).rejects.toThrow("prompt rejected")
    driver.prompt = send
    await prompt(id, "msg_3", "retry")
    expect(driver.prompts.at(-1)?.text).toBe("<mi-context>\nfirst note\n\nsecond note\n</mi-context>\n\nretry")
    expect(session.record.pending).toBeUndefined()
  })

  test("a failed steer does not wedge the queue and preserves pending context", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "first")
    const harness = fake.last
    await prompt(id, "msg_q", "queued behind", "queue")
    core.session(id).addContext("important note")

    const origPrompt = harness.prompt.bind(harness)
    harness.prompt = async () => {
      throw new Error("steer rejected")
    }
    await expect(prompt(id, "msg_bad_steer", "steer now", "steer")).rejects.toThrow("steer rejected")
    expect(core.view(id).queued.map((item) => item.id)).toEqual(["msg_q"])

    await expect(core.session(id).dequeue("msg_q", "steer")).rejects.toThrow("steer rejected")
    expect(core.view(id).queued).toMatchObject([{ id: "msg_q", delivery: "queue" }])

    harness.prompt = origPrompt
    harness.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await waitUntil(() => harness.prompts.length >= 2)
    expect(harness.prompts.at(-1)?.text).toContain("important note")
    expect(harness.prompts.at(-1)?.text).toContain("queued behind")
  })

  test("!shell bounds output to 30k chars and kills child process groups on interrupt", async () => {
    const { id } = create()
    const session = core.session(id)
    await session.shell("head -c 45000 /dev/zero | tr '\\0' 'x'", "s1")
    const shellMsg = core.view(id).messages.at(-1) as unknown as { status: string; output: { output: string; size: number; truncated: boolean } }
    expect(shellMsg.status).toBe("exited")
    expect(shellMsg.output.output.length).toBe(30_000)
    expect(shellMsg.output.size).toBe(45_000)
    expect(shellMsg.output.truncated).toBe(true)

    const running = session.shell("sleep 30 & wait", "s2")
    await waitUntil(() => core.view(id).messages.some((m) => m.id === "msg_sh_s2"))
    expect(await session.interrupt()).toBe(true)
    await running
    expect((core.view(id).messages.at(-1) as unknown as { status: string }).status).toBe("exited")
  })

  test("waitForIdle resolves when idle or when turn completes, and rejects on timeout", async () => {
    const { id } = create()
    const session = core.session(id)
    await session.waitForIdle(100)

    await prompt(id, "msg_1", "work")
    await expect(session.waitForIdle(40)).rejects.toThrow("Timed out")
    const waiting = session.waitForIdle(2_000)
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await waiting
  })

  test("limits falls back to known() before checkHarness; checkHarness emits skill.updated", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "hi")
    fake.last.host.emit({ type: "limits", windows: [{ id: "5h", label: "5h", usedPercent: 25 }] })
    await settle()
    expect(core.harnesses().find((h) => h.id === "fake")?.status.limits).toEqual([{ id: "5h", label: "5h", usedPercent: 25 }])

    events.length = 0
    await core.checkHarness("fake")
    expect(types()).toContain("skill.updated")
  })

  test("commands a session reports become the harness's commands, announced once per change", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "hi")
    events.length = 0
    const commands = [{ name: "goal", description: "Run until done" }]
    fake.last.host.emit({ type: "commands", commands })
    fake.last.host.emit({ type: "commands", commands })
    await settle()
    expect(core.harnesses().find((h) => h.id === "fake")?.status.commands).toEqual(commands)
    expect(types().filter((type) => type === "command.updated")).toHaveLength(1)
  })

  test("idle sessions close their driver and evict from memory, reloading cleanly from store", async () => {
    const shortCore = new Core({ dataDir: root, configFile: path.join(root, "config.json"), log: () => {}, drivers: [fake, other], idleCloseMs: 25, flushMs: 0 })
    try {
      const { id } = shortCore.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      const firstRef = shortCore.session(id)
      // Simulate slow pre-turn checkpoint capture exceeding `idleCloseMs`: the session must not evict mid-prompt.
      const origCapture = shortCore.checkpoints.capture.bind(shortCore.checkpoints)
      let firstCapture = true
      shortCore.checkpoints.capture = async (dir: string) => {
        if (firstCapture) {
          firstCapture = false
          await Bun.sleep(45)
        }
        return origCapture(dir)
      }
      await shortCore.prompt(id, { id: "msg_1", text: "hi", files: [], delivery: "steer" })
      const driver = fake.last
      driver.host.emit({ type: "turn.completed", outcome: "succeeded" })
      await waitUntil(() => driver.closed)
      expect(driver.closed).toBe(true)
      const reloaded = shortCore.session(id)
      expect(reloaded).not.toBe(firstRef)
      expect(reloaded.messages.map((m) => m.id)).toEqual(["msg_1"])
    } finally {
      await shortCore.close()
    }
  })

  test("maxIdleDrivers evicts the oldest idle driver when excess sessions run, while keeping busy sessions alive", async () => {
    const cappedCore = new Core({
      dataDir: root,
      configFile: path.join(root, "config.json"),
      log: () => {},
      drivers: [fake, other],
      idleCloseMs: 60_000,
      maxIdleDrivers: 1,
      flushMs: 0,
    })
    try {
      const s1 = cappedCore.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      const s2 = cappedCore.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      const s3 = cappedCore.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })

      await cappedCore.prompt(s1.id, { id: "m1", text: "one", files: [], delivery: "steer" })
      const d1 = fake.last
      d1.host.emit({ type: "turn.completed", outcome: "succeeded" })
      await settle()
      await Bun.sleep(5)

      await cappedCore.prompt(s2.id, { id: "m2", text: "two", files: [], delivery: "steer" })
      const d2 = fake.last
      d2.host.emit({ type: "turn.completed", outcome: "succeeded" })
      await settle()
      // Only 1 idle driver is allowed after s2 finishes; s1 is the oldest idle driver and is evicted.
      await waitUntil(() => d1.closed)
      expect(d1.closed).toBe(true)
      expect(d2.closed).toBe(false)

      // Starting s3 keeps s3 busy and still permits s2 as the 1 idle driver; finishing s3 evicts s2.
      await cappedCore.prompt(s3.id, { id: "m3", text: "three", files: [], delivery: "steer" })
      const d3 = fake.last
      expect(d2.closed).toBe(false)
      expect(d3.closed).toBe(false)
      d3.host.emit({ type: "turn.completed", outcome: "succeeded" })
      await waitUntil(() => d2.closed)
      expect(d2.closed).toBe(true)
      expect(d3.closed).toBe(false)
    } finally {
      await cappedCore.close()
    }
  })

  test("double reply does not duplicate approvals and dispose resolves open requests", async () => {
    const { id } = create("ask")
    await prompt(id, "msg_1", "go")
    const bash = { id: "c1", name: "bash", input: { command: "git status" }, native: { name: "Bash", input: { command: "git status" } } }
    const answer = fake.last.host.permission(bash, new AbortController().signal)
    await waitUntil(() => core.view(id).permissions.length > 0)
    const reqId = core.view(id).permissions[0]!.id
    expect(core.session(id).reply(reqId, { decision: "always" })).toBe(true)
    expect(core.session(id).reply(reqId, { decision: "always" })).toBe(false)
    expect(await answer).toEqual({ allow: true })
    expect(core.store.session(id)!.approved).toHaveLength(1)

    const p2 = fake.last.host.permission({ ...bash, id: "c2", input: { command: "make" }, native: { name: "Bash", input: { command: "make" } } }, new AbortController().signal)
    const q = fake.last.host.question({ title: "Q", fields: [] as never }, new AbortController().signal)
    await waitUntil(() => core.view(id).permissions.length > 0 && core.view(id).forms.length > 0)
    await core.delete(id)
    expect((await p2).allow).toBe(false)
    expect(await q).toBeUndefined()
  })

  test("diff emits variant and cost changes, and replays tool updates when name or input changes", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "go")
    const driver = fake.last
    await core.session(id).setModel({ harness: "fake", model: "m1", variant: "high" })
    await settle()
    expect(events.some((event) => event.type === "session.model.selected" && (event.data.model as { variant?: string })?.variant === "high")).toBe(true)

    events.length = 0
    driver.host.emit({ type: "usage", cost: 0.05 })
    await settle()
    expect(events.some((event) => event.type === "session.usage.updated" && event.data.cost === 0.05)).toBe(true)

    events.length = 0
    driver.host.emit({ type: "tool.started", call: { id: "t1", name: "bash", input: { command: "" }, native: { name: "Bash", input: {} } } })
    await settle()
    events.length = 0
    driver.host.emit({ type: "tool.updated", id: "t1", input: { command: "ls -la" } })
    await settle()
    expect(events.some((event) => event.type === "session.tool.called" && (event.data.input as { command?: string })?.command === "ls -la")).toBe(true)
  })

  test("parsePatch counts deleted -- and added ++ lines inside hunks accurately", () => {
    const patch = [
      "diff --git a/doc.md b/doc.md",
      "index 111..222 100644",
      "--- a/doc.md",
      "+++ b/doc.md",
      "@@ -1,3 +1,3 @@",
      "----",
      "---flag",
      "++++",
      "++value",
      " keep",
    ].join("\n")
    expect(parsePatch(patch)).toMatchObject([{ file: "doc.md", additions: 2, deletions: 2, status: "modified" }])
  })

  test("completed tools strip duplicate metadata.output and cap oversized outputs", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "run")
    const driver = fake.last
    driver.host.emit({ type: "tool.started", call: { id: "t1", name: "bash", input: { command: "echo big" }, native: { name: "Bash", input: { command: "echo big" } } } })
    driver.host.emit({ type: "tool.updated", id: "t1", metadata: { output: "partial" } })
    const huge = "x".repeat(300_000)
    driver.host.emit({ type: "tool.done", id: "t1", output: huge, metadata: { output: huge, exit: 0 } })
    driver.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    const assistant = core.messages(id).find((m) => m.type === "assistant")
    const tool = assistant?.type === "assistant" ? assistant.content.find((p) => p.type === "tool") : undefined
    expect(tool?.type).toBe("tool")
    if (tool?.type === "tool" && tool.state.status === "completed") {
      expect(tool.state.metadata).toEqual({ exit: 0 })
      const text = tool.state.content[0]?.type === "text" ? tool.state.content[0].text : ""
      expect(text.length).toBeLessThan(huge.length)
      expect(text).toContain("characters omitted")
    }
  })

  test("sessions use the cleaned first prompt line and accept native harness titles unless renamed", async () => {
    const s1 = create()
    await prompt(s1.id, "msg_t1", "# Fix auth timeout in login flow\nDetails...")
    expect(core.view(s1.id).info.title).toBe("Fix auth timeout in login flow")
    fake.last.host.emit({ type: "title", title: "Native Harness Title" })
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    expect(core.view(s1.id).info.title).toBe("Native Harness Title")

    await core.session(s1.id).update({ title: "User Chosen Title", named: true })
    fake.last.host.emit({ type: "title", title: "Ignored Late Title" })
    expect(core.view(s1.id).info.title).toBe("User Chosen Title")
  })

  test("maxIdleDrivers: 0 evicts even the just-finished idle driver instead of leaving one behind", async () => {
    const zeroCapCore = new Core({
      dataDir: root,
      configFile: path.join(root, "config.json"),
      log: () => {},
      drivers: [fake, other],
      idleCloseMs: 60_000,
      maxIdleDrivers: 0,
      flushMs: 0,
    })
    try {
      const s1 = zeroCapCore.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      const firstRef = zeroCapCore.session(s1.id)
      await zeroCapCore.prompt(s1.id, { id: "m1", text: "one", files: [], delivery: "steer" })
      const d1 = fake.last
      d1.host.emit({ type: "turn.completed", outcome: "succeeded" })
      await waitUntil(() => d1.closed)
      expect(d1.closed).toBe(true)
      await waitUntil(() => zeroCapCore.session(s1.id) !== firstRef)
      expect(zeroCapCore.session(s1.id)).not.toBe(firstRef)
    } finally {
      await zeroCapCore.close()
    }
  })

  test("evictIdle awaits in-flight checkpoint recording before detaching", async () => {
    const evictCore = new Core({
      dataDir: root,
      configFile: path.join(root, "config.json"),
      log: () => {},
      drivers: [fake, other],
      idleCloseMs: 60_000,
      flushMs: 0,
    })
    try {
      const s1 = evictCore.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      const firstRef = evictCore.session(s1.id)

      // Gate the post-turn checkpoint capture so `recording` is still in flight when `evictIdle()` runs.
      const origCapture = evictCore.checkpoints.capture.bind(evictCore.checkpoints)
      let captureCalls = 0
      let releaseAfterCapture!: () => void
      const afterGate = new Promise<void>((resolve) => {
        releaseAfterCapture = resolve
      })
      evictCore.checkpoints.capture = async (dir: string) => {
        captureCalls++
        if (captureCalls >= 2) await afterGate
        return origCapture(dir)
      }

      await evictCore.prompt(s1.id, { id: "msg_evict", text: "update file", files: [], delivery: "steer" })
      fake.last.host.emit({ type: "text.done", id: "a1", text: "Updated." })
      fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
      await waitUntil(() => captureCalls >= 2)

      // Trigger eviction while `recording` is blocked.
      let evictedDone = false
      const evictedPromise = firstRef.evictIdle().then((ok) => {
        evictedDone = true
        return ok
      })
      await settle(15)
      expect(evictedDone).toBe(false)
      expect(evictCore.session(s1.id)).toBe(firstRef)

      // Once checkpoint recording finishes, eviction completes and detaches `firstRef`.
      releaseAfterCapture()
      expect(await evictedPromise).toBe(true)
      expect(evictCore.store.turns(s1.id).at(-1)?.after).toBeDefined()
      expect(evictCore.session(s1.id)).not.toBe(firstRef)
    } finally {
      await evictCore.close()
    }
  })

  test("session.update({ agent }) awaits driver.session.configure() before resolving or starting the next prompt", async () => {
    const { id } = create()
    await prompt(id, "msg_1", "start in plan")
    const driver = fake.last
    driver.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    let releaseConfigure!: () => void
    const configureGate = new Promise<void>((resolve) => {
      releaseConfigure = resolve
    })
    const eventsOrder: string[] = []
    driver.configure = async (input) => {
      eventsOrder.push(`configure:start:${input.agent}`)
      await configureGate
      eventsOrder.push(`configure:done:${input.agent}`)
    }
    const origPrompt = driver.prompt.bind(driver)
    driver.prompt = async (p) => {
      eventsOrder.push(`prompt:${p.id}`)
      return origPrompt(p)
    }

    let updateResolved = false
    const updatePromise = core.session(id).update({ agent: "build" }).then(() => {
      updateResolved = true
    })
    await settle(10)
    expect(updateResolved).toBe(false)
    expect(eventsOrder).toEqual(["configure:start:build"])

    // A prompt queued concurrently must wait for configure() to finish before running.
    const promptPromise = prompt(id, "msg_2", "build now")
    await settle(10)
    expect(eventsOrder).toEqual(["configure:start:build"])

    releaseConfigure()
    await Promise.all([updatePromise, promptPromise])
    expect(updateResolved).toBe(true)
    expect(eventsOrder).toEqual(["configure:start:build", "configure:done:build", "prompt:msg_2"])
  })

  test("plan mode on an ACP harness without native plan mode enforces read-only permissions even in full-access", async () => {
    const customAcp = makeAcpRuntime(
      () =>
        new ScriptedAcpAgent({
          name: "custom",
          version: "1.0.0",
          sessionId: "acp-plan",
          sessionState: () => ({
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                category: "mode",
                type: "select",
                currentValue: "ask",
                options: [
                  { value: "auto", name: "Auto" },
                  { value: "ask", name: "Ask" },
                ],
              },
            ],
          }),
          onSetConfigOption: () => ({
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                category: "mode",
                type: "select",
                currentValue: "ask",
                options: [
                  { value: "auto", name: "Auto" },
                  { value: "ask", name: "Ask" },
                ],
              },
            ],
          }),
        }),
      "/bin/custom-acp",
    )
    const customDriver = new CustomAcpDriver(
      {
        id: "custom",
        name: "Custom ACP",
        binary: "custom-acp",
        args: ["acp"],
        env: {},
        signIn: "Sign in to custom-acp",
        buildMode: "ask",
        reopen: "load",
        steers: false,
        alwaysSetModel: false,
        httpMcpOnly: false,
      },
      customAcp.runtime,
    )
    const acpCore = new Core({ dataDir: root, configFile: path.join(root, "acp-config.json"), log: () => {}, drivers: [customDriver], flushMs: 0 })
    writeFileSync(path.join(root, "acp-config.json"), JSON.stringify({ permissions: { read: { "*.env": "deny" } } }))
    try {
      const { id } = acpCore.create({ directory: project, harness: "custom", model: "default", agent: "plan", mode: "full-access" })
      await acpCore.prompt(id, { id: "m1", text: "plan only", files: [], delivery: "steer" })
      await settle()
      const agent = customAcp.lastAgent()

      const askTool = (toolCallId: string, kind: "edit" | "execute" | "read", rawInput: Record<string, unknown>) =>
        agent.ask({
          toolCall: { toolCallId, title: kind === "execute" ? "shell" : kind, kind, rawInput },
          options: [
            { optionId: "once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject", name: "Reject once", kind: "reject_once" },
          ],
        })

      // Edits, mutating shell commands, redirections, and denied .env reads are rejected even in full-access.
      expect(await askTool("t1", "edit", { path: "src/app.ts" })).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
      expect(await askTool("t2", "execute", { command: "rm -rf dist" })).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
      expect(await askTool("t3", "execute", { command: "touch foo.ts" })).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
      expect(await askTool("t4", "execute", { command: "cat src/app.ts > out.ts" })).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
      expect(await askTool("t5", "execute", { command: "cat .env" })).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })

      // Host mutating actions are also denied in plan mode.
      await expect(acpCore.session(id).authorize("git.worktree", ["feat/x"])).rejects.toThrow("Blocked by Mi permission rule")
      await expect(acpCore.session(id).authorize("sudo", ["id"])).rejects.toThrow("Blocked by Mi permission rule")

      // Read-only file/git inspection remains allowed.
      expect(await askTool("t6", "read", { path: "src/app.ts" })).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
      expect(await askTool("t7", "execute", { command: "git diff" })).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
      expect(await askTool("t8", "execute", { command: "cat src/app.ts" })).toEqual({ outcome: { outcome: "selected", optionId: "once" } })

      // Switching back to build restores full-access edits and shell commands.
      agent.finish()
      await settle()
      await acpCore.setAgent(id, "build")
      await acpCore.prompt(id, { id: "m2", text: "build now", files: [], delivery: "steer" })
      await settle()
      expect(await askTool("t9", "edit", { path: "src/app.ts" })).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
      expect(await askTool("t10", "execute", { command: "touch foo.ts" })).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
    } finally {
      await acpCore.close()
    }
  })

  test("nativeSessions skips signed-out harnesses and suppresses expected authentication error logs", async () => {
    const logs: Array<{ message: string; extra?: unknown }> = []
    const signedOut = new FakeDriver("signedout", "SignedOut")
    let signedOutListed = 0
    signedOut.status = async () => ({ installed: true, signedIn: false, models: [], checkedAt: Date.now() })
    signedOut.listNative = async () => {
      signedOutListed++
      return []
    }

    const authFail = new FakeDriver("authfail", "AuthFail")
    authFail.listNative = async () => {
      throw new Error("Authentication required")
    }

    const realFail = new FakeDriver("realfail", "RealFail")
    realFail.listNative = async () => {
      throw new Error("disk I/O failure")
    }

    const listCore = new Core({
      dataDir: root,
      configFile: path.join(root, "config.json"),
      log: (message, extra) => logs.push({ message, extra }),
      drivers: [signedOut, authFail, realFail],
      flushMs: 0,
    })
    try {
      await listCore.checkHarness("signedout")
      const listed = await listCore.nativeSessions({ directory: project })
      expect(listed).toEqual([])
      expect(signedOutListed).toBe(0)
      expect(logs.filter((entry) => entry.message === "listing a harness's sessions failed")).toEqual([
        { message: "listing a harness's sessions failed", extra: { harness: "realfail", error: "Error: disk I/O failure" } },
      ])
    } finally {
      await listCore.close()
    }
  })

  test("!shell marks session.busy and core.working while running, blocks waitForIdle, and cleans up on close", async () => {
    const { id } = create()
    const session = core.session(id)
    expect(session.busy).toBe(false)
    expect(core.working).toBe(false)

    const running = session.shell("sleep 30 & wait", "sh_busy")
    await waitUntil(() => session.busy)
    expect(session.busy).toBe(true)
    expect(core.working).toBe(true)
    expect(core.active()).toContain(id)
    await expect(session.waitForIdle(40)).rejects.toThrow("Timed out")

    const waiting = session.waitForIdle(2_000)
    expect(await session.interrupt()).toBe(true)
    await Promise.all([running, waiting])
    expect(session.busy).toBe(false)
    expect(core.working).toBe(false)

    // Closing core while a shell command is still running kills the shell and does not throw late DB writes.
    const isolatedRoot = mkdtempSync(path.join(os.tmpdir(), "mi-shell-close-"))
    const isolatedCore = new Core({
      dataDir: isolatedRoot,
      configFile: path.join(isolatedRoot, "config.json"),
      log: () => {},
      drivers: [fake, other],
      idleCloseMs: 60_000,
      flushMs: 0,
    })
    try {
      const s = isolatedCore.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      const live = isolatedCore.session(s.id)
      const activeShell = live.shell("sleep 30 & wait", "sh_shutdown")
      await waitUntil(() => live.busy)
      await isolatedCore.close()
      await activeShell
      expect(live.busy).toBe(false)
    } finally {
      rmSync(isolatedRoot, { recursive: true, force: true })
    }
  })

  test("!shell uses the caller-provided window env instead of host process.env", async () => {
    const previousHostOnly = process.env.MI_TEST_HOST_ONLY_VAR
    process.env.MI_TEST_HOST_ONLY_VAR = "leaked-from-window-1"
    const envRoot = mkdtempSync(path.join(os.tmpdir(), "mi-shell-env-"))
    const envCore = new Core({
      dataDir: envRoot,
      configFile: path.join(envRoot, "config.json"),
      log: () => {},
      drivers: [fake, other],
      idleCloseMs: 60_000,
      flushMs: 0,
    })
    try {
      const { id } = envCore.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      const session = envCore.session(id)
      const windowPath = `/custom/venv/bin${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`
      await session.shell(
        'printf "VIRTUAL_ENV=%s\\nAWS_PROFILE=%s\\nHOST_ONLY=%s\\nPATH=%s\\n" "$VIRTUAL_ENV" "$AWS_PROFILE" "${MI_TEST_HOST_ONLY_VAR:-}" "$PATH"',
        "sh_env",
        {
          PATH: windowPath,
          VIRTUAL_ENV: "/work/window2/.venv",
          AWS_PROFILE: "window2-prod",
        },
      )
      const shellMsg = envCore.view(id).messages.at(-1) as unknown as { output: { output: string } }
      const out = shellMsg.output.output
      expect(out).toContain("VIRTUAL_ENV=/work/window2/.venv")
      expect(out).toContain("AWS_PROFILE=window2-prod")
      expect(out).toContain("HOST_ONLY=\n")
      expect(out).not.toContain("leaked-from-window-1")
      const pathLine = out.split("\n").find((line) => line.startsWith("PATH=")) ?? ""
      expect(pathLine).toBe(`PATH=${windowPath}`)
    } finally {
      if (previousHostOnly === undefined) delete process.env.MI_TEST_HOST_ONLY_VAR
      else process.env.MI_TEST_HOST_ONLY_VAR = previousHostOnly
      await envCore.close()
      rmSync(envRoot, { recursive: true, force: true })
    }
  })

  test("buildProcessEnv uses baseEnv when provided, aligns PWD with directory, and strips internal/stale vars", () => {
    const previousHostOnly = process.env.MI_TEST_HOST_LEAK
    process.env.MI_TEST_HOST_LEAK = "from-window-1"
    try {
      const env = buildProcessEnv("/work/repo", {
        PATH: "/repo/bin:/usr/bin",
        PWD: "/home/user",
        OLDPWD: "/tmp",
        MI_MCP_URL: "http://127.0.0.1:1/mcp/stale",
        MI_MCP_PROXY_URL: "http://127.0.0.1:1/mcp-proxy/stale",
        MI_RELOAD_FILE: "/tmp/reload",
        MI_BUILD: "0.2.1",
        REPO_FLAG: "1",
      })
      expect(env).toEqual({
        PATH: "/repo/bin:/usr/bin",
        PWD: "/work/repo",
        REPO_FLAG: "1",
      })
    } finally {
      if (previousHostOnly === undefined) delete process.env.MI_TEST_HOST_LEAK
      else process.env.MI_TEST_HOST_LEAK = previousHostOnly
    }
  })

  test("buildProcessEnv aligns PWD and strips OLDPWD when falling back to host process.env", () => {
    const previousPwd = process.env.PWD
    const previousOldPwd = process.env.OLDPWD
    process.env.PWD = "/home/user"
    process.env.OLDPWD = "/tmp"
    try {
      const env = buildProcessEnv("/work/repo")
      expect({ pwd: env.PWD, oldpwd: env.OLDPWD }).toEqual({ pwd: "/work/repo", oldpwd: undefined })
    } finally {
      if (previousPwd === undefined) delete process.env.PWD
      else process.env.PWD = previousPwd
      if (previousOldPwd === undefined) delete process.env.OLDPWD
      else process.env.OLDPWD = previousOldPwd
    }
  })

  test("session forwards caller window env as driver baseEnv without persisting it to SQLite", async () => {
    const windowEnv = { PATH: "/repo/bin:/usr/bin", PWD: project, GH_HOST: "github.example.com" }
    const created = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
    await core.prompt(created.id, { id: "msg_env_1", text: "hi", files: [], delivery: "steer", env: windowEnv })
    expect(fake.last.input.baseEnv).toEqual(windowEnv)
    expect("env" in (core.store.session(created.id) as unknown as Record<string, unknown>)).toBe(false)
  })

  test("forked session inherits parent window env in memory", async () => {
    const windowEnv = { PATH: "/window2/bin:/usr/bin", PWD: project, REPO_TOKEN: "w2" }
    const created = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
    await core.prompt(created.id, { id: "msg_env_2", text: "hi", files: [], delivery: "steer", env: windowEnv })
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()
    const forked = await core.fork(created.id)
    expect(core.session(forked.id).env).toEqual(windowEnv)
  })

  test("session.diff works across worktree/project directories and handles missing snapshots", async () => {
    const nonGitDir = mkdtempSync(path.join(os.tmpdir(), "mi-nongit-"))
    try {
      writeFileSync(path.join(project, "note.txt"), "before\n")
      const { id } = create()
      await prompt(id, "msg_1", "edit note")
      writeFileSync(path.join(project, "note.txt"), "after\n")
      fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
      await core.session(id).settled()

      // Fork the session and simulate a stored session whose directory points elsewhere while `project` retains the repo.
      const forked = await core.fork(id)
      const forkedSession = core.session(forked.id)
      forkedSession.record.project = project
      forkedSession.record.directory = nonGitDir
      forkedSession.save(true)

      const diff = await forkedSession.diff()
      expect(diff).toContain("note.txt")
      expect(diff).toContain("-before")
      expect(diff).toContain("+after")

      // Legacy TurnRecords without a `directory` field also fall back to `record.project` cleanly.
      for (const turn of core.store.turns(forked.id)) {
        const { directory: _, ...legacy } = turn
        core.store.saveTurn(legacy)
      }
      const legacyDiff = await forkedSession.diff()
      expect(legacyDiff).toContain("note.txt")
      expect(legacyDiff).toContain("+after")

      // If the snapshot object no longer exists anywhere, diff returns "" instead of throwing fatal: bad object.
      for (const turn of core.store.turns(forked.id)) {
        core.store.saveTurn({ ...turn, before: "0".repeat(40) })
      }
      expect(await forkedSession.diff()).toBe("")
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true })
    }
  })
})
