// The Copilot driver against a scripted ACP agent: settings and modes, permissions, no steering, reopening with
// session/load, Copilot's session events (subagent routing, MCP tool names, background tasks, idle), and status.
import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { RequestError } from "@agentclientprotocol/sdk"
import type { StartAgent } from "../src/agents"
import { CopilotDriver, copilotLocalMcpConfig, copilotTool } from "../src/drivers/copilot"
import type { McpServer } from "../src/mcp"
import { subjectFor } from "../src/subject"
import {
  ACP_PERMISSION_OPTIONS,
  createTestHost,
  makeAcpRuntime,
  SAMPLE_USER_AGENT,
  ScriptedAcpAgent,
  settle,
  testNotInstalledContract,
} from "./driver-testkit"

const MODE = (name: string) => `https://agentclientprotocol.com/protocol/session-modes#${name}`

function sessionState() {
  return {
    modes: { currentModeId: MODE("agent"), availableModes: [{ id: MODE("agent"), name: "Agent" }, { id: MODE("plan"), name: "Plan" }, { id: MODE("autopilot"), name: "Autopilot" }] },
    configOptions: [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5", options: [{ value: "gpt-5", name: "GPT-5" }, { value: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" }] },
      { id: "reasoning_effort", name: "Effort", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
    ],
  }
}

const copilotEvent = (scripted: ScriptedAcpAgent, type: string, data: Record<string, unknown> = {}, agentId?: string) =>
  scripted.notify("_github.com/copilot/sessionEvent", { sessionId: scripted.sid, type, ...(agentId ? { agentId } : {}), data })

function start(options: { resume?: string; agent?: "build" | "plan"; model?: string; mcpServers?: McpServer[]; failNew?: unknown; customAgent?: StartAgent; answers?: Record<string, unknown> } = {}) {
  const { runtime, connects, lastAgent } = makeAcpRuntime(
    () =>
      new ScriptedAcpAgent({
        name: "Copilot",
        version: "1.0.124",
        sessionId: "c1",
        capabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {} } },
        sessionState,
        replayOnLoad: [
          { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } },
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } },
        ],
        ...(options.failNew ? { failNew: options.failNew } : {}),
      }),
    "/bin/copilot",
  )
  const driver = new CopilotDriver(runtime)
  const { host, events, kinds, permissions, forms } = createTestHost({ ...(options.answers ? { answers: options.answers } : {}) })
  const session = driver.start(
    {
      directory: "/p",
      model: options.model ?? "gpt-5",
      variant: "high",
      agent: options.agent ?? "build",
      access: "project",
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
      ...(options.customAgent ? { customAgent: options.customAgent } : {}),
    },
    host,
  )
  return { driver, session, events, kinds, permissions, forms, connects, copilot: lastAgent }
}

describe("Copilot driver", () => {
  testNotInstalledContract("Copilot", () => new CopilotDriver({ executable: () => undefined }), "copilot")

  test("a turn: Copilot's events requested, model always set, effort set, a command that asks first, the end", async () => {
    const { session, events, kinds, permissions, copilot } = start()
    await session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    const scripted = copilot()
    expect(scripted.methods()).toEqual(["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt"])
    expect(scripted.requests[0]!.params.clientCapabilities._meta["github.com/copilot"].events).toContain("subagent.started")
    // session/new reports a model Copilot may not run, so it's set even when it matches.
    expect(scripted.requests[2]!.params).toMatchObject({ configId: "model", value: "gpt-5" })
    expect(scripted.requests[3]!.params).toMatchObject({ configId: "reasoning_effort", value: "high" })
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run ls", kind: "execute", status: "pending", rawInput: { command: "ls", description: "List" } })
    expect(await scripted.ask({ toolCall: { toolCallId: "t1" }, options: ACP_PERMISSION_OPTIONS })).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
    await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { content: "a.txt" } })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } })
    scripted.finish()
    await settle()
    expect(kinds()).toEqual(["turn.started", "tool.started", "tool.done", "text.delta", "text.done", "turn.completed"])
    expect(permissions).toEqual(['bash:{"command":"ls"}'])
    expect(events.find((event) => event.type === "tool.done")).toMatchObject({ output: "a.txt" })
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })
  })

  test("plan maps to Copilot's #plan mode; HTTP MCP goes through ACP and local MCP goes through --additional-mcp-config without warning", async () => {
    const mcpServers: McpServer[] = [
      { type: "local", name: "fs", command: "npx", args: ["-y", "fs-server"], env: { ROOT: "/p" } },
      { type: "remote", name: "mi", url: "http://127.0.0.1:1/mcp/x", headers: {} },
    ]
    const { session, events, connects, copilot } = start({ agent: "plan", mcpServers })
    await session.prompt({ id: "msg_1", text: "plan it", files: [] })
    await settle()
    const scripted = copilot()
    expect(scripted.requests[0]!.params.clientCapabilities._meta["github.com/copilot"].interactive).toBe(true)
    expect(scripted.requests.find((request) => request.method === "session/set_mode")!.params).toMatchObject({ modeId: MODE("plan") })
    expect(scripted.requests.find((request) => request.method === "session/new")!.params.mcpServers).toEqual([
      { type: "http", name: "mi", url: "http://127.0.0.1:1/mcp/x", headers: [] },
    ])
    expect(connects[0]?.mcpServers).toEqual(mcpServers)
    expect(events.some((event) => event.type === "notice")).toBe(false)

    // args() injects local MCP servers via --additional-mcp-config and enables --sandbox + --add-dir when sandboxed.
    const args = new CopilotDriver().args({
      mcpServers,
      sandbox: { mode: "workspace-write", network: false, writable: ["/tmp/extra"] },
    })
    expect(args).toContain("--sandbox")
    expect(args.slice(args.indexOf("--add-dir"), args.indexOf("--add-dir") + 2)).toEqual(["--add-dir", "/tmp/extra"])
    const cfgIdx = args.indexOf("--additional-mcp-config")
    expect(cfgIdx).toBeGreaterThan(-1)
    expect(JSON.parse(args[cfgIdx + 1]!)).toEqual({
      mcpServers: {
        fs: { type: "local", command: "npx", args: ["-y", "fs-server"], env: { ROOT: "/p" }, tools: ["*"] },
      },
    })
    const cwdArgs = new CopilotDriver().args({
      directory: "/p",
      baseEnv: { HOME: "/custom-home" },
      mcpServers: [
        { type: "local", name: "tilde", command: "srv", args: [], env: {}, cwd: "~/work" },
        { type: "local", name: "rel", command: "srv", args: [], env: {}, cwd: "tools/mcp" },
      ],
    })
    expect(JSON.parse(cwdArgs[cwdArgs.indexOf("--additional-mcp-config") + 1]!)).toEqual({
      mcpServers: {
        tilde: { type: "local", command: "srv", args: [], cwd: path.resolve("/custom-home", "work"), tools: ["*"] },
        rel: { type: "local", command: "srv", args: [], cwd: path.resolve("/p", "tools/mcp"), tools: ["*"] },
      },
    })
    expect(copilotLocalMcpConfig([{ type: "remote", name: "mi", url: "http://127.0.0.1:1/mcp/x", headers: {} }])).toBeUndefined()
  })

  test("empty mcpServers omits --additional-mcp-config and sends mcpServers: [] in session/new and session/load", async () => {
    expect(new CopilotDriver().args({ mcpServers: [] })).not.toContain("--additional-mcp-config")

    const fresh = start({ mcpServers: [] })
    await fresh.session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    expect(fresh.connects[0]?.mcpServers).toBeUndefined()
    expect(fresh.copilot().requests.find((request) => request.method === "session/new")!.params.mcpServers).toEqual([])
    fresh.copilot().finish()
    await settle()

    const loaded = start({ resume: "c1", mcpServers: [] })
    await loaded.session.prompt({ id: "msg_2", text: "next", files: [] })
    await settle()
    expect(loaded.connects[0]?.mcpServers).toBeUndefined()
    expect(loaded.copilot().requests.find((request) => request.method === "session/load")!.params.mcpServers).toEqual([])
    loaded.copilot().finish()
    await settle()
  })

  test("toggling sandbox restarts Copilot so --sandbox takes effect on the next prompt", async () => {
    const { session, connects, copilot } = start()
    await session.prompt({ id: "msg_1", text: "first", files: [] })
    await settle()
    copilot().finish()
    await settle()
    expect(connects).toHaveLength(1)

    await session.configure({ sandbox: { mode: "workspace-write", network: false, writable: [] } })
    await session.prompt({ id: "msg_2", text: "second", files: [] })
    await settle()
    expect(connects).toHaveLength(2)
    expect(connects[1]?.sandbox).toMatchObject({ mode: "workspace-write" })
    copilot().finish()
    await settle()
  })

  test("subagent preset instructions are prepended to the first prompt for both user and project scopes", async () => {
    expect(new CopilotDriver().args()).toEqual(["--acp", "--no-auto-update", "--disable-client-telemetry"])
    for (const scope of ["user", "project"] as const) {
      const started = start({ customAgent: { ...SAMPLE_USER_AGENT, scope } })
      await started.session.prompt({ id: "msg_1", text: "hi", files: [] })
      await settle()
      const promptReq = started.copilot().requests.find((request) => request.method === "session/prompt")!
      expect(promptReq.params.prompt).toEqual([
        { type: "text", text: "Review." },
        { type: "text", text: "hi" },
      ])
      expect(started.events.some((event) => event.type === "notice")).toBe(false)
    }
  })

  test("a prompt sent mid-turn goes back to Mi's queue when Copilot does not advertise steering", async () => {
    const { session, events, copilot } = start()
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    await session.prompt({ id: "msg_2", text: "also", files: [] })
    await settle()
    expect(events).toContainEqual({ type: "prompt.dropped", promptId: "msg_2" })
    expect(copilot().methods().filter((method) => method === "session/prompt")).toHaveLength(1)
  })

  test("a prompt sent mid-turn steers via _session/steering when Copilot advertises steering support", async () => {
    const { runtime, lastAgent } = makeAcpRuntime(
      () =>
        new ScriptedAcpAgent({
          name: "Copilot",
          version: "1.0.129",
          sessionId: "c2",
          capabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {} } },
          initMeta: { steering: { supported: true } },
          sessionState,
        }),
      "/bin/copilot",
    )
    const driver = new CopilotDriver(runtime)
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/p", model: "gpt-5", agent: "build", access: "project" }, host)
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    await session.prompt({ id: "msg_2", text: "steer now", files: [] })
    await settle()
    expect(lastAgent().requests.find((r) => r.method === "_session/steering")?.params).toEqual({
      sessionId: "c2",
      prompt: [{ type: "text", text: "steer now" }],
    })
    expect(events).toContainEqual({ type: "prompt.delivered", promptId: "msg_2" })
    lastAgent().finish()
    await settle()
  })

  test("a stored session reopens with session/load, and the replayed history isn't this turn's output", async () => {
    const { session, kinds, copilot } = start({ resume: "c1" })
    await session.prompt({ id: "msg_1", text: "next", files: [] })
    await settle()
    expect(copilot().methods()).toContain("session/load")
    expect(kinds()).toEqual(["turn.started"])
  })

  test("a foreground task is a subagent: its chunks and tool calls go to it, its result finishes it", async () => {
    const { session, events, copilot } = start()
    await session.prompt({ id: "msg_1", text: "explore", files: [] })
    await settle()
    const scripted = copilot()
    await copilotEvent(scripted, "tool.execution_start", { toolCallId: "task1", toolName: "task" })
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "task1", title: "Explore", kind: "other", status: "in_progress", rawInput: { agent_type: "explore", prompt: "Find the tests", description: "Find tests" } })
    await copilotEvent(scripted, "subagent.started", { toolCallId: "task1" }, "agent-a")
    await copilotEvent(scripted, "assistant.message_delta", { deltaContent: "Looking" }, "agent-a")
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Looking" } })
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "g1", title: "Search", kind: "read", status: "completed", rawInput: { pattern: "*.test.ts" }, _meta: { "github.com/copilot": { agentId: "agent-a" } } })
    await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "task1", status: "completed", rawOutput: { content: "Found 3" } })
    await settle()
    expect(events).toContainEqual(expect.objectContaining({ type: "subagent.started", id: "task1", agent: "explore", title: "Find tests", prompt: "Find the tests" }))
    expect(events).toContainEqual({ type: "subagent.event", id: "task1", event: expect.objectContaining({ type: "text.delta", delta: "Looking" }) })
    expect(events).toContainEqual({ type: "subagent.event", id: "task1", event: expect.objectContaining({ type: "tool.started" }) })
    expect(events.filter((event) => event.type === "text.delta")).toHaveLength(0)
    expect(events).toContainEqual({ type: "subagent.done", id: "task1", outcome: "succeeded", summary: "Found 3" })
  })

  test("a background task runs past its launch and ends with subagent.completed; idle ends a turn Copilot started", async () => {
    const { session, events, kinds, copilot } = start()
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    const scripted = copilot()
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "task2", title: "Task", kind: "other", status: "completed", rawInput: { agent_type: "general", prompt: "Run the suite", mode: "background" } })
    scripted.finish()
    await settle()
    expect(events.some((event) => event.type === "subagent.done")).toBe(false)
    // The finished task wakes the agent with no prompt open.
    await copilotEvent(scripted, "subagent.completed", { toolCallId: "task2" }, "agent-b")
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Suite passed" } })
    await copilotEvent(scripted, "assistant.idle", {})
    await settle()
    expect(events).toContainEqual({ type: "subagent.done", id: "task2", outcome: "succeeded" })
    expect(kinds().slice(-4)).toEqual(["turn.started", "text.delta", "text.done", "turn.completed"])
  })

  test("interrupting cancels the turn and the background tasks it started", async () => {
    const { session, events, copilot } = start()
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    await copilot().update({ sessionUpdate: "tool_call", toolCallId: "task3", title: "Task", kind: "other", status: "completed", rawInput: { agent_type: "general", prompt: "Watch", mode: "background" } })
    await session.interrupt()
    await settle()
    expect(events).toContainEqual({ type: "subagent.done", id: "task3", outcome: "interrupted" })
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "interrupted" })
  })

  test("MCP calls are named by server and tool; report_intent is hidden", async () => {
    const { session, events, copilot } = start()
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    const scripted = copilot()
    await copilotEvent(scripted, "tool.execution_start", { toolCallId: "i1", toolName: "report_intent" })
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "i1", title: "Report intent", kind: "other", status: "completed", rawInput: { intent: "Exploring" } })
    await copilotEvent(scripted, "tool.execution_start", { toolCallId: "m1", toolName: "github-list_issues", mcpServerName: "github", mcpToolName: "list_issues" })
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "m1", title: "github-list_issues", kind: "read", status: "pending", rawInput: { repo: "a/b" } })
    await settle()
    const started = events.filter((event) => event.type === "tool.started")
    expect(started).toHaveLength(1)
    expect(started[0]).toMatchObject({ call: { name: "github_list_issues", native: { name: "mcp__github__list_issues" } } })
  })

  test("lost-session prompt failure restarts copilot cleanly before finishing the turn", async () => {
    const { session, events, copilot } = start()
    await session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    const first = copilot()
    first.fail(new RequestError(-32603, "session event delivery failed: session not found: c1"))
    await settle()
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", outcome: "failed" })
    await session.prompt({ id: "msg_2", text: "retry", files: [] })
    await settle()
    expect(copilot()).not.toBe(first)
    expect(copilot().methods()).toContain("session/load")
  })

  test("copilotTool task call normalizes native for subjectFor", () => {
    const call = copilotTool({
      toolCallId: "t-sub",
      kind: "other",
      rawInput: { agent_type: "explore", prompt: "Find auth", description: "Search auth" },
    })
    expect(call).toMatchObject({
      name: "task",
      input: { description: "Search auth", subagent_type: "explore", prompt: "Find auth" },
      native: { name: "task", input: { description: "Search auth", subagent_type: "explore", prompt: "Find auth" } },
    })
    expect(subjectFor(call.native.name, call.native.input, "/p")).toMatchObject({
      action: "subagent",
      resources: ["explore"],
    })
  })

  test("status: no sign-in says how to sign in; a 403 says Copilot CLI isn't enabled for the account", async () => {
    const signedOut = start({ failNew: new RequestError(-32000, "Authentication required") })
    expect(await signedOut.driver.status()).toMatchObject({ signedIn: false, problem: expect.stringContaining("copilot login") })
    const blocked = start({ failNew: new RequestError(-32603, '403 "unauthorized: not authorized to use this Copilot feature"', { category: "permission_denied", status: 403 }) })
    expect((await blocked.driver.status()).problem).toContain("isn't enabled for this account")
  })

  test("status lists Copilot's models and efforts", async () => {
    const { driver, copilot } = start()
    const status = await driver.status()
    expect(status).toMatchObject({ installed: true, signedIn: true, version: "1.0.124", defaultModel: "gpt-5" })
    expect(status.models.map((model) => model.id)).toEqual(["gpt-5", "claude-sonnet-4.5"])
    expect(status.models[0]!.variants).toEqual(["low", "medium", "high"])
    expect(copilot().methods()).toContain("session/close")
  })

  test("ask_user elicitation allows custom answers, marks defaults as (Recommended) first, and records question answers", async () => {
    const { session, events, forms, copilot } = start({
      answers: {
        db: "DuckDB",
        features: ["tests", "CustomLint"],
        cache: "false",
        retries: "3",
      },
    })
    await session.prompt({ id: "msg_1", text: "setup", files: [] })
    await settle()
    const scripted = copilot()
    expect(scripted.requests[0]!.params.clientCapabilities._meta["github.com/copilot"].events).toContain("elicitation.requested")

    const requestedSchema = {
      type: "object",
      properties: {
        db: {
          type: "string",
          title: "Database engine",
          description: "Choose the primary database",
          oneOf: [
            { const: "mysql", title: "MySQL" },
            { const: "pg", title: "PostgreSQL" },
            { const: "sqlite", title: "SQLite" },
          ],
          default: "pg",
        },
        features: {
          type: "array",
          title: "Features",
          items: {
            anyOf: [
              { const: "ci", title: "CI" },
              { const: "tests", title: "Unit tests" },
            ],
          },
          default: ["tests"],
        },
        cache: {
          type: "boolean",
          title: "Enable caching?",
          default: false,
        },
        retries: {
          type: "integer",
          title: "Max retries",
          default: 2,
        },
      },
    }

    await copilotEvent(scripted, "tool.execution_start", { toolCallId: "q1", toolName: "ask_user" })
    await scripted.update({
      sessionUpdate: "tool_call",
      toolCallId: "q1",
      title: "Asking user",
      kind: "other",
      status: "in_progress",
      rawInput: { message: "Pick your setup options.", requestedSchema },
    })
    await copilotEvent(scripted, "elicitation.requested", {
      requestId: "el1",
      toolCallId: "q1",
      message: "Pick your setup options.",
      mode: "form",
      requestedSchema,
    })

    const reply = await scripted.elicit({
      toolCallId: "q1",
      mode: "form",
      message: "Pick your setup options.",
      requestedSchema,
    })

    expect(forms).toEqual([
      {
        title: "Copilot asks",
        fields: [
          {
            key: "db",
            title: "Database engine",
            description: "Pick your setup options.\n\nChoose the primary database",
            required: false,
            type: "string",
            options: [
              { value: "pg", label: "PostgreSQL (Recommended)" },
              { value: "mysql", label: "MySQL" },
              { value: "sqlite", label: "SQLite" },
            ],
            custom: true,
          },
          {
            key: "features",
            title: "Features",
            required: false,
            type: "multiselect",
            options: [
              { value: "tests", label: "Unit tests (Recommended)" },
              { value: "ci", label: "CI" },
            ],
            custom: true,
            default: ["tests"],
          },
          {
            key: "cache",
            title: "Enable caching?",
            required: false,
            type: "string",
            options: [
              { value: "false", label: "No (Recommended)" },
              { value: "true", label: "Yes" },
            ],
            custom: true,
          },
          {
            key: "retries",
            title: "Max retries",
            required: false,
            type: "string",
            default: "2",
          },
        ],
      },
    ])
    expect(reply).toEqual({
      action: "accept",
      content: { db: "DuckDB", features: ["tests", "CustomLint"], cache: false, retries: 3 },
    })

    await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "q1", status: "completed" })
    scripted.finish()
    await settle()
    expect(events.find((event) => event.type === "tool.started")).toMatchObject({
      call: {
        name: "question",
        input: {
          questions: [
            { question: "Choose the primary database" },
            { question: "Features" },
            { question: "Enable caching?" },
            { question: "Max retries" },
          ],
        },
      },
    })
    expect(events.find((event) => event.type === "tool.done")).toMatchObject({
      id: "q1",
      metadata: { answers: [["DuckDB"], ["Unit tests", "CustomLint"], ["No"], ["3"]] },
    })
  })

  test("ask_user avoids double (Recommended) labels, passes freeform boolean/number answers as strings, and settles quietly", async () => {
    const { session, events, forms, copilot } = start({
      answers: { engine: "pg", ok: "Only on staging", limit: "unlimited" },
    })
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    const scripted = copilot()

    await copilotEvent(scripted, "tool.execution_start", { toolCallId: "q2", toolName: "ask_user" })
    await scripted.update({
      sessionUpdate: "tool_call",
      toolCallId: "q2",
      title: "Asking user",
      kind: "other",
      status: "in_progress",
      rawInput: { message: "Confirm" },
    })

    // Works even when Copilot omits toolCallId on elicitation/create.
    const reply = await scripted.elicit({
      mode: "form",
      message: "Confirm",
      requestedSchema: {
        type: "object",
        properties: {
          engine: {
            type: "string",
            oneOf: [
              { const: "mysql", title: "MySQL" },
              { const: "pg", title: "PostgreSQL (Recommended)" },
            ],
            default: "pg",
          },
          ok: { type: "boolean", title: "Proceed?" },
          limit: { type: "integer", title: "Limit" },
        },
      },
    })

    expect(forms[0]).toMatchObject({
      fields: [
        expect.objectContaining({
          key: "engine",
          options: [
            { value: "pg", label: "PostgreSQL (Recommended)" },
            { value: "mysql", label: "MySQL" },
          ],
          custom: true,
        }),
        expect.objectContaining({ key: "ok", custom: true }),
        expect.objectContaining({ key: "limit", type: "string" }),
      ],
    })
    expect(reply).toEqual({
      action: "accept",
      content: { engine: "pg", ok: "Only on staging", limit: "unlimited" },
    })

    // Left open at end_turn settles quietly without an Interrupted error.
    scripted.finish("end_turn")
    await settle()
    const done = events.find((event) => event.type === "tool.done")
    expect(done).toMatchObject({ id: "q2", output: "" })
    expect(done && "error" in done ? done.error : undefined).toBeUndefined()
  })

  test("external MCP elicitations stay strict instead of using ask_user freeform handling", async () => {
    const { session, forms, copilot } = start({ answers: { env: "prod" } })
    await session.prompt({ id: "msg_1", text: "deploy", files: [] })
    await settle()
    const scripted = copilot()

    await copilotEvent(scripted, "tool.execution_start", {
      toolCallId: "m_elicit",
      toolName: "github-deploy",
      mcpServerName: "github",
      mcpToolName: "deploy",
    })
    await copilotEvent(scripted, "elicitation.requested", {
      requestId: "el_mcp",
      toolCallId: "m_elicit",
      elicitationSource: "github",
      message: "Target environment",
      mode: "form",
    })

    const reply = await scripted.elicit({
      toolCallId: "m_elicit",
      mode: "form",
      message: "Target environment",
      requestedSchema: {
        type: "object",
        properties: {
          env: { type: "string", enum: ["staging", "prod"], default: "staging" },
        },
        required: ["env"],
      },
    })

    expect(forms[0]).toEqual({
      title: "Copilot asks",
      fields: [
        {
          key: "env",
          title: "env",
          description: "Target environment",
          required: true,
          type: "string",
          options: [
            { value: "staging", label: "staging" },
            { value: "prod", label: "prod" },
          ],
          custom: false,
          default: "staging",
        },
      ],
    })
    expect(reply).toEqual({ action: "accept", content: { env: "prod" } })
  })

  test("spawned Copilot subprocess gets session directory as cwd and PWD and uses window baseEnv instead of host env", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mi-copilot-env-"))
    const repoDir = path.join(root, "repo")
    const outFile = path.join(root, "captured.json")
    const helperJs = path.join(root, "capture.mjs")
    const script = path.join(root, "fake-copilot.sh")
    const prevHostOnly = process.env.MI_TEST_HOST_ONLY
    const prevHostPwd = process.env.PWD
    const prevHostOldPwd = process.env.OLDPWD
    process.env.MI_TEST_HOST_ONLY = "from-home-window"
    process.env.PWD = os.homedir()
    process.env.OLDPWD = "/stale/oldpwd"
    try {
      const { mkdirSync, readFileSync } = await import("node:fs")
      mkdirSync(repoDir, { recursive: true })
      writeFileSync(
        helperJs,
        [
          `import { writeFileSync } from "node:fs";`,
          `writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({`,
          `  cwd: process.cwd(),`,
          `  PWD: process.env.PWD,`,
          `  OLDPWD: process.env.OLDPWD ?? null,`,
          `  MI_TEST_HOST_ONLY: process.env.MI_TEST_HOST_ONLY ?? null,`,
          `  WINDOW_VAR: process.env.WINDOW_VAR ?? null,`,
          `  MI_MCP_URL: process.env.MI_MCP_URL ?? null,`,
          `}));`,
          `process.exit(0);`,
        ].join("\n"),
      )
      writeFileSync(script, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(helperJs)}\n`)
      chmodSync(script, 0o755)
      const driver = new CopilotDriver({ executable: () => script, killTimeoutMs: 50 })
      const { host } = createTestHost()
      const session = driver.start(
        {
          directory: repoDir,
          model: "default",
          agent: "build",
          access: "project",
          baseEnv: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: process.env.HOME ?? os.homedir(),
            PWD: os.homedir(),
            OLDPWD: "/window-old",
            MI_MCP_URL: "http://127.0.0.1:9999/mcp/leaked",
            WINDOW_VAR: "repo-window",
          },
          env: { MI_MCP_URL: "http://127.0.0.1:1234/mcp/session-token" },
        },
        host,
      )
      await session.prompt({ id: "msg_1", text: "hi", files: [] }).catch(() => {})
      await session.close()
      const captured = JSON.parse(readFileSync(outFile, "utf8")) as Record<string, string | null>
      const actual: Record<string, string | null> = { ...captured, cwd: realpathSync(captured.cwd!) }
      expect(actual).toEqual({
        cwd: realpathSync(repoDir),
        PWD: repoDir,
        OLDPWD: null,
        MI_TEST_HOST_ONLY: null,
        WINDOW_VAR: "repo-window",
        MI_MCP_URL: "http://127.0.0.1:1234/mcp/session-token",
      })
    } finally {
      if (prevHostOnly === undefined) delete process.env.MI_TEST_HOST_ONLY
      else process.env.MI_TEST_HOST_ONLY = prevHostOnly
      if (prevHostPwd === undefined) delete process.env.PWD
      else process.env.PWD = prevHostPwd
      if (prevHostOldPwd === undefined) delete process.env.OLDPWD
      else process.env.OLDPWD = prevHostOldPwd
      rmSync(root, { recursive: true, force: true })
    }
  })
})
