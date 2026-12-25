// The Cursor driver against a scripted ACP agent: binary discovery, auth handling, status probes, command args,
// mode mapping (`agent` / `plan`), turn lifecycle & single-use permissions, session/load reopen, tool mapping, and MCP.
import { describe, expect, test } from "bun:test"
import { RequestError } from "@agentclientprotocol/sdk"
import { CursorDriver, cursorTool, resolveCursorExecutable } from "../src/drivers/cursor"
import type { McpServer } from "../src/mcp"
import { subjectFor } from "../src/subject"
import {
  ACP_PERMISSION_OPTIONS,
  SAMPLE_MCP_SERVERS,
  ScriptedAcpAgent,
  createTestHost,
  makeAcpRuntime,
  settle,
  testNotInstalledContract,
  type ScriptedAcpOptions,
} from "./driver-testkit"

function cursorSessionState(currentModeId = "agent") {
  return {
    modes: {
      currentModeId,
      availableModes: [
        { id: "agent", name: "Agent" },
        { id: "plan", name: "Plan" },
        { id: "ask", name: "Ask" },
      ],
    },
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "claude-4.5-sonnet",
        options: [
          { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet" },
          { value: "gpt-5", name: "GPT-5" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ],
  }
}

function setup(
  options: {
    readonly agentOptions?: ScriptedAcpOptions
    readonly resume?: string
    readonly agent?: "build" | "plan"
    readonly model?: string
    readonly variant?: string
    readonly mcpServers?: ReadonlyArray<McpServer>
    readonly answer?: { allow: true } | { allow: false; message: string }
  } = {},
) {
  const { runtime, connects, agents, lastAgent } = makeAcpRuntime(
    () =>
      new ScriptedAcpAgent({
        name: "cursor-agent",
        version: "2026.1.0",
        sessionId: "cur-1",
        sessionState: () => cursorSessionState(),
        ...options.agentOptions,
      }),
    "/bin/cursor-agent",
  )
  const driver = new CursorDriver(runtime)
  const recorder = createTestHost(options.answer ? { answer: options.answer } : {})
  const session = driver.start(
    {
      directory: "/p",
      model: options.model ?? "claude-4.5-sonnet",
      ...(options.variant !== undefined ? { variant: options.variant } : {}),
      agent: options.agent ?? "build",
      access: "project",
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
    },
    recorder.host,
  )
  return { driver, session, ...recorder, connects, agents, lastAgent }
}

describe("Cursor driver", () => {
  testNotInstalledContract("Cursor", () => new CursorDriver({ executable: () => undefined }), "cursor-agent")

  test("binary discovery prefers cursor-agent and falls back to agent", () => {
    expect(resolveCursorExecutable((bin) => (bin === "cursor-agent" ? "/usr/bin/cursor-agent" : "/usr/bin/agent"))).toBe("/usr/bin/cursor-agent")
    expect(resolveCursorExecutable((bin) => (bin === "agent" ? "/usr/bin/agent" : null))).toBe("/usr/bin/agent")
    expect(resolveCursorExecutable(() => null)).toBeUndefined()
  })

  test("args starts `acp` and never passes --force or --yolo", () => {
    const args = new CursorDriver({ executable: () => "/bin/cursor-agent" }).args()
    expect(args).toEqual(["acp"])
    expect(args).not.toContain("--force")
    expect(args).not.toContain("-f")
    expect(args).not.toContain("--yolo")
  })

  test("status probe: ready with models and efforts, display-less, never calls cursor_login authenticate", async () => {
    const { driver, connects, lastAgent } = setup({
      agentOptions: {
        authMethods: [{ id: "cursor_login", name: "Cursor Login" }],
      },
    })
    const status = await driver.status()
    expect(status).toMatchObject({
      installed: true,
      signedIn: true,
      version: "2026.1.0",
      defaultModel: "claude-4.5-sonnet",
    })
    expect(status.models.map((model) => model.id)).toEqual(["claude-4.5-sonnet", "gpt-5"])
    expect(status.models[0]!.variants).toEqual(["low", "medium", "high"])
    expect(connects[0]!.display).toBe(false)
    // Calling authenticate({ methodId: "cursor_login" }) launches browser OAuth when signed out;
    // Cursor ACP already loads stored login / CURSOR_API_KEY on startup and rejects session/new if signed out.
    expect(lastAgent().methods()).toEqual(["initialize", "session/new", "session/close"])
  })

  test("listNative: runs display-less and never calls cursor_login authenticate", async () => {
    const { driver, connects, lastAgent } = setup({
      agentOptions: {
        authMethods: [{ id: "cursor_login", name: "Cursor Login" }],
        capabilities: { sessionCapabilities: { list: {} } },
        onListSessions: () => ({
          sessions: [{ sessionId: "cur-old", title: "Old chat", cwd: "/p", updatedAt: "2026-04-01T00:00:00Z" }],
        }),
      },
    })
    const listed = await driver.listNative({ directory: "/p", limit: 10 })
    expect(listed).toEqual([{ id: "cur-old", title: "Old chat", directory: "/p", updated: Date.parse("2026-04-01T00:00:00Z") }])
    expect(connects[0]!.display).toBe(false)
    expect(lastAgent().methods()).toEqual(["initialize", "session/list"])
  })

  test("status probe: signed-out from session/new reports sign-in instructions without calling authenticate", async () => {
    const viaAuthRequired = setup({
      agentOptions: {
        authMethods: [{ id: "cursor_login", name: "Cursor Login" }],
        failNew: new RequestError(-32000, "Authentication required. Please run 'cursor-agent login' first."),
      },
    })
    expect(await viaAuthRequired.driver.status()).toMatchObject({
      installed: true,
      signedIn: false,
      models: [],
      problem: "Cursor is not signed in. Run `cursor-agent login` (or set CURSOR_API_KEY), then try again.",
    })
    expect(viaAuthRequired.connects[0]!.display).toBe(false)
    expect(viaAuthRequired.lastAgent().methods()).toEqual(["initialize", "session/new"])

    const viaSession = setup({
      agentOptions: {
        failNew: new RequestError(-32603, "Not logged in. Set CURSOR_API_KEY or run cursor-agent login."),
      },
    })
    expect(await viaSession.driver.status()).toMatchObject({
      installed: true,
      signedIn: false,
      problem: expect.stringContaining("cursor-agent login"),
    })

    const otherError = setup({
      agentOptions: {
        failNew: new RequestError(-32603, "Backend unavailable"),
      },
    })
    const failed = await otherError.driver.status()
    expect(failed.signedIn).toBeUndefined()
    expect(failed.problem).toBe("Backend unavailable")
  })

  test("mode mapping: build maps to Cursor `agent` mode and plan maps to `plan` mode", async () => {
    // Session starts in `ask`, so build mode must switch to `agent`.
    const build = setup({
      agent: "build",
      agentOptions: { sessionState: () => cursorSessionState("ask") },
    })
    await build.session.prompt({ id: "msg_1", text: "implement", files: [] })
    await settle()
    expect(build.lastAgent().requests.find((request) => request.method === "session/set_mode")?.params).toMatchObject({ modeId: "agent" })

    const plan = setup({ agent: "plan" })
    await plan.session.prompt({ id: "msg_2", text: "plan it", files: [] })
    await settle()
    expect(plan.lastAgent().requests.find((request) => request.method === "session/set_mode")?.params).toMatchObject({ modeId: "plan" })
  })

  test("turn lifecycle, single-use permissions (never allow_always), mid-turn drop, and interrupt", async () => {
    const { session, events, kinds, permissions, lastAgent } = setup({
      model: "gpt-5",
      variant: "high",
    })
    await session.prompt({ id: "msg_1", text: "check repo", files: [] })
    await settle()
    const scripted = lastAgent()
    expect(scripted.requests.find((request) => request.method === "session/set_config_option" && request.params.configId === "model")?.params).toMatchObject({ value: "gpt-5" })
    expect(scripted.requests.find((request) => request.method === "session/set_config_option" && request.params.configId === "reasoning_effort")?.params).toMatchObject({ value: "high" })

    // Mid-turn prompt drops back to Mi's queue.
    await session.prompt({ id: "msg_queued", text: "later", files: [] })
    expect(events).toContainEqual({ type: "prompt.dropped", promptId: "msg_queued" })

    await scripted.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking" } })
    await scripted.update({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "shell",
      kind: "execute",
      status: "pending",
      rawInput: { command: "git status" },
    })
    expect(await scripted.ask({ toolCall: { toolCallId: "t1" }, options: ACP_PERMISSION_OPTIONS })).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    })
    // Without a single-use option, Mi cancels rather than picking allow_always.
    expect(
      await scripted.ask({
        toolCall: { toolCallId: "t1" },
        options: [{ optionId: "always", name: "Always allow", kind: "allow_always" }],
      }),
    ).toEqual({ outcome: { outcome: "cancelled" } })

    await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { output: "clean", exitCode: 0 } })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All clean" } })
    scripted.finish()
    await settle()

    expect(permissions).toEqual(['bash:{"command":"git status"}', 'bash:{"command":"git status"}'])
    expect(kinds()).toEqual([
      "turn.started",
      "prompt.dropped",
      "reasoning.delta",
      "reasoning.done",
      "tool.started",
      "tool.done",
      "text.delta",
      "text.done",
      "turn.completed",
    ])
    expect(events.find((event) => event.type === "tool.done")).toMatchObject({ id: "t1", output: "clean", metadata: { exit: 0, output: "clean" } })
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })

    // Interrupting a subsequent turn sends session/cancel and finishes as interrupted.
    await session.prompt({ id: "msg_2", text: "long task", files: [] })
    await settle()
    await session.interrupt()
    await settle()
    expect(scripted.cancelled).toBe(1)
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "interrupted" })
  })

  test("rejected permission selects reject_once", async () => {
    const { session, lastAgent } = setup({ answer: { allow: false, message: "Denied" } })
    await session.prompt({ id: "msg_1", text: "rm", files: [] })
    await settle()
    const scripted = lastAgent()
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "t2", title: "shell", kind: "execute", status: "pending", rawInput: { command: "rm -rf /" } })
    expect(await scripted.ask({ toolCall: { toolCallId: "t2" }, options: ACP_PERMISSION_OPTIONS })).toEqual({
      outcome: { outcome: "selected", optionId: "no" },
    })
  })

  test("reopen uses session/load and skips replayed history updates", async () => {
    const { session, kinds, lastAgent } = setup({
      resume: "cur-old",
      agentOptions: {
        replayOnLoad: [
          { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old prompt" } },
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old reply" } },
        ],
      },
    })
    await session.prompt({ id: "msg_1", text: "continue", files: [] })
    await settle()
    expect(lastAgent().methods()).toContain("session/load")
    expect(lastAgent().requests.find((request) => request.method === "session/load")?.params).toMatchObject({ sessionId: "cur-old" })
    expect(kinds()).toEqual(["turn.started"])
  })

  test("forwards local and remote MCP servers in ACP shape", async () => {
    const { session, lastAgent } = setup({ mcpServers: SAMPLE_MCP_SERVERS })
    await session.prompt({ id: "msg_1", text: "use mcp", files: [] })
    await settle()
    expect(lastAgent().requests.find((request) => request.method === "session/new")?.params.mcpServers).toEqual([
      { name: "fs", command: "npx", args: ["-y", "fs-server"], env: [{ name: "ROOT", value: "/p" }] },
      { type: "http", name: "api", url: "https://example.com/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ])
  })

  test("maps Cursor ACP tools to OpenCode tool names", () => {
    expect(cursorTool({ toolCallId: "1", title: "shell", kind: "execute", rawInput: { command: "bun test", description: "Run tests" } })).toMatchObject({
      name: "bash",
      input: { command: "bun test", description: "Run tests" },
      native: { name: "bash", input: { command: "bun test" } },
    })
    expect(cursorTool({ toolCallId: "2", title: "read_file", kind: "read", rawInput: { path: "src/app.ts", offset: 10, limit: 20 } })).toMatchObject({
      name: "read",
      input: { path: "src/app.ts", offset: 10, limit: 20 },
    })
    expect(cursorTool({ toolCallId: "3", title: "write_file", kind: "edit", rawInput: { path: "src/new.ts", fileText: "export {}\n" } })).toMatchObject({
      name: "write",
      input: { path: "src/new.ts", content: "export {}\n" },
    })
    expect(cursorTool({ toolCallId: "4", title: "str_replace", kind: "edit", rawInput: { file_path: "src/app.ts" } })).toMatchObject({
      name: "edit",
      input: { path: "src/app.ts" },
    })
    expect(cursorTool({ toolCallId: "5", title: "glob_file_search", kind: "search", rawInput: { globPattern: "**/*.ts", target_directory: "src" } })).toMatchObject({
      name: "glob",
      input: { pattern: "**/*.ts", path: "src" },
    })
    expect(cursorTool({ toolCallId: "6", title: "grep", kind: "search", rawInput: { pattern: "CursorDriver", path: "packages/core" } })).toMatchObject({
      name: "grep",
      input: { pattern: "CursorDriver", path: "packages/core" },
    })
    expect(cursorTool({ toolCallId: "7", title: "web_fetch", kind: "fetch", rawInput: { url: "https://cursor.com/docs" } })).toMatchObject({
      name: "webfetch",
      input: { url: "https://cursor.com/docs" },
    })
    // URL-less web_fetch stays webfetch (unverifiable in subjectFor) rather than falling through to websearch.
    const urlLessFetch = cursorTool({ toolCallId: "7b", title: "web_fetch", kind: "fetch", rawInput: {} })
    expect(urlLessFetch).toMatchObject({
      name: "webfetch",
      input: { url: "" },
      native: { name: "webfetch", input: { url: "" } },
    })
    expect(subjectFor(urlLessFetch.native.name, urlLessFetch.native.input, "/p")).toMatchObject({
      action: "webfetch",
      unverifiable: expect.stringContaining("URL"),
    })
    expect(cursorTool({ toolCallId: "8", title: "web_search", kind: "fetch", rawInput: { search_term: "cursor acp" } })).toMatchObject({
      name: "websearch",
      input: { query: "cursor acp" },
    })
    const taskCall = cursorTool({
      toolCallId: "9",
      title: "task",
      kind: "other",
      rawInput: { description: "Audit tests", subagent_type: "explore", prompt: "Inspect tests", model: "gpt-5" },
    })
    expect(taskCall).toMatchObject({
      name: "task",
      input: { description: "Audit tests", subagent_type: "explore", prompt: "Inspect tests", model: "gpt-5" },
      native: { name: "task", input: { description: "Audit tests", subagent_type: "explore", prompt: "Inspect tests", model: "gpt-5" } },
    })
    expect(subjectFor(taskCall.native.name, taskCall.native.input, "/p")).toMatchObject({ action: "subagent", resources: ["explore"] })
    expect(
      cursorTool({
        toolCallId: "10",
        title: "updateTodos",
        kind: "other",
        rawInput: {
          todos: [
            { content: "Write driver", status: "completed" },
            { content: "Run tests", status: "inProgress" },
          ],
        },
      }),
    ).toMatchObject({
      name: "todowrite",
      input: {
        todos: [
          { content: "Write driver", status: "completed" },
          { content: "Run tests", status: "in_progress" },
        ],
      },
    })
    expect(cursorTool({ toolCallId: "11", title: "mcp_my_srv_list_items", rawInput: { page: 1 } }, ["my_srv"])).toMatchObject({
      name: "my_srv_list_items",
      input: { page: 1 },
      native: { name: "mcp__my_srv__list_items", input: { page: 1 } },
    })
    expect(cursorTool({ toolCallId: "12", title: "mcp__github__list_issues", rawInput: { repo: "a/b" } })).toMatchObject({
      name: "github_list_issues",
      input: { repo: "a/b" },
      native: { name: "mcp__github__list_issues", input: { repo: "a/b" } },
    })
    expect(
      cursorTool({
        toolCallId: "13",
        title: "mcp",
        rawInput: { providerIdentifier: "linear", toolName: "get_issue", args: { id: "ENG-1" } },
      }),
    ).toMatchObject({
      name: "linear_get_issue",
      input: { id: "ENG-1" },
      native: { name: "mcp__linear__get_issue", input: { id: "ENG-1" } },
    })
    // Falls back to kindTool for descriptive titles, and namedTool for unknown tools.
    expect(cursorTool({ toolCallId: "14", title: "Read package.json", kind: "read", locations: [{ path: "/p/package.json" }] })).toMatchObject({
      name: "read",
      input: { path: "/p/package.json" },
    })
    expect(cursorTool({ toolCallId: "15", title: "custom_tool", kind: "other", rawInput: { x: 1 } })).toMatchObject({
      name: "custom_tool",
      input: { x: 1 },
      native: { name: "custom_tool", input: { x: 1 } },
    })
  })
})
