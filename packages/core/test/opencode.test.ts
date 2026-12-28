// The OpenCode ACP driver against a scripted ACP agent: settings/modes/efforts, OPENCODE_CONFIG_CONTENT ask-all
// permission gating, `_session/steering`, `session/resume`, native `session/fork`, `session/list` / `readNative`,
// `opencode/session/child_update` subagent mirroring, tool mapping, and status probing.
import { describe, expect, test } from "bun:test"
import { RequestError } from "@agentclientprotocol/sdk"
import type { StartAgent } from "../src/agents"
import { mergeOpenCodePermissionConfig, OPENCODE_SIGN_IN, OpenCodeDriver, openCodeTool } from "../src/drivers/opencode"
import type { McpServer } from "../src/mcp"
import { subjectFor } from "../src/subject"
import {
  ACP_PERMISSION_OPTIONS,
  createTestHost,
  makeAcpRuntime,
  SAMPLE_MCP_SERVERS,
  SAMPLE_USER_AGENT,
  ScriptedAcpAgent,
  settle,
  testNotInstalledContract,
} from "./driver-testkit"

function sessionState(options: { models?: Array<{ value: string; name: string }>; modes?: Array<{ value: string; name: string }> } = {}) {
  const models = options.models ?? [
    { value: "anthropic/claude-sonnet-4-6", name: "Anthropic / Claude Sonnet 4.6" },
    { value: "opencode/deepseek-v4.1-flash-free", name: "OpenCode / DeepSeek Free" },
  ]
  const modes = options.modes ?? [
    { value: "build", name: "Build" },
    { value: "plan", name: "Plan" },
  ]
  return {
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: models[0]?.value ?? "",
        options: models,
      },
      {
        id: "effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: "default",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
          { value: "default", name: "Default" },
        ],
      },
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: modes[0]?.value ?? "build",
        options: modes,
      },
    ],
  }
}

function start(
  options: {
    resume?: string
    agent?: "build" | "plan"
    model?: string
    variant?: string
    mcpServers?: McpServer[]
    customAgent?: StartAgent
    modes?: Array<{ value: string; name: string }>
    models?: Array<{ value: string; name: string }>
    onSteering?: (params: unknown) => Record<string, unknown>
    steeringSupported?: boolean
  } = {},
) {
  const { runtime, connects, lastAgent } = makeAcpRuntime(
    () =>
      new ScriptedAcpAgent({
        name: "OpenCode",
        version: "2.6.7",
        sessionId: "ses_oc1",
        capabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: false },
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { close: {}, delete: {}, fork: {}, list: {}, resume: {} },
          _meta: { "opencode/child-session-updates": true },
        },
        initMeta: options.steeringSupported === false ? {} : { steering: { supported: true } },
        sessionState: () => sessionState({ models: options.models, modes: options.modes }),
        onSteering: options.onSteering,
      }),
    "/usr/sbin/opencode",
  )
  const driver = new OpenCodeDriver(runtime)
  const { host, events, kinds, permissions } = createTestHost()
  const session = driver.start(
    {
      directory: "/p",
      model: options.model ?? "opencode/deepseek-v4.1-flash-free",
      variant: options.variant ?? "high",
      agent: options.agent ?? "build",
      access: "project",
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
      ...(options.customAgent ? { customAgent: options.customAgent } : {}),
    },
    host,
  )
  return { driver, session, events, kinds, permissions, connects, opencode: lastAgent }
}

describe("OpenCode ACP helpers", () => {
  test("mergeOpenCodePermissionConfig enforces ask-all while preserving other user keys", () => {
    expect(JSON.parse(mergeOpenCodePermissionConfig())).toEqual({
      permission: { "*": "ask", todowrite: "allow", question: "allow" },
    })
    expect(
      JSON.parse(
        mergeOpenCodePermissionConfig(JSON.stringify({ theme: "dark", permission: { bash: "allow" }, provider: { x: {} } })),
      ),
    ).toEqual({
      theme: "dark",
      provider: { x: {} },
      permission: { "*": "ask", todowrite: "allow", question: "allow" },
    })
    expect(JSON.parse(mergeOpenCodePermissionConfig("{not json"))).toEqual({
      permission: { "*": "ask", todowrite: "allow", question: "allow" },
    })
  })

  test("openCodeTool maps OpenCode tool names cleanly to Mi canonical tools and permission subjects", () => {
    const shell = openCodeTool({ toolCallId: "1", name: "shell", kind: "execute", rawInput: { command: "git status" } })
    expect(shell).toMatchObject({ name: "bash", input: { command: "git status" } })
    expect(subjectFor(shell.native.name, shell.native.input, "/p")).toMatchObject({ action: "shell", resources: ["git status"] })

    const glob = openCodeTool({ toolCallId: "2", name: "glob", kind: "search", rawInput: { pattern: "**/*.ts", path: "src" } })
    expect(glob).toMatchObject({ name: "glob", input: { pattern: "**/*.ts", path: "src" } })

    const write = openCodeTool({ toolCallId: "3", name: "write", kind: "edit", rawInput: { filePath: "/p/a.ts", content: "x" } })
    expect(write).toMatchObject({ name: "write", input: { path: "/p/a.ts", content: "x" } })
    expect(subjectFor(write.native.name, write.native.input, "/p")).toMatchObject({ action: "edit", resources: ["a.ts"] })

    const sub = openCodeTool({
      toolCallId: "4",
      name: "subagent",
      kind: "think",
      rawInput: { agent: "explore", description: "Find tests", prompt: "List tests" },
    })
    expect(sub).toMatchObject({ name: "task", input: { subagent_type: "explore", description: "Find tests", prompt: "List tests" } })

    const mcp = openCodeTool({ toolCallId: "5", name: "mcp_github_list_prs", kind: "other", rawInput: { repo: "mi" } }, ["github"])
    expect(mcp).toMatchObject({ name: "github_list_prs", native: { name: "mcp__github__list_prs" } })
  })
})

describe("OpenCodeDriver (ACP)", () => {
  testNotInstalledContract("OpenCode", () => new OpenCodeDriver({ executable: () => undefined }), "opencode")

  test("runs a turn with model/effort config, local+HTTP MCP servers, single-use permission, exit code, and usage", async () => {
    const { session, events, kinds, permissions, opencode } = start({ mcpServers: SAMPLE_MCP_SERVERS })
    await session.prompt({ id: "msg_1", text: "check status", files: [] })
    await settle()
    const scripted = opencode()
    expect(scripted.methods()).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ])
    expect(scripted.requests[0]!.params.clientCapabilities._meta).toEqual({ "opencode/child-session-updates": true })
    expect(scripted.requests[1]!.params.mcpServers).toEqual([
      { name: "fs", command: "npx", args: ["-y", "fs-server"], env: [{ name: "ROOT", value: "/p" }] },
      { type: "http", name: "api", url: "https://example.com/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ])
    expect(scripted.requests[2]!.params).toMatchObject({ configId: "model", value: "opencode/deepseek-v4.1-flash-free" })
    expect(scripted.requests[3]!.params).toMatchObject({ configId: "effort", value: "high" })

    await scripted.update({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      name: "shell",
      title: "git status",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "git status" },
    })
    expect(await scripted.ask({ toolCall: { toolCallId: "t1", name: "shell", kind: "execute" }, options: ACP_PERMISSION_OPTIONS })).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    })
    await scripted.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "clean\n" } }],
      rawOutput: { metadata: { exit: 0 } },
    })
    await scripted.update({ sessionUpdate: "session_info_update", title: "Status check" })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All clean." } })
    await scripted.update({ sessionUpdate: "usage_update", used: 4200, size: 200000, cost: { amount: 0.01, currency: "USD" } })
    scripted.finish()
    await settle()

    expect(permissions).toEqual(['bash:{"command":"git status"}'])
    expect(kinds()).toEqual(["turn.started", "tool.started", "tool.done", "title", "text.delta", "usage", "text.done", "turn.completed"])
    expect(events.find((e) => e.type === "usage")).toMatchObject({ context: { input: 4200 }, contextWindow: 200000, cost: 0.01 })
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })
  })

  test("propagates non-zero exit from OpenCode rawOutput.metadata.exit as tool error", async () => {
    const { session, events, opencode } = start()
    await session.prompt({ id: "msg_1", text: "run", files: [] })
    await settle()
    const scripted = opencode()
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "t1", name: "shell", title: "false", kind: "execute", status: "in_progress", rawInput: { command: "false" } })
    await scripted.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "boom" } }],
      rawOutput: { metadata: { exit: 2 } },
    })
    scripted.finish()
    await settle()
    expect(events.find((e) => e.type === "tool.done")).toMatchObject({ id: "t1", error: "Exit code 2", metadata: { exit: 2 } })
  })

  test("steers a running turn via _session/steering when advertised, and queues if promptRequired while busy", async () => {
    const { session, events, opencode } = start()
    await session.prompt({ id: "msg_1", text: "start", files: [] })
    await settle()
    const scripted = opencode()

    await session.prompt({ id: "msg_2", text: "actually focus on tests", files: [] })
    await settle()

    const steerReq = scripted.requests.find((r) => r.method === "_session/steering")
    expect(steerReq?.params).toEqual({
      sessionId: "ses_oc1",
      prompt: [{ type: "text", text: "actually focus on tests" }],
    })
    expect(events).toContainEqual({ type: "prompt.delivered", promptId: "msg_2" })
    expect(scripted.methods().filter((m) => m === "session/prompt")).toHaveLength(1)

    scripted.finish()
    await settle()
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })
  })

  test("plan mode switches to OpenCode's plan mode, or activates planFallback when plan agent is disabled", async () => {
    const native = start({ agent: "plan" })
    await native.session.prompt({ id: "msg_1", text: "plan", files: [] })
    await settle()
    expect(native.opencode().requests.find((r) => r.method === "session/set_config_option" && r.params.configId === "mode")?.params).toMatchObject({
      value: "plan",
    })
    expect(native.session.planFallback).toBe(false)

    const fallback = start({ agent: "plan", modes: [{ value: "build", name: "Build" }] })
    await fallback.session.prompt({ id: "msg_1", text: "plan", files: [] })
    await settle()
    expect(fallback.session.planFallback).toBe(true)
  })

  test("reopens stored sessions via session/resume and forks natively via session/fork", async () => {
    const { driver, session, opencode } = start({ resume: "ses_existing" })
    await session.prompt({ id: "msg_1", text: "continue", files: [] })
    await settle()
    expect(opencode().methods()).toContain("session/resume")
    expect(opencode().methods()).not.toContain("session/load")

    const forkedId = await driver.fork({ directory: "/p", id: "ses_existing" })
    expect(forkedId).toBe("ses_oc1-fork")
  })

  test("mirrors native subagents via opencode/session/child_update and links toolCallId", async () => {
    const { session, events, opencode } = start()
    await session.prompt({ id: "msg_1", text: "delegate", files: [] })
    await settle()
    const scripted = opencode()

    await scripted.update({
      sessionUpdate: "tool_call",
      toolCallId: "call_sub",
      name: "subagent",
      title: "subagent",
      kind: "think",
      status: "in_progress",
      rawInput: { agent: "explore", description: "Check auth", prompt: "Inspect auth" },
    })
    await scripted.notify("opencode/session/child_update", {
      rootSessionId: "ses_oc1",
      childSessionId: "ses_child_1",
      parentSessionId: "ses_oc1",
      title: "Check auth",
      type: "status",
      status: "created",
    })
    await scripted.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_sub",
      status: "completed",
      rawOutput: { metadata: { sessionID: "ses_child_1", status: "running" } },
    })
    await scripted.notify("opencode/session/child_update", {
      rootSessionId: "ses_oc1",
      childSessionId: "ses_child_1",
      parentSessionId: "ses_oc1",
      title: "Check auth",
      type: "update",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Looks solid" } },
    })
    await scripted.notify("opencode/session/child_update", {
      rootSessionId: "ses_oc1",
      childSessionId: "ses_child_1",
      parentSessionId: "ses_oc1",
      title: "Check auth",
      type: "status",
      status: "completed",
    })
    await settle()

    expect(events).toContainEqual(expect.objectContaining({ type: "subagent.started", id: "ses_child_1", title: "Check auth" }))
    expect(events).toContainEqual(expect.objectContaining({ type: "subagent.updated", id: "ses_child_1", toolCallId: "call_sub", agent: "explore" }))
    expect(events).toContainEqual({
      type: "subagent.event",
      id: "ses_child_1",
      event: expect.objectContaining({ type: "text.delta", delta: "Looks solid" }),
    })
    expect(events).toContainEqual({ type: "subagent.done", id: "ses_child_1", outcome: "succeeded", summary: "Looks solid" })
  })

  test("prepends custom agent instructions on first prompt and probes models (deleting throwaway session)", async () => {
    const { driver, session, opencode } = start({ customAgent: SAMPLE_USER_AGENT })
    await session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    expect(opencode().requests.find((r) => r.method === "session/prompt")!.params.prompt).toEqual([
      { type: "text", text: "Review." },
      { type: "text", text: "hi" },
    ])

    const status = await driver.status({ refresh: true })
    expect(status).toMatchObject({ installed: true, signedIn: true, version: "2.6.7", defaultModel: "anthropic/claude-sonnet-4-6" })
    expect(status.models).toHaveLength(2)
    expect(opencode().methods()).toContain("session/delete")
  })

  test("status reports signedIn: false with OPENCODE_SIGN_IN when no models or auth error", async () => {
    const empty = start({ models: [] })
    const s1 = await empty.driver.status({ refresh: true })
    expect(s1).toMatchObject({ installed: true, signedIn: false, models: [], problem: OPENCODE_SIGN_IN })

    const { runtime } = makeAcpRuntime(
      () => new ScriptedAcpAgent({ name: "OpenCode", version: "2.6.7", failNew: new RequestError(-32000, "opencode auth login") }),
      "/usr/sbin/opencode",
    )
    const s2 = await new OpenCodeDriver(runtime).status({ refresh: true })
    expect(s2).toMatchObject({ installed: true, signedIn: false, models: [], problem: OPENCODE_SIGN_IN })
  })

  test("merges OPENCODE_CONFIG_CONTENT from window baseEnv instead of host process.env", async () => {
    const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const root = mkdtempSync(path.join(os.tmpdir(), "mi-opencode-env-"))
    const repoDir = path.join(root, "repo")
    const outFile = path.join(root, "captured.json")
    const helperJs = path.join(root, "capture.mjs")
    const script = path.join(root, "fake-opencode.sh")
    const prevHostCfg = process.env.OPENCODE_CONFIG_CONTENT
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: "host/window1" })
    try {
      mkdirSync(repoDir, { recursive: true })
      writeFileSync(
        helperJs,
        [
          `import { writeFileSync } from "node:fs";`,
          `writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({`,
          `  PWD: process.env.PWD,`,
          `  cfg: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}"),`,
          `}));`,
          `process.exit(0);`,
        ].join("\n"),
      )
      writeFileSync(script, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(helperJs)}\n`)
      chmodSync(script, 0o755)
      const driver = new OpenCodeDriver({ executable: () => script, killTimeoutMs: 50 })
      const { host } = createTestHost()
      const session = driver.start(
        {
          directory: repoDir,
          model: "default",
          agent: "build",
          access: "project",
          baseEnv: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "repo/window2" }),
          },
        },
        host,
      )
      await session.prompt({ id: "msg_1", text: "hi", files: [] }).catch(() => {})
      await session.close()
      expect(JSON.parse(readFileSync(outFile, "utf8"))).toEqual({
        PWD: repoDir,
        cfg: {
          model: "repo/window2",
          permission: { "*": "ask", todowrite: "allow", question: "allow" },
        },
      })

      // When window baseEnv omits OPENCODE_CONFIG_CONTENT, host process.env must not leak into it.
      const cleanSession = driver.start(
        {
          directory: repoDir,
          model: "default",
          agent: "build",
          access: "project",
          baseEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        },
        host,
      )
      await cleanSession.prompt({ id: "msg_2", text: "hi", files: [] }).catch(() => {})
      await cleanSession.close()
      expect(JSON.parse(readFileSync(outFile, "utf8"))).toEqual({
        PWD: repoDir,
        cfg: {
          permission: { "*": "ask", todowrite: "allow", question: "allow" },
        },
      })
    } finally {
      if (prevHostCfg === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
      else process.env.OPENCODE_CONFIG_CONTENT = prevHostCfg
      rmSync(root, { recursive: true, force: true })
    }
  })
})
