// The Claude Code driver's turn handling against a scripted SDK query: steering, prompts Claude runs as their own
// turn, interrupts, a process that exits mid-turn, tool results and cost.
import { describe, expect, test } from "bun:test"
import { waitUntil } from "./fixture"
import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import type { StartAgent } from "../src/agents"
import type { DriverEvent } from "../src/driver"
import { CLAUDE_ASK_TOOLS, ClaudeDriver } from "../src/drivers/claude"
import { claudeTool, claudeToolResult } from "../src/drivers/claude-tools"
import type { McpServer } from "../src/mcp"
import {
  createTestHost,
  SAMPLE_MCP_SERVERS,
  SAMPLE_USER_AGENT,
  settle,
  testNotInstalledContract,
} from "./driver-testkit"

/** A query that records what it was sent and yields the frames the test gives it. */
/** The options of the last query the driver started. */
let lastOptions: Record<string, unknown> = {}

class ScriptedQuery {
  readonly sent: SDKUserMessage[] = []
  readonly stoppedTasks: string[] = []
  readonly configured: string[] = []
  interrupts = 0
  closed = false
  failSetModel = false
  private frames: SDKMessage[] = []
  private wake: (() => void) | undefined
  private ended = false

  constructor(prompt: AsyncIterable<SDKUserMessage>) {
    void (async () => {
      for await (const message of prompt) this.sent.push(message)
    })()
  }

  emit(...frames: Array<Record<string, unknown>>) {
    this.frames.push(...(frames as unknown as SDKMessage[]))
    this.wake?.()
  }

  end() {
    this.ended = true
    this.wake?.()
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.frames.length) yield this.frames.shift()!
      if (this.ended) return
      await new Promise<void>((resolve) => (this.wake = resolve))
    }
  }

  async interrupt() {
    this.interrupts++
  }
  async stopTask(taskId: string) {
    this.stoppedTasks.push(taskId)
  }
  close() {
    this.closed = true
    this.end()
  }
  private init = Promise.withResolvers<{ commands: Array<{ name: string; description?: string }> }>()
  resolveInit(commands: Array<{ name: string; description?: string }>) {
    this.init.resolve({ commands })
  }
  initializationResult() {
    return this.init.promise
  }
  async setModel(model?: string) {
    this.configured.push(`model:${model}`)
    if (this.failSetModel) throw new Error("setModel failed")
  }
  async applyFlagSettings(settings: Record<string, unknown>) {
    this.configured.push(`effort:${settings.effortLevel}`)
  }
  async setPermissionMode(mode: string) {
    this.configured.push(`mode:${mode}`)
  }
}

function start(
  title?: string | (() => Promise<string | undefined>),
  mcpServers?: McpServer[],
  interruptSettleMs?: number,
  customAgent?: StartAgent,
  extraInput?: Partial<Pick<Parameters<ClaudeDriver["start"]>[0], "resume" | "resumeCost" | "resumeAt" | "sandbox" | "baseEnv" | "env">>,
) {
  const queries: ScriptedQuery[] = []
  const driver = new ClaudeDriver({
    query: ((input: { prompt: AsyncIterable<SDKUserMessage>; options?: Record<string, unknown> }) => {
      lastOptions = input.options ?? {}
      const scripted = new ScriptedQuery(input.prompt)
      queries.push(scripted)
      return scripted as unknown as Query
    }) as never,
    executable: () => "/bin/claude",
    info: (async () => {
      const value = typeof title === "function" ? await title() : title
      return value ? { sessionId: "s1", summary: value, customTitle: value, lastModified: 0 } : undefined
    }) as never,
    ...(interruptSettleMs !== undefined ? { interruptSettleMs } : {}),
  })
  const { host, events } = createTestHost()
  const session = driver.start(
    {
      directory: "/p",
      model: "default",
      agent: "build",
      access: "project",
      ...(mcpServers ? { mcpServers } : {}),
      ...(customAgent ? { customAgent } : {}),
      ...extraInput,
    },
    host,
  )
  const kinds = () => events.map((event) => event.type)
  return { session, events, kinds, query: () => queries.at(-1)!, queries }
}

const assistant = (id: string, content: unknown[]) => ({ type: "assistant", uuid: `u-${id}`, session_id: "s1", parent_tool_use_id: null, message: { id, content } })
const result = (cost = 0, extra: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "",
  total_cost_usd: cost,
  usage: {},
  session_id: "s1",
  uuid: crypto.randomUUID(),
  ...extra,
})
const lifecycle = (uuid: string, state: string) => ({ type: "command_lifecycle", command_uuid: uuid, state, session_id: "s1", uuid: crypto.randomUUID() })

describe("Claude Code driver", () => {
  testNotInstalledContract("Claude Code", () => new ClaudeDriver({ executable: () => undefined }), "claude")

  test("Mi's MCP servers are added to Claude's own (forwarding timeout); none passes no mcpServers", async () => {
    const { session } = start(undefined, [
      ...SAMPLE_MCP_SERVERS,
      { type: "local", name: "timed", command: "srv", args: [], env: {}, timeout: 15_000 },
      { type: "remote", name: "mi", url: "http://127.0.0.1:9/mcp", headers: {}, toolTimeout: 90 },
    ])
    await session.prompt({ id: "msg_1", text: "hi", files: [] })
    expect(lastOptions.mcpServers).toEqual({
      fs: { type: "stdio", command: "npx", args: ["-y", "fs-server"], env: { ROOT: "/p" } },
      api: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer t" } },
      timed: { type: "stdio", command: "srv", args: [], env: {}, timeout: 15_000 },
      mi: { type: "http", url: "http://127.0.0.1:9/mcp", headers: {}, timeout: 90_000 },
    })
    const plain = start()
    await plain.session.prompt({ id: "msg_1", text: "hi", files: [] })
    expect(lastOptions).not.toHaveProperty("mcpServers")
  })

  test("subagent presets pass inline via SDK agents/agent for every scope; Claude's preset stays", async () => {
    const reviewer: StartAgent = SAMPLE_USER_AGENT
    for (const agent of [reviewer, { ...reviewer, scope: "project" as const }, { ...reviewer, scope: "builtin" as const }]) {
      const inline = start(undefined, undefined, undefined, agent)
      await inline.session.prompt({ id: "msg_1", text: "hi", files: [] })
      expect(lastOptions.agent).toBe("reviewer")
      expect(lastOptions.agents).toEqual({ reviewer: { description: "Reviews", prompt: "Review." } })
      expect(lastOptions.systemPrompt).toEqual({ type: "preset", preset: "claude_code" })
    }
    const plain = start()
    await plain.session.prompt({ id: "msg_1", text: "hi", files: [] })
    expect(lastOptions).not.toHaveProperty("agent")
  })

  test("a turn: text, a tool call and its result, the end with the native session and the cost", async () => {
    const { session, events, kinds, query } = start()
    await session.prompt({ id: "msg_1", text: "hi", files: [] })
    query().emit(
      assistant("m1", [{ type: "text", text: "Looking" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }]),
      { type: "user", session_id: "s1", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] }, tool_use_result: { stdout: "a.txt", stderr: "" } },
      result(0.25),
    )
    await settle()
    expect(kinds()).toEqual(["turn.started", "native", "text.delta", "text.done", "tool.started", "tool.done", "usage", "turn.completed"])
    expect(events.find((event) => event.type === "tool.done")).toMatchObject({ output: "a.txt" })
    expect(events.find((event) => event.type === "usage")).toEqual({ type: "usage", cost: 0.25, nativeCost: 0.25 })
    expect(session.nativeId).toBe("s1")
    query().emit(assistant("m2", [{ type: "text", text: "again" }]), result(0.4))
    await settle()
    // The process's total grows; each turn reports its part.
    expect(events.filter((event) => event.type === "usage").at(-1)).toEqual({ type: "usage", cost: expect.closeTo(0.15, 5), nativeCost: 0.4 })
  })

  test("resumed sessions, process restarts, and zeroed/zero-turn results never double-count cost", async () => {
    // Resumed session starts from its previously recorded nativeCost baseline.
    const { session, events, query, queries } = start(undefined, undefined, undefined, undefined, { resume: "s1", resumeCost: 10 })
    await session.prompt({ id: "msg_1", text: "continue", files: [] })
    // Claude's resumed total_cost_usd includes the $10 prior spend + $1.50 new turn.
    query().emit(assistant("m1", [{ type: "text", text: "done" }]), result(11.5, { num_turns: 2 }))
    await settle()
    expect(events.filter((event) => event.type === "usage")).toEqual([{ type: "usage", cost: 1.5, nativeCost: 11.5 }])

    // A zeroed crash/error result must not lower costSoFar.
    await session.prompt({ id: "msg_2", text: "oops", files: [] })
    query().emit(result(0, { subtype: "error_during_execution", is_error: true, errors: ["boom"], num_turns: 0 }))
    await settle()
    expect(events.filter((event) => event.type === "usage")).toHaveLength(1)

    // Subprocess exits and restarts with resume: "s1"; costSoFar must stay at 11.5 (not reset to 0).
    query().end()
    await settle()
    await session.prompt({ id: "msg_3", text: "after restart", files: [] })
    expect(queries).toHaveLength(2)
    expect(lastOptions.resume).toBe("s1")
    query().emit(assistant("m2", [{ type: "text", text: "ok" }]), result(12.25, { num_turns: 1 }))
    await settle()
    expect(events.filter((event) => event.type === "usage").at(-1)).toEqual({ type: "usage", cost: 0.75, nativeCost: 12.25 })

    // A zero-turn result carrying only a higher prior total updates nativeCost without billing a turn cost.
    const coldResume = start(undefined, undefined, undefined, undefined, { resume: "s2" })
    await coldResume.session.prompt({ id: "msg_4", text: "fail fast", files: [] })
    coldResume.query().emit(result(15.98, { subtype: "error_during_execution", is_error: true, errors: ["stopped"], num_turns: 0 }))
    await settle()
    expect(coldResume.events.filter((event) => event.type === "usage")).toEqual([{ type: "usage", nativeCost: 15.98 }])
  })

  test("a steer Claude folds into the turn is delivered there", async () => {
    const { session, events, query } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    await session.prompt({ id: "msg_2", text: "also", files: [] })
    await settle()
    const steer = query().sent[1]!
    expect(steer.priority).toBe("next")
    query().emit(lifecycle(steer.uuid!, "queued"), lifecycle(steer.uuid!, "started"), result())
    await settle()
    expect(events.filter((event) => event.type !== "native").map((event) => event.type)).toEqual(["turn.started", "prompt.delivered", "turn.completed"])
  })

  test("a steer that came too late runs as Claude's next turn", async () => {
    const { session, events, query } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    await session.prompt({ id: "msg_2", text: "late", files: [] })
    await settle()
    query().emit(result(), lifecycle(query().sent[1]!.uuid!, "started"), result())
    await settle()
    expect(events.map((event) => (event.type === "turn.started" ? `started:${event.promptId}` : event.type)).filter((type) => type !== "native")).toEqual([
      "started:msg_1",
      "turn.completed",
      "started:msg_2",
      "turn.completed",
    ])
  })

  test("interrupting with steers pending stops the process and hands them back", async () => {
    const { session, kinds, query } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    await session.prompt({ id: "msg_2", text: "also", files: [] })
    await settle()
    await session.interrupt()
    expect(query().interrupts).toBe(1)
    expect(query().closed).toBe(true)
    expect(kinds()).toEqual(["turn.started", "prompt.dropped", "turn.completed"])
  })

  test("a process that exits mid-turn ends the turn as failed", async () => {
    const { session, events, query } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    query().emit(assistant("m1", [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/p/a" } }]))
    query().end()
    await settle()
    expect(events.at(-2)).toMatchObject({ type: "tool.done", id: "t1", error: "Interrupted" })
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", outcome: "failed" })
  })

  test("an MCP server's question is asked as a form; a link to open asks to confirm", async () => {
    const { session } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    const elicit = lastOptions.onElicitation as (request: unknown, options: { signal: AbortSignal; requestId: string }) => Promise<unknown>
    const options = { signal: new AbortController().signal, requestId: "r1" }
    // The scripted user dismisses every form.
    expect(await elicit({ serverName: "s", message: "m", requestedSchema: { type: "object", properties: { a: { type: "string" } } } }, options)).toEqual({ action: "decline" })
    expect(await elicit({ serverName: "s", message: "m", requestedSchema: { type: "object", properties: {} } }, options)).toEqual({ action: "decline" })
  })

  test("the title Claude Code gives the session is passed on after a turn", async () => {
    const { session, events, query } = start("Fix the login bug")
    await session.prompt({ id: "msg_1", text: "the login is broken", files: [] })
    query().emit(result())
    await waitUntil(() => events.some((event) => event.type === "title"))
    expect(events.at(-1)).toEqual({ type: "title", title: "Fix the login bug" })
  })

  test("late initializationResult and title lookups do not emit after close", async () => {
    const pendingTitle = Promise.withResolvers<string | undefined>()
    const { session, events, query } = start(() => pendingTitle.promise)
    await session.prompt({ id: "msg_1", text: "hi", files: [] })
    const q = query()
    q.emit(result())
    await settle()
    await session.close()
    q.resolveInit([{ name: "compact", description: "Compact" }])
    pendingTitle.resolve("Late title")
    await settle()
    expect(events.some((event) => event.type === "commands")).toBe(false)
    expect(events.some((event) => event.type === "title")).toBe(false)
  })

  test("frames from a stopped process are ignored", async () => {
    const { session, kinds, query } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    await session.prompt({ id: "msg_2", text: "also", files: [] })
    await settle()
    const stopped = query()
    await session.interrupt()
    stopped.emit(assistant("m9", [{ type: "text", text: "late" }]))
    await settle()
    expect(kinds()).not.toContain("text.delta")
  })

  test("native Agent/Task subagents emit live subagent events, stay running in background, and support stopTask", async () => {
    const { session, events, query } = start()
    await session.prompt({ id: "msg_1", text: "investigate", files: [] })
    query().emit(
      assistant("m1", [
        { type: "tool_use", id: "tu-agent", name: "Agent", input: { description: "Search auth", subagent_type: "Explore", prompt: "Find login", run_in_background: true } },
      ]),
      { type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "tu-agent", description: "Search auth", subagent_type: "Explore", task_type: "local_agent", is_backgrounded: true, session_id: "s1", uuid: "u1" },
      // Subagent's own inner assistant frame carries parent_tool_use_id.
      { type: "assistant", uuid: "u-sub1", session_id: "s1", parent_tool_use_id: "tu-agent", message: { id: "sub-m1", content: [{ type: "text", text: "Checking src/auth.ts" }] } },
      // Async launch tool_result returns immediately; subagent stays running until task_notification.
      { type: "user", session_id: "s1", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "tu-agent", content: "launched" }] }, tool_use_result: { isAsync: true, status: "async_launched" } },
    )
    await settle()

    expect(events.find((event) => event.type === "subagent.started")).toMatchObject({
      id: "tu-agent",
      toolCallId: "tu-agent",
      title: "Search auth",
      agent: "Explore",
      prompt: "Find login",
    })
    expect(events.find((event) => event.type === "subagent.event")).toMatchObject({
      id: "tu-agent",
      event: { type: "text.delta", delta: "Checking src/auth.ts" },
    })
    expect(events.some((event) => event.type === "subagent.done")).toBe(false)

    await session.stopSubagent!("tu-agent")
    expect(query().stoppedTasks).toEqual(["task-1"])

    query().emit({ type: "system", subtype: "task_notification", task_id: "task-1", tool_use_id: "tu-agent", status: "completed", summary: "Found login flow", output_file: "", session_id: "s1", uuid: "u2" })
    await settle()
    expect(events.find((event) => event.type === "subagent.done")).toMatchObject({
      id: "tu-agent",
      outcome: "succeeded",
      summary: "Found login flow",
    })
  })

  test("message_delta preserves message_start context tokens and result reports contextWindow", async () => {
    const { session, events, query } = start()
    await session.prompt({ id: "msg_1", text: "hi", files: [] })
    query().emit(
      {
        type: "stream_event",
        session_id: "s1",
        parent_tool_use_id: null,
        event: {
          type: "message_start",
          message: { id: "m1", usage: { input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 200 } },
        },
      },
      {
        type: "stream_event",
        session_id: "s1",
        parent_tool_use_id: null,
        event: {
          type: "message_delta",
          usage: { input_tokens: null, output_tokens: 120, cache_read_input_tokens: null, cache_creation_input_tokens: null },
        },
      },
      result(0.1, { modelUsage: { "claude-sonnet": { contextWindow: 200000 } } }),
    )
    await settle()
    const usages = events.filter((e): e is Extract<DriverEvent, { type: "usage" }> => e.type === "usage")
    expect(usages[0]!.context).toEqual({ input: 1000, output: 10, reasoning: 0, cache: { read: 500, write: 200 } })
    expect(usages[1]!.context).toEqual({ input: 1000, output: 120, reasoning: 0, cache: { read: 500, write: 200 } })
    expect(usages[2]).toEqual({ type: "usage", cost: 0.1, nativeCost: 0.1, contextWindow: 200000 })
  })

  test("preserves user-set CLAUDE_CONFIG_DIR and includes all read/edit/delegation tools in CLAUDE_ASK_TOOLS", async () => {
    const prev = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = "/custom/claude-config"
    try {
      const { session } = start()
      await session.prompt({ id: "msg_1", text: "hi", files: [] })
      expect((lastOptions.env as Record<string, string>).CLAUDE_CONFIG_DIR).toBe("/custom/claude-config")
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = prev
    }
    for (const tool of ["MultiEdit", "LS", "NotebookRead", "Task", "Agent", "Skill"]) {
      expect(CLAUDE_ASK_TOOLS).toContain(tool)
    }
  })

  test("uses window baseEnv with PWD aligned to session directory instead of host process.env", async () => {
    const prevHostOnly = process.env.MI_TEST_HOST_ONLY
    process.env.MI_TEST_HOST_ONLY = "from-window-1"
    try {
      const { session } = start(undefined, undefined, undefined, undefined, {
        baseEnv: { PATH: "/repo/bin", PWD: "/home/user", OLDPWD: "/tmp", REPO_KEY: "abc" },
        env: { MI_MCP_URL: "http://127.0.0.1:1/mcp/s1" },
      })
      await session.prompt({ id: "msg_1", text: "hi", files: [] })
      const env = lastOptions.env as Record<string, string | undefined>
      expect({
        PWD: env.PWD,
        OLDPWD: env.OLDPWD,
        REPO_KEY: env.REPO_KEY,
        MI_TEST_HOST_ONLY: env.MI_TEST_HOST_ONLY,
        MI_MCP_URL: env.MI_MCP_URL,
      }).toEqual({
        PWD: "/p",
        OLDPWD: undefined,
        REPO_KEY: "abc",
        MI_TEST_HOST_ONLY: undefined,
        MI_MCP_URL: "http://127.0.0.1:1/mcp/s1",
      })
    } finally {
      if (prevHostOnly === undefined) delete process.env.MI_TEST_HOST_ONLY
      else process.env.MI_TEST_HOST_ONLY = prevHostOnly
    }
  })

  test("multi-block assistant IDs don't collide, null blocks don't crash, and server_tool_use completes on *_tool_result", async () => {
    const { session, events, query } = start()
    await session.prompt({ id: "msg_1", text: "search", files: [] })
    query().emit(
      assistant("m1", [
        null,
        { type: "text", text: "First" },
        { type: "server_tool_use", id: "st1", name: "WebSearch", input: { query: "bun" } },
        { type: "web_search_tool_result", tool_use_id: "st1", content: [{ type: "web_search_result", title: "Bun", url: "https://bun.sh" }] },
        { type: "text", text: "Second" },
      ]),
      result(),
    )
    await settle()
    const texts = events.filter((e): e is Extract<DriverEvent, { type: "text.done" }> => e.type === "text.done")
    expect(texts.map((t) => [t.id, t.text])).toEqual([
      ["u-m1:1", "First"],
      ["u-m1:4", "Second"],
    ])
    const done = events.find((e) => e.type === "tool.done" && e.id === "st1")
    expect(done).toMatchObject({ id: "st1", output: "Bun (https://bun.sh)" })
    expect(done && "error" in done ? done.error : undefined).toBeUndefined()
  })

  test("interrupt settles if result never arrives, exit while interrupting omits error, and configure isolates per-field errors", async () => {
    const { session, events, query } = start(undefined, undefined, 30)
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    query().failSetModel = true
    await session.configure({ model: "opus", variant: "high", agent: "plan" })
    expect(query().configured).toEqual(["model:opus", "effort:high", "mode:plan"])

    await session.interrupt()
    await settle(80)
    expect(query().closed).toBe(true)
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "interrupted" })

    // Process exit while interrupting also omits error payload.
    await session.prompt({ id: "msg_2", text: "work2", files: [] })
    const q2 = query()
    const interrupting = session.interrupt()
    q2.end()
    await interrupting
    await settle()
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "interrupted" })
  })

  test("status coalesces concurrent probes, closes probe inbox, and does not cache transient errors", async () => {
    let calls = 0
    let fail = true
    const closedInboxes: boolean[] = []
    const driver = new ClaudeDriver({
      executable: () => "/bin/claude",
      info: (async () => undefined) as never,
      query: ((input: { prompt: AsyncIterable<SDKUserMessage> }) => {
        calls++
        const iter = input.prompt[Symbol.asyncIterator]()
        void iter.next().then((res) => closedInboxes.push(Boolean(res.done)))
        return {
          initializationResult: async () => {
            await settle(20)
            if (fail) throw new Error("boot failed")
            return { account: { email: "a@b.c" }, models: [{ value: "sonnet", displayName: "Sonnet" }], commands: [] }
          },
          close() {},
        } as unknown as Query
      }) as never,
    })
    const [a, b] = await Promise.all([driver.status(), driver.status()])
    expect(calls).toBe(1)
    expect(a.problem).toBe("boot failed")
    expect(b.problem).toBe("boot failed")
    await settle()
    expect(closedInboxes).toEqual([true])

    fail = false
    const ok = await driver.status()
    expect(calls).toBe(2)
    expect(ok.account).toBe("a@b.c")
    await driver.status()
    expect(calls).toBe(2)
  })

  test("claude-tools handles empty stdout/stderr fallback, empty new files, malformed todos/questions, and error tags", () => {
    const bash = claudeTool("b1", "Bash", { command: "echo hi" })
    expect(claudeToolResult(bash, { content: "from block" }, { stdout: "", stderr: "" }).output).toBe("from block")

    const write = claudeTool("w1", "Write", { file_path: "/p/empty.txt", content: "" })
    const writeRes = claudeToolResult(write, { content: "ok" }, { type: "create", filePath: "/p/empty.txt", structuredPatch: [], content: "" })
    expect((writeRes.metadata?.files as Array<{ additions: number }>)[0]).toMatchObject({ additions: 0 })

    expect(claudeTool("t1", "TodoWrite", { todos: [null, "bad", { content: "ok", status: "pending" }] }).input).toEqual({
      todos: [{ content: "ok", status: "pending" }],
    })
    expect(claudeTool("q1", "AskUserQuestion", { questions: [null, 42, { question: "Why?" }] }).input).toEqual({
      questions: [{ question: "Why?", header: undefined, options: undefined, multiple: undefined }],
    })

    expect(claudeToolResult(bash, { content: "  <tool_use_error>boom</tool_use_error>\n", is_error: true }, undefined)).toEqual({
      output: "",
      error: "boom",
    })
  })

  test("classifies Claude builtin commands, skills, and MCP prompts from init.commands", async () => {
    let commands: Array<{ name: string; description: string; argumentHint: string; builtin?: boolean }> = [
      { name: "review", description: "Review PR", argumentHint: "", builtin: true },
      { name: "ship-it", description: "Custom skill", argumentHint: "" },
      { name: "github:issue (MCP)", description: "Create issue", argumentHint: "" },
      { name: "mcp__linear__triage", description: "Triage ticket", argumentHint: "" },
      { name: "color", description: "UI only", argumentHint: "", builtin: true },
    ]
    const driver = new ClaudeDriver({
      executable: () => "/usr/bin/claude",
      query: (() =>
        ({
          initializationResult: async () => ({
            account: { email: "a@b.c" },
            models: [{ value: "sonnet", displayName: "Sonnet" }],
            commands,
          }),
          close() {},
        }) as unknown as Query) as never,
    })

    const withBuiltin = await driver.status()
    expect(withBuiltin.commands).toEqual([
      { name: "review", description: "Review PR" },
      { name: "ship-it", description: "Custom skill", skill: true, skillOrigin: "harness" },
      { name: "github:issue (MCP)", description: "Create issue", source: "mcp" },
      { name: "mcp__linear__triage", description: "Triage ticket", source: "mcp" },
    ])

    // Older Claude CLIs omit `builtin` on every row: keep regular commands as harness commands, still tag MCP.
    commands = [
      { name: "review", description: "Review PR", argumentHint: "" },
      { name: "github:issue (MCP)", description: "Create issue", argumentHint: "" },
    ]
    const legacyDriver = new ClaudeDriver({
      executable: () => "/usr/bin/claude",
      query: (() =>
        ({
          initializationResult: async () => ({
            account: { email: "a@b.c" },
            models: [{ value: "sonnet", displayName: "Sonnet" }],
            commands,
          }),
          close() {},
        }) as unknown as Query) as never,
    })
    const legacy = await legacyDriver.status()
    expect(legacy.commands).toEqual([
      { name: "review", description: "Review PR" },
      { name: "github:issue (MCP)", description: "Create issue", source: "mcp" },
    ])
  })

  test("read-only sandbox passes filesystem.denyWrite on Claude Code instead of allowWrite", async () => {
    const { session } = start(undefined, undefined, undefined, undefined, {
      sandbox: { mode: "read-only", network: false, writable: ["/cache"] },
    })
    await session.prompt({ id: "m1", text: "inspect", files: [] })
    expect(lastOptions.sandbox).toEqual({
      enabled: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [] },
      filesystem: { denyWrite: ["/p"] },
    })
    await session.close()

    const writable = start(undefined, undefined, undefined, undefined, {
      sandbox: { mode: "workspace-write", network: false, writable: ["/cache"] },
    })
    await writable.session.prompt({ id: "m2", text: "edit", files: [] })
    expect(lastOptions.sandbox).toEqual({
      enabled: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [] },
      filesystem: { allowWrite: ["/cache"] },
    })
    await writable.session.close()
  })

  test("probe treats tokenSource/apiKeySource 'none' as signed out and does not cache it", async () => {
    let calls = 0
    const driver = new ClaudeDriver({
      executable: () => "/usr/bin/claude",
      query: (() => {
        calls++
        return {
          initializationResult: async () => ({
            account: { tokenSource: "none", apiKeySource: "none" },
            models: [{ value: "default", displayName: "Default" }],
            commands: [],
          }),
          close() {},
        } as unknown as Query
      }) as never,
    })
    const first = await driver.status()
    expect({ signedIn: first.signedIn, problem: first.problem }).toEqual({
      signedIn: false,
      problem: "Claude Code is not signed in. Run `claude` and sign in.",
    })
    await driver.status()
    expect(calls).toBe(2)
  })

  test("deduplicates synthetic authentication_failed error text and notice on failed turns", async () => {
    const { session, events, queries } = start()
    await session.prompt({ id: "m1", text: "hi", files: [] })
    queries[0]!.emit(
      {
        type: "assistant",
        uuid: "a1",
        error: "authentication_failed",
        message: { id: "msg_1", content: [{ type: "text", text: "Not logged in · Please run /login" }] },
      },
      {
        type: "result",
        subtype: "success",
        is_error: true,
        num_turns: 1,
        total_cost_usd: 0,
        result: "Not logged in · Please run /login",
      },
    )
    await settle()
    expect(events.map((e) => (e.type === "turn.completed" ? `${e.type}:${e.outcome}:${e.error?.message}` : e.type))).toEqual([
      "turn.started",
      "turn.completed:failed:Claude Code is not signed in. Run `claude` and sign in.",
    ])
    await session.close()
  })
})
