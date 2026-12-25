// The Kiro driver against a scripted ACP agent and fake CLI probes: args safety, status/whoami probing,
// autopilot-off & late model/effort settings, single-use permissions with Kiro request metadata, custom
// `_kiro.dev/*` notifications, `_kiro/session/compact`, `_session/steer` + note stripping, subagents,
// `fetch_cloud_config` filtering, tool mapping, session/load reopen, and session/fork.
import { describe, expect, test } from "bun:test"
import { RequestError } from "@agentclientprotocol/sdk"
import { KiroDriver, kiroTool, parseKiroWhoami, type KiroRuntime } from "../src/drivers/kiro"
import { subjectFor } from "../src/subject"
import {
  ACP_PERMISSION_OPTIONS,
  SAMPLE_MCP_SERVERS,
  SAMPLE_USER_AGENT,
  ScriptedAcpAgent,
  createTestHost,
  makeAcpRuntime,
  settle,
  testNotInstalledContract,
  type ScriptedAcpOptions,
} from "./driver-testkit"

function kiroSessionState(overrides: Record<string, unknown> = {}) {
  return {
    modes: {
      currentModeId: "kiro_default",
      availableModes: [
        { id: "kiro_default", name: "Default" },
        { id: "plan", name: "Plan" },
      ],
    },
    configOptions: [
      {
        id: "autopilot",
        name: "Autopilot",
        type: "select",
        currentValue: "on",
        options: [
          { value: "on", name: "On" },
          { value: "off", name: "Off" },
        ],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "auto",
        options: [
          { value: "auto", name: "Auto" },
          { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
        ],
      },
      {
        id: "effortLevel",
        name: "Effort",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ],
    ...overrides,
  }
}

function startKiro(options: {
  scripted?: ScriptedAcpOptions
  extraRuntime?: Partial<KiroRuntime>
  resume?: string
  agent?: "build" | "plan"
  model?: string
  variant?: string
  mcpServers?: typeof SAMPLE_MCP_SERVERS
  customAgent?: typeof SAMPLE_USER_AGENT
  answer?: { allow: true } | { allow: false; message: string }
} = {}) {
  const { runtime, connects, agents, lastAgent } = makeAcpRuntime(
    () =>
      new ScriptedAcpAgent({
        name: "kiro",
        version: "3.13.0",
        sessionId: "k1",
        sessionState: () => kiroSessionState(),
        ...options.scripted,
      }),
    "/bin/kiro-cli",
  )
  const driver = new KiroDriver({ ...runtime, ...options.extraRuntime })
  const testHost = createTestHost(options.answer ? { answer: options.answer } : {})
  const session = driver.start(
    {
      directory: "/p",
      model: options.model ?? "claude-sonnet-4.6",
      variant: options.variant ?? "high",
      agent: options.agent ?? "build",
      access: "project",
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
      ...(options.customAgent ? { customAgent: options.customAgent } : {}),
    },
    testHost.host,
  )
  return { driver, session, ...testHost, connects, agents, lastAgent }
}

describe("Kiro driver", () => {
  testNotInstalledContract("Kiro", () => new KiroDriver({ executable: () => undefined }), "kiro-cli")

  test("args use V3 engine with cli auth, never pass --trust-all-tools / -a / --agent, and prepend subagent preset instructions", async () => {
    const driver = new KiroDriver({ executable: () => "/bin/kiro-cli" })
    const args = driver.args()
    expect(args).toEqual(["acp", "--agent-engine=v3", "--auth-method=cli"])
    expect(args).not.toContain("--trust-all-tools")
    expect(args).not.toContain("-a")
    expect(args).not.toContain("--agent")

    const { session, events, lastAgent } = startKiro({ customAgent: SAMPLE_USER_AGENT })
    await session.prompt({ id: "m1", text: "hi", files: [] })
    await settle()
    const promptReq = lastAgent().requests.find((request) => request.method === "session/prompt")!
    expect(promptReq.params.prompt).toEqual([
      { type: "text", text: "Review." },
      { type: "text", text: "hi" },
    ])
    expect(events.some((e) => e.type === "notice")).toBe(false)
  })

  test("CLI status probe checks whoami first: signed out skips --list-models; signed in returns version, account, models & effort variants", async () => {
    const calls: string[][] = []
    const signedOut = new KiroDriver({
      executable: () => "/bin/kiro-cli",
      env: () => ({}),
      run: async (args) => {
        calls.push([...args])
        if (args[0] === "--version") return { code: 0, stdout: "kiro-cli 3.13.0\n", stderr: "" }
        if (args[0] === "whoami") return { code: 1, stdout: '{"account":null}\n', stderr: "" }
        throw new Error(`unexpected call: ${args.join(" ")}`)
      },
    })
    const outStatus = await signedOut.status()
    expect(outStatus).toMatchObject({
      installed: true,
      signedIn: false,
      version: "3.13.0",
      models: [],
      problem: expect.stringContaining("kiro-cli login"),
    })
    expect(calls.some((c) => c.includes("--list-models"))).toBe(false)

    const ready = new KiroDriver({
      executable: () => "/bin/kiro-cli",
      env: () => ({}),
      run: async (args) => {
        if (args[0] === "--version") return { code: 0, stdout: "kiro-cli 3.13.0\n", stderr: "" }
        if (args[0] === "whoami") {
          return {
            code: 0,
            stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\nProfile: default\n',
            stderr: "",
          }
        }
        if (args[0] === "chat") {
          return {
            code: 0,
            stdout: JSON.stringify({
              default_model: "claude-sonnet-4.6",
              models: [
                { model_id: "auto", model_name: "Auto" },
                { model_id: "claude-sonnet-4.6", model_name: "Claude Sonnet 4.6" },
              ],
            }),
            stderr: "",
          }
        }
        return { code: 1, stdout: "", stderr: "" }
      },
    })
    const okStatus = await ready.status()
    expect(okStatus).toMatchObject({
      installed: true,
      signedIn: true,
      version: "3.13.0",
      account: "dev@example.com",
      defaultModel: "claude-sonnet-4.6",
    })
    expect(okStatus.models).toEqual([
      { id: "auto", name: "Auto" },
      { id: "claude-sonnet-4.6", name: "Claude Sonnet 4.6", variants: ["low", "medium", "high", "max"], defaultVariant: "high" },
    ])

    expect(parseKiroWhoami({ code: 0, stdout: '{"accountType":"ApiKey","email":null}\n', stderr: "" }, {})).toEqual({
      status: "authenticated",
      account: "Kiro API key",
    })
    expect(parseKiroWhoami({ code: 0, stdout: "{}\n", stderr: "" }, { KIRO_API_KEY: "secret" })).toEqual({
      status: "authenticated",
      account: "Kiro API key",
    })
  })

  test("ACP status probe lists models with effortLevel variants and distinguishes model errors from sign-in errors", async () => {
    const ok = startKiro()
    const status = await ok.driver.status()
    expect(status).toMatchObject({ installed: true, signedIn: true, version: "3.13.0", defaultModel: "auto" })
    expect(status.models[1]).toMatchObject({ id: "claude-sonnet-4.6", variants: ["low", "medium", "high"] })
    expect(ok.lastAgent().methods()).toContain("session/close")

    const signedOut = startKiro({ scripted: { failNew: new RequestError(-32000, "Authentication required") } })
    expect(await signedOut.driver.status()).toMatchObject({ signedIn: false, problem: expect.stringContaining("kiro-cli login") })

    // Kiro uses -32000 for unavailable models too; it must NOT be rewritten to a sign-in error.
    const modelErr = new RequestError(-32000, "The model 'bad' is not available. Please select a different model and try again.")
    expect(ok.driver.isSignInError(modelErr)).toBe(false)
    expect(ok.driver.problemOf(modelErr)).toContain("The model 'bad' is not available")
  })

  test("turn lifecycle: forces autopilot off, sets model/effort/plan mode, forwards stdio & HTTP MCP, and enforces single-use permissions", async () => {
    const { session, events, kinds, permissions, permissionCalls, lastAgent } = startKiro({
      agent: "plan",
      mcpServers: SAMPLE_MCP_SERVERS,
    })
    await session.prompt({ id: "m1", text: "inspect", files: [] })
    await settle()
    const agent = lastAgent()

    expect(agent.requests[0]!.params.clientCapabilities._meta).toEqual({ kiro: { hooks: { enabled: true, v2: true } } })
    expect(agent.requests.find((r) => r.method === "session/new")!.params.mcpServers).toEqual([
      { name: "fs", command: "npx", args: ["-y", "fs-server"], env: [{ name: "ROOT", value: "/p" }] },
      { type: "http", name: "api", url: "https://example.com/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ])

    const configWrites = agent.requests.filter((r) => r.method === "session/set_config_option").map((r) => r.params)
    expect(configWrites).toEqual([
      { sessionId: "k1", configId: "autopilot", value: "off" },
      { sessionId: "k1", configId: "model", value: "claude-sonnet-4.6" },
      { sessionId: "k1", configId: "effortLevel", value: "high" },
    ])
    expect(agent.requests.find((r) => r.method === "session/set_mode")!.params).toEqual({ sessionId: "k1", modeId: "plan" })

    // Permission with request-level _meta.kiro consent & tool rawInput: only selects allow_once (never allow_always).
    await agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Run command",
      status: "pending",
      rawInput: { command: "git status --short" },
    })
    const cmdReply = await agent.ask({
      toolCall: { toolCallId: "t1", title: "Run command" },
      _meta: { kiro: { toolId: "execute_bash", consent: { capability: "execute_bash", resource: "stale" } } },
      options: ACP_PERMISSION_OPTIONS,
    })
    expect(cmdReply).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
    expect(permissions[0]).toBe('bash:{"command":"git status --short"}')

    // Consent-only fs_write without tool rawInput/locations still surfaces _meta.kiro.consent.resource.
    const writeReply = await agent.ask({
      toolCall: { toolCallId: "t-write", title: "Write File" },
      _meta: { kiro: { toolId: "fs_write", consent: { capability: "fs_write", resource: "probe.txt" } } },
      options: ACP_PERMISSION_OPTIONS,
    })
    expect(writeReply).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
    expect(permissions[1]).toBe('edit:{"path":"probe.txt"}')

    // End-of-turn turn_approval card surfaces deduplicated file paths and aligns with subjectFor("edit").
    const reviewReply = await agent.ask({
      toolCall: { toolCallId: "turn_review", title: "Review changes" },
      _meta: {
        kiro: {
          type: "turn_approval",
          files: [{ path: "/p/a.ts" }, { path: "file:///p/a.ts" }, { path: "/p/b.ts" }],
        },
      },
      options: ACP_PERMISSION_OPTIONS,
    })
    expect(reviewReply).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
    expect(permissionCalls[2]).toMatchObject({
      name: "edit",
      input: { path: "/p/a.ts" },
      native: { name: "edit", input: { path: "/p/a.ts", paths: ["/p/b.ts"] } },
    })

    // Deep-merges _meta.kiro across tool_call and request_permission without clobbering toolId.
    await agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "t-merge",
      title: "Run git",
      status: "pending",
      _meta: { kiro: { toolId: "execute_bash" } },
    })
    await agent.ask({
      toolCall: { toolCallId: "t-merge", title: "Run git" },
      _meta: { kiro: { consent: { resource: "git diff" } } },
      options: ACP_PERMISSION_OPTIONS,
    })
    expect(permissionCalls[3]).toMatchObject({
      name: "bash",
      input: { command: "git diff" },
      native: { name: "bash", input: { command: "git diff" } },
    })

    await agent.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { content: "clean" } })
    await agent.update({ sessionUpdate: "tool_call_update", toolCallId: "t-merge", status: "completed", rawOutput: { content: "" } })
    await agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All good" } })
    agent.finish()
    await settle()

    expect(kinds()).toEqual(["turn.started", "tool.started", "tool.started", "tool.done", "tool.done", "text.delta", "text.done", "turn.completed"])
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })
  })

  test("handles late autopilot, deferred model, & effortLevel config options and session/set_model fallback", async () => {
    // Late autopilot, model, & effortLevel: session/new omits all three, initial model write is rejected/deferred,
    // then config_option_update delivers all three.
    let rejectModelOnce = true
    const late = startKiro({
      model: "claude-opus-4.7",
      variant: "xhigh",
      scripted: {
        sessionState: () => ({ configOptions: [] }),
        onSetConfigOption: ({ configId }) => {
          if (configId === "model" && rejectModelOnce) {
            rejectModelOnce = false
            throw new RequestError(-32602, "Model not ready yet")
          }
          return { configOptions: [] }
        },
      },
    })
    await late.session.prompt({ id: "m1", text: "hi", files: [] })
    await settle()
    const lateAgent = late.lastAgent()
    expect(lateAgent.requests.find((r) => r.method === "session/set_config_option")!.params).toEqual({
      sessionId: "k1",
      configId: "model",
      value: "claude-opus-4.7",
    })
    await lateAgent.update({
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "autopilot",
          name: "Autopilot",
          type: "select",
          currentValue: "on",
          options: [
            { value: "on", name: "On" },
            { value: "off", name: "Off" },
          ],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "auto",
          options: [
            { value: "auto", name: "Auto" },
            { value: "claude-opus-4.7", name: "Claude Opus 4.7" },
          ],
        },
        {
          id: "effortLevel",
          name: "Effort",
          type: "select",
          currentValue: "high",
          options: [
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra High" },
          ],
        },
      ],
    })
    await settle()
    expect(lateAgent.requests.filter((r) => r.method === "session/set_config_option").map((r) => r.params)).toEqual([
      { sessionId: "k1", configId: "model", value: "claude-opus-4.7" },
      { sessionId: "k1", configId: "autopilot", value: "off" },
      { sessionId: "k1", configId: "model", value: "claude-opus-4.7" },
      { sessionId: "k1", configId: "effortLevel", value: "xhigh" },
    ])

    // Legacy models state uses session/set_model.
    const legacy = startKiro({
      model: "claude-sonnet-4.6",
      scripted: {
        sessionState: () => ({
          configOptions: [],
          models: { currentModelId: "auto", availableModels: [{ modelId: "auto" }, { modelId: "claude-sonnet-4.6" }] },
        }),
      },
    })
    await legacy.session.prompt({ id: "m1", text: "hi", files: [] })
    await settle()
    expect(legacy.lastAgent().requests.find((r) => r.method === "session/set_model")!.params).toEqual({
      sessionId: "k1",
      modelId: "claude-sonnet-4.6",
    })
  })

  test("handles Kiro custom notifications (_kiro.dev/metadata, compaction/status, commands/options) and _kiro/session/compact", async () => {
    const compactCalls: unknown[] = []
    const { session, events, lastAgent } = startKiro({
      model: "auto",
      scripted: {
        capabilities: {
          loadSession: true,
          sessionCapabilities: { close: {} },
          _meta: { kiro: { extensionMethods: ["_kiro/session/compact"] } },
        },
        onRequest: (method, params) => {
          if (method === "_kiro/session/compact") {
            compactCalls.push(params)
            return { success: true }
          }
          throw new RequestError(-32601, `Method not found: ${method}`)
        },
      },
    })

    // Cold compact() opens the session via ensure() and flushes settings before calling _kiro/session/compact.
    await session.compact("c0")
    await settle()
    expect(compactCalls).toEqual([{ sessionId: "k1" }])
    expect(lastAgent().requests.filter((r) => r.method === "session/set_config_option").map((r) => r.params)).toContainEqual({
      sessionId: "k1",
      configId: "autopilot",
      value: "off",
    })

    await session.prompt({ id: "m1", text: "hi", files: [] })
    await settle()
    const scripted = lastAgent()

    await scripted.notify("_kiro.dev/metadata", { sessionId: "k1", contextUsagePercentage: 25, contextWindow: 100_000 })
    await scripted.notify("_kiro.dev/compaction/status", { sessionId: "k1", status: "started" })
    await scripted.notify("_kiro.dev/compaction/status", { sessionId: "k1", status: "completed", summary: "Compacted 12 messages" })
    await scripted.notify("_kiro.dev/commands/options", {
      sessionId: "k1",
      commands: [{ name: "/review", description: "Review diff" }],
    })
    scripted.finish()
    await settle()

    expect(events).toContainEqual({
      type: "usage",
      context: { input: 25_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      contextWindow: 100_000,
    })
    expect(events).toContainEqual({ type: "compaction", status: "started", auto: true })
    expect(events).toContainEqual({ type: "compaction", status: "completed", auto: true, summary: "Compacted 12 messages" })
    expect(events).toContainEqual({ type: "commands", commands: [{ name: "review", description: "Review diff" }] })

    await session.compact("c1")
    await settle()
    expect(compactCalls).toEqual([{ sessionId: "k1" }, { sessionId: "k1" }])
    expect(events.slice(-4)).toEqual([
      { type: "turn.started", promptId: "c1" },
      { type: "compaction", status: "started" },
      { type: "compaction", status: "completed" },
      { type: "turn.completed", outcome: "succeeded" },
    ])
  })

  test("filters fetch_cloud_config, routes invoke_sub_agent frames, and steers via _session/steer while stripping/flushing steering notes", async () => {
    const steerCalls: unknown[] = []
    const { session, events, lastAgent } = startKiro({
      model: "auto",
      scripted: {
        onRequest: (method, params) => {
          if (method === "_session/steer") {
            steerCalls.push(params)
            return { queued: true, messageId: "steer-1" }
          }
          throw new RequestError(-32601, `Method not found: ${method}`)
        },
      },
    })
    await session.prompt({ id: "m1", text: "go", files: [] })
    await settle()
    const scripted = lastAgent()

    // Cloud config fetch is hidden.
    await scripted.update({
      sessionUpdate: "tool_call",
      toolCallId: "cc1",
      title: "Fetch cloud config",
      kind: "fetch",
      status: "completed",
      _meta: { kiro: { toolId: "fetch_cloud_config" } },
    })

    // Subagent invocation + child frame routing.
    await scripted.update({
      sessionUpdate: "tool_call",
      toolCallId: "sub-call-1",
      title: "invoke_sub_agent",
      kind: "other",
      status: "in_progress",
      rawInput: { name: "explorer", prompt: "Find tests" },
      _meta: { kiro: { kind: "agent-subtask", agentSubtaskId: "sub-1" } },
    })
    await scripted.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Searching..." },
      _meta: { kiro: { agentSubtaskId: "sub-1" } },
    })
    await scripted.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "sub-call-1",
      status: "completed",
      rawOutput: "Found 5 tests",
    })

    // Mid-turn steer: text-only uses _session/steer; attachment prompt drops back to queue.
    await session.prompt({ id: "m2", text: "focus on core", files: [] })
    await session.prompt({ id: "m3", text: "see image", files: [{ path: "/p/a.png", mime: "image/png" }] })
    await scripted.update({
      sessionUpdate: "session_info_update",
      _meta: { kiro: { kind: "steering_injected", messageId: "steer-1" } },
    })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Focused! [STEER" } })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ING steer-1: done]tail [ST" } })
    scripted.finish()
    await settle()

    expect(events.filter((e) => e.type === "tool.started" && e.call.id === "cc1")).toHaveLength(0)
    expect(events).toContainEqual(expect.objectContaining({ type: "subagent.started", id: "sub-1", agent: "explorer", prompt: "Find tests" }))
    expect(events).toContainEqual({ type: "subagent.event", id: "sub-1", event: expect.objectContaining({ type: "text.delta", delta: "Searching..." }) })
    expect(events).toContainEqual({ type: "subagent.done", id: "sub-1", outcome: "succeeded", summary: "Found 5 tests" })
    expect(steerCalls).toEqual([{ sessionId: "k1", message: "focus on core" }])
    expect(events).toContainEqual({ type: "prompt.delivered", promptId: "m2" })
    expect(events).toContainEqual({ type: "prompt.dropped", promptId: "m3" })
    // Trailing partial prefix `[ST` was flushed on finishTurn rather than dropped.
    const doneText = events.find((e) => e.type === "text.done") as { text: string } | undefined
    expect(doneText?.text).toBe("Focused! tail [ST")
    expect(doneText?.text).not.toContain("[STEERING")

    // Also flushes held prefix on closeParts() (before a tool call) and on steering_cleared.
    await session.prompt({ id: "m4", text: "again", files: [] })
    await settle()
    await scripted.update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "steering_injected" } } })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Before tool [ST" } })
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "t-after", title: "execute_bash", status: "completed", rawInput: { command: "true" } })
    await scripted.update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "steering_injected" } } })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Keep [STE" } })
    await scripted.update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "steering_cleared" } } })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "P]" } })
    scripted.finish()
    await settle()
    const doneTexts = events.filter((e) => e.type === "text.done").map((e) => (e as { text: string }).text)
    expect(doneTexts.slice(-2)).toEqual(["Before tool [ST", "Keep [STEP]"])
  })

  test("listNative skips ACP spawn when CLI whoami reports signed out", async () => {
    let connected = false
    const driver = new KiroDriver({
      executable: () => "/bin/kiro-cli",
      env: () => ({}),
      run: async (args) => {
        if (args[0] === "whoami") return { code: 1, stdout: '{"account":null}\n', stderr: "" }
        throw new Error(`unexpected: ${args.join(" ")}`)
      },
      connect: () => {
        connected = true
        throw new Error("should not spawn ACP when whoami is signed out")
      },
    })
    expect(await driver.listNative({ directory: "/p", limit: 10 })).toEqual([])
    expect(connected).toBe(false)
  })

  test("reopens sessions with session/load (skipping replayed history) and forks via session/fork", async () => {
    const { driver, session, kinds, lastAgent } = startKiro({
      resume: "k1",
      scripted: {
        replayOnLoad: [
          { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old prompt" } },
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old reply" } },
        ],
      },
    })
    await session.prompt({ id: "m1", text: "continue", files: [] })
    await settle()
    expect(lastAgent().methods()).toContain("session/load")
    expect(kinds()).toEqual(["turn.started"])

    const forkedId = await driver.fork({ directory: "/p", id: "k1" })
    expect(forkedId).toBe("k1-fork")
    expect(lastAgent().requests.find((r) => r.method === "session/fork")!.params).toEqual({
      sessionId: "k1",
      cwd: "/p",
      mcpServers: [],
    })
  })

  test("maps Kiro tools and aligns native shapes with subjectFor() permission rules", () => {
    const bash = kiroTool({ toolCallId: "1", title: "execute_bash", rawInput: { command: "ls -la" } })
    expect(bash).toMatchObject({ name: "bash", input: { command: "ls -la" }, native: { name: "bash", input: { command: "ls -la" } } })
    expect(subjectFor(bash.native.name, bash.native.input, "/p")).toMatchObject({ action: "shell", resources: ["ls -la"] })

    const read = kiroTool({ toolCallId: "2", title: "fs_read", rawInput: { operations: [{ mode: "Line", path: "/p/a.ts" }, { mode: "Line", path: "/outside/secret.env" }] } })
    expect(read).toMatchObject({ name: "read", input: { path: "/p/a.ts" }, native: { name: "read", input: { path: "/p/a.ts", paths: ["/outside/secret.env"] } } })
    expect(subjectFor(read.native.name, read.native.input, "/p")).toMatchObject({
      action: "read",
      resources: ["a.ts", "/outside/secret.env"],
      external: ["/outside/*"],
    })

    const write = kiroTool({ toolCallId: "3", title: "fs_write", rawInput: { command: "create", path: "/p/new.ts" } })
    expect(write).toMatchObject({ name: "write", input: { path: "/p/new.ts" }, native: { name: "write", input: { path: "/p/new.ts" } } })
    expect(subjectFor(write.native.name, write.native.input, "/p")).toMatchObject({ action: "edit", resources: ["new.ts"], external: [] })

    const edit = kiroTool({ toolCallId: "4", title: "fs_write", rawInput: { command: "str_replace", path: "/outside/a.ts" } })
    expect(edit).toMatchObject({ name: "edit", input: { path: "/outside/a.ts" }, native: { name: "edit", input: { path: "/outside/a.ts" } } })
    expect(subjectFor(edit.native.name, edit.native.input, "/p")).toMatchObject({
      action: "edit",
      resources: ["/outside/a.ts"],
      external: ["/outside/*"],
    })

    const review = kiroTool({
      toolCallId: "4b",
      title: "Review",
      _meta: { kiro: { type: "turn_approval", files: [{ path: "/p/a.ts" }, { path: "/outside/b.ts" }] } },
    })
    expect(subjectFor(review.native.name, review.native.input, "/p")).toMatchObject({
      action: "edit",
      resources: ["a.ts", "/outside/b.ts"],
      external: ["/outside/*"],
    })

    const grep = kiroTool({ toolCallId: "5", title: "grep", rawInput: { pattern: "TODO", path: "/p" } })
    expect(grep).toMatchObject({ name: "grep", input: { pattern: "TODO", path: "/p" } })
    expect(subjectFor(grep.native.name, grep.native.input, "/p")).toMatchObject({ action: "grep", resources: ["TODO"] })

    const glob = kiroTool({ toolCallId: "6", title: "glob", rawInput: { pattern: "**/*.ts", path: "/p" } })
    expect(glob).toMatchObject({ name: "glob", input: { pattern: "**/*.ts", path: "/p" } })
    expect(subjectFor(glob.native.name, glob.native.input, "/p")).toMatchObject({ action: "glob", resources: ["**/*.ts"] })

    const fetch = kiroTool({ toolCallId: "7", title: "web_fetch", rawInput: { url: "https://example.com" } })
    expect(fetch).toMatchObject({ name: "webfetch", input: { url: "https://example.com" } })
    expect(subjectFor(fetch.native.name, fetch.native.input, "/p")).toMatchObject({ action: "webfetch", resources: ["https://example.com"] })

    const search = kiroTool({ toolCallId: "8", title: "web_search", rawInput: { query: "kiro acp" } })
    expect(search).toMatchObject({ name: "websearch", input: { query: "kiro acp" } })
    expect(subjectFor(search.native.name, search.native.input, "/p")).toMatchObject({ action: "websearch", resources: ["kiro acp"] })

    expect(kiroTool({ toolCallId: "9", title: "use_aws", kind: "other", rawInput: { service: "s3" } })).toMatchObject({
      name: "use_aws",
      input: { service: "s3" },
    })

    const mcp = kiroTool({
      toolCallId: "10",
      title: "@github/list_issues",
      kind: "other",
      rawInput: { tool_id: "github::list_issues", arguments: { repo: "a/b" } },
      _meta: { kiro: { serverName: "github" } },
    })
    expect(mcp).toMatchObject({
      name: "github_list_issues",
      input: { repo: "a/b" },
      native: { name: "mcp__github__list_issues", input: { repo: "a/b" } },
    })
    expect(subjectFor(mcp.native.name, mcp.native.input, "/p")).toMatchObject({ action: "github_list_issues", resources: ["*"] })

    const sub = kiroTool({
      toolCallId: "11",
      title: "invoke_sub_agent",
      rawInput: { name: "reviewer", prompt: "Check PR" },
    })
    expect(sub).toMatchObject({
      name: "task",
      input: { subagent_type: "reviewer", prompt: "Check PR" },
      native: { name: "task", input: { subagent_type: "reviewer", prompt: "Check PR" } },
    })
    expect(subjectFor(sub.native.name, sub.native.input, "/p")).toMatchObject({ action: "subagent", resources: ["reviewer"] })
  })
})
