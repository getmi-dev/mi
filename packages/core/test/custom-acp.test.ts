// Custom ACP harness config parsing and CustomAcpDriver/CustomAcpSession contract tests: config validation,
// binary resolution, turn lifecycle, single-use permissions, reopen/steering/auth/mode/model/MCP options.
import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Core } from "../src/core"
import { CustomAcpDriver, parseCustomHarnesses, type CustomAcpConfig } from "../src/drivers/custom-acp"
import type { McpServer } from "../src/mcp"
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

function makeConfig(overrides: Partial<CustomAcpConfig> = {}): CustomAcpConfig {
  return {
    id: "kimi",
    name: "Kimi Code",
    binary: "kimi",
    args: ["acp"],
    env: {},
    signIn: "Run `kimi login`.",
    buildMode: "default",
    reopen: "load",
    steers: false,
    alwaysSetModel: false,
    httpMcpOnly: false,
    ...overrides,
  }
}

function startCustom(
  options: {
    config?: Partial<CustomAcpConfig>
    agentOptions?: ScriptedAcpOptions
    resume?: string
    agent?: "build" | "plan"
    model?: string
    variant?: string
    mcpServers?: ReadonlyArray<McpServer>
    hostOptions?: Parameters<typeof createTestHost>[0]
  } = {},
) {
  const { runtime, connects, agents, lastAgent } = makeAcpRuntime(() => new ScriptedAcpAgent(options.agentOptions), "/bin/kimi")
  const driver = new CustomAcpDriver(makeConfig(options.config), runtime)
  const testHost = createTestHost(options.hostOptions)
  const session = driver.start(
    {
      directory: "/p",
      model: options.model ?? "m1",
      ...(options.variant ? { variant: options.variant } : {}),
      agent: options.agent ?? "build",
      access: "project",
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
    },
    testHost.host,
  )
  return { driver, session, connects, agents, lastAgent, ...testHost }
}

describe("parseCustomHarnesses", () => {
  test("parses valid entries with explicit fields, defaults, env, and skips disabled entries", () => {
    const result = parseCustomHarnesses({
      kimi: {
        name: "Kimi Code",
        command: ["kimi", "acp", "--stdio"],
        env: { KIMI_API_KEY: "secret" },
        signIn: "Run `kimi login`.",
        buildMode: "agent",
        reopen: "resume",
        steers: true,
        alwaysSetModel: true,
        httpMcpOnly: true,
        authMethodId: "oauth-device",
        enabled: true,
      },
      minimal: {
        command: ["my-acp"],
        mcp: "cli",
      },
      disabled: {
        command: ["disabled-acp"],
        enabled: false,
      },
    })

    expect(result).toEqual({
      invalid: 0,
      harnesses: [
        {
          id: "kimi",
          name: "Kimi Code",
          binary: "kimi",
          args: ["acp", "--stdio"],
          env: { KIMI_API_KEY: "secret" },
          signIn: "Run `kimi login`.",
          buildMode: "agent",
          reopen: "resume",
          steers: true,
          alwaysSetModel: true,
          httpMcpOnly: true,
          authMethodId: "oauth-device",
        },
        {
          id: "minimal",
          name: "minimal",
          binary: "my-acp",
          args: [],
          env: {},
          signIn: "minimal is not signed in. Sign in with `my-acp`, then try again.",
          buildMode: "default",
          reopen: "load",
          steers: false,
          alwaysSetModel: false,
          httpMcpOnly: false,
        },
      ],
    })
  })

  test("allows settings-only overrides for built-in harness IDs while still rejecting custom-harness fields", () => {
    const reserved = new Set(["claude", "codex", "antigravity", "copilot"])
    const valid = parseCustomHarnesses(
      {
        copilot: { mcp: "cli" },
        claude: { mcp: "native" },
        codex: {},
        kimi: { command: ["kimi", "acp"], mcp: "cli" },
      },
      reserved,
    )
    expect(valid.invalid).toBe(0)
    expect(valid.harnesses.map((item) => item.id)).toEqual(["kimi"])

    const invalid = parseCustomHarnesses(
      {
        copilot: { mcp: "off" },
        claude: { mcp: "cli", extra: true },
        kimi: { command: ["kimi", "acp"], mcp: "off" },
      },
      reserved,
    )
    expect(invalid.invalid).toBe(3)
    expect(invalid.harnesses).toEqual([])
  })

  test("rejects reserved IDs and counts invalid entries and root shapes", () => {
    const reserved = new Set(["claude", "codex", "antigravity", "copilot"])
    const result = parseCustomHarnesses(
      {
        claude: { command: ["claude", "acp"] },
        copilot: { command: ["copilot", "--acp"], enabled: false },
        "bad id": { command: ["x"] },
        notObject: "kimi",
        emptyCmd: { command: [] },
        blankBin: { command: ["   "] },
        stringCmd: { command: "kimi acp" },
        badEnv: { command: ["kimi"], env: { N: 1 } },
        badReopen: { command: ["kimi"], reopen: "attach" },
        badSteers: { command: ["kimi"], steers: "yes" },
        badAlwaysSetModel: { command: ["kimi"], alwaysSetModel: 1 },
        badHttpMcpOnly: { command: ["kimi"], httpMcpOnly: "true" },
        badEnabled: { command: ["kimi"], enabled: "false" },
        blankName: { command: ["kimi"], name: "   " },
        blankAuth: { command: ["kimi"], authMethodId: "" },
        good: { command: ["droid", "acp"] },
      },
      reserved,
    )
    expect(result.invalid).toBe(15)
    expect(result.harnesses.map((item) => item.id)).toEqual(["good"])

    expect(parseCustomHarnesses(undefined)).toEqual({ harnesses: [], invalid: 0 })
    expect(parseCustomHarnesses(null)).toEqual({ harnesses: [], invalid: 0 })
    expect(parseCustomHarnesses(["kimi"])).toEqual({ harnesses: [], invalid: 1 })
    expect(parseCustomHarnesses("kimi")).toEqual({ harnesses: [], invalid: 1 })
    expect(parseCustomHarnesses(42)).toEqual({ harnesses: [], invalid: 1 })
  })
})

describe("CustomAcpDriver", () => {
  testNotInstalledContract(
    "CustomAcpDriver",
    () => new CustomAcpDriver(makeConfig({ binary: "definitely-missing-acp-bin" }), { executable: () => undefined }),
    "definitely-missing-acp-bin",
  )

  test("args, env, and binary detection for explicit paths and PATH commands", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mi-custom-acp-test-"))
    try {
      const execPath = path.join(dir, "my-acp")
      const nonExecPath = path.join(dir, "not-exec")
      writeFileSync(execPath, "#!/bin/sh\nexit 0\n")
      chmodSync(execPath, 0o755)
      writeFileSync(nonExecPath, "plain")
      chmodSync(nonExecPath, 0o644)

      const executableDriver = new CustomAcpDriver(makeConfig({ binary: execPath, args: ["acp", "--verbose"], env: { TOKEN: "abc" } }))
      expect(executableDriver.args()).toEqual(["acp", "--verbose"])
      expect(executableDriver.env()).toEqual({ TOKEN: "abc" })
      expect(executableDriver.known()).toMatchObject({ installed: true })

      const nonExecDriver = new CustomAcpDriver(makeConfig({ binary: nonExecPath }))
      expect(nonExecDriver.known()).toMatchObject({ installed: false })

      const dirDriver = new CustomAcpDriver(makeConfig({ binary: dir }))
      expect(dirDriver.known()).toMatchObject({ installed: false })

      const missingPathDriver = new CustomAcpDriver(makeConfig({ binary: path.join(dir, "missing") }))
      expect(missingPathDriver.known()).toMatchObject({ installed: false })

      const pathDriver = new CustomAcpDriver(makeConfig({ binary: "sh" }))
      expect(pathDriver.known()).toMatchObject({ installed: true })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("turn lifecycle, tool mapping, and single-use permissions only", async () => {
    let allowNext = true
    const { driver, session, events, kinds, permissions, lastAgent } = startCustom({
      hostOptions: {
        onPermission: async () => (allowNext ? { allow: true } : { allow: false, message: "Denied" }),
      },
    })

    // Direct mapTool coverage for ACP kind and named/MCP fallbacks.
    expect(driver.mapTool({ toolCallId: "k1", kind: "execute", rawInput: { command: "ls" } })).toMatchObject({ name: "bash", input: { command: "ls" } })
    expect(driver.mapTool({ toolCallId: "k2", title: "mcp_fs_read", rawInput: { path: "a" } }, ["fs"])).toMatchObject({
      name: "fs_read",
      native: { name: "mcp__fs__read" },
    })
    expect(driver.mapTool({ toolCallId: "k3", rawInput: { x: 1 } })).toMatchObject({ name: "tool", input: { x: 1 } })

    await session.prompt({ id: "msg_1", text: "run checks", files: [] })
    await settle()
    const scripted = lastAgent()
    expect(scripted.methods()).toEqual(["initialize", "session/new", "session/prompt"])

    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run tests", kind: "execute", status: "pending", rawInput: { command: "bun test" } })
    // Allow selects allow_once, never allow_always.
    expect(await scripted.ask({ toolCall: { toolCallId: "t1" }, options: ACP_PERMISSION_OPTIONS })).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    })
    // Deny selects reject_once.
    allowNext = false
    expect(await scripted.ask({ toolCall: { toolCallId: "t1" }, options: ACP_PERMISSION_OPTIONS })).toEqual({
      outcome: { outcome: "selected", optionId: "no" },
    })
    // Without a single-use option, Mi cancels rather than picking allow_always.
    allowNext = true
    expect(
      await scripted.ask({
        toolCall: { toolCallId: "t1" },
        options: [{ optionId: "always", name: "Allow always", kind: "allow_always" }],
      }),
    ).toEqual({ outcome: { outcome: "cancelled" } })

    await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { content: "ok" } })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All green" } })
    scripted.finish()
    await settle()

    expect(permissions).toEqual(['bash:{"command":"bun test"}', 'bash:{"command":"bun test"}', 'bash:{"command":"bun test"}'])
    expect(kinds()).toEqual(["turn.started", "tool.started", "tool.done", "text.delta", "text.done", "turn.completed"])
    expect(events.find((event) => event.type === "tool.done")).toMatchObject({ output: "ok" })
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })
  })

  test("reopen: load suppresses replayed history; resume uses session/resume", async () => {
    const loaded = startCustom({
      config: { reopen: "load" },
      resume: "s1",
      agentOptions: {
        replayOnLoad: [
          { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old prompt" } },
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old reply" } },
        ],
      },
    })
    await loaded.session.prompt({ id: "msg_1", text: "continue", files: [] })
    await settle()
    expect(loaded.lastAgent().methods()).toContain("session/load")
    expect(loaded.lastAgent().methods()).not.toContain("session/resume")
    expect(loaded.kinds()).toEqual(["turn.started"])

    const resumed = startCustom({ config: { reopen: "resume" }, resume: "s1" })
    await resumed.session.prompt({ id: "msg_1", text: "continue", files: [] })
    await settle()
    expect(resumed.lastAgent().methods()).toContain("session/resume")
    expect(resumed.lastAgent().methods()).not.toContain("session/load")
  })

  test("steers: false drops mid-turn prompts; steers: true sends and delivers them", async () => {
    const noSteer = startCustom({ config: { steers: false } })
    await noSteer.session.prompt({ id: "msg_1", text: "first", files: [] })
    await settle()
    await noSteer.session.prompt({ id: "msg_2", text: "second", files: [] })
    await settle()
    expect(noSteer.events).toContainEqual({ type: "prompt.dropped", promptId: "msg_2" })
    expect(noSteer.lastAgent().methods().filter((method) => method === "session/prompt")).toHaveLength(1)

    const withSteer = startCustom({ config: { steers: true } })
    await withSteer.session.prompt({ id: "msg_1", text: "first", files: [] })
    await settle()
    await withSteer.session.prompt({ id: "msg_2", text: "steer it", files: [] })
    await settle()
    expect(withSteer.lastAgent().methods().filter((method) => method === "session/prompt")).toHaveLength(2)
    withSteer.lastAgent().finish()
    await settle()
    expect(withSteer.events).toContainEqual({ type: "prompt.delivered", promptId: "msg_2" })
  })

  test("httpMcpOnly filters local MCP servers and emits a warning notice once; default passes all servers", async () => {
    const allMcp = startCustom({ config: { httpMcpOnly: false }, mcpServers: SAMPLE_MCP_SERVERS })
    await allMcp.session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    expect(allMcp.lastAgent().requests.find((request) => request.method === "session/new")!.params.mcpServers).toEqual([
      { name: "fs", command: "npx", args: ["-y", "fs-server"], env: [{ name: "ROOT", value: "/p" }] },
      { type: "http", name: "api", url: "https://example.com/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ])
    expect(allMcp.events.some((event) => event.type === "notice")).toBe(false)

    const httpOnly = startCustom({ config: { httpMcpOnly: true }, mcpServers: SAMPLE_MCP_SERVERS })
    await httpOnly.session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    expect(httpOnly.lastAgent().requests.find((request) => request.method === "session/new")!.params.mcpServers).toEqual([
      { type: "http", name: "api", url: "https://example.com/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ])
    const notices = httpOnly.events.filter((event) => event.type === "notice")
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ level: "warning", text: expect.stringContaining("fs") })

    // Remote-only servers with httpMcpOnly emit no warning.
    const remoteOnly = startCustom({ config: { httpMcpOnly: true }, mcpServers: [SAMPLE_MCP_SERVERS[1]!] })
    await remoteOnly.session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    expect(remoteOnly.events.some((event) => event.type === "notice")).toBe(false)
  })

  test("authMethodId sends authenticate on probe and session start; -32000 reports signIn problem", async () => {
    const withAuth = startCustom({ config: { authMethodId: "oauth-personal" } })
    const status = await withAuth.driver.status()
    expect(status).toMatchObject({ installed: true, signedIn: true, defaultModel: "m1" })
    expect(withAuth.lastAgent().requests.find((request) => request.method === "authenticate")?.params).toEqual({ methodId: "oauth-personal" })

    await withAuth.session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    expect(withAuth.lastAgent().requests.find((request) => request.method === "authenticate")?.params).toEqual({ methodId: "oauth-personal" })

    const signedOut = startCustom({
      config: { authMethodId: "oauth-personal", signIn: "Run `kimi auth login`." },
      agentOptions: { signedIn: false },
    })
    expect(await signedOut.driver.status()).toMatchObject({
      installed: true,
      signedIn: false,
      problem: "Run `kimi auth login`.",
    })

    const noAuth = startCustom({ config: { authMethodId: undefined } })
    await noAuth.session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    expect(noAuth.lastAgent().methods()).not.toContain("authenticate")
  })

  test("buildMode, plan mode switching, and alwaysSetModel", async () => {
    const MODE = (id: string) => `https://agentclientprotocol.com/protocol/session-modes#${id}`
    const sessionState = () => ({
      modes: {
        currentModeId: MODE("plan"),
        availableModes: [
          { id: MODE("agent"), name: "Agent" },
          { id: MODE("plan"), name: "Plan" },
        ],
      },
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "m1",
          options: [
            { value: "m1", name: "Model 1" },
            { value: "m2", name: "Model 2" },
          ],
        },
      ],
    })

    const custom = startCustom({
      config: { buildMode: "agent", alwaysSetModel: true },
      agent: "build",
      model: "m1",
      agentOptions: { sessionState },
    })
    await custom.session.prompt({ id: "msg_1", text: "build", files: [] })
    await settle()
    const scripted = custom.lastAgent()
    // alwaysSetModel forces session/set_config_option even when currentValue is already "m1".
    expect(scripted.requests.find((request) => request.method === "session/set_config_option")?.params).toMatchObject({
      configId: "model",
      value: "m1",
    })
    // build maps to custom buildMode ("agent").
    expect(scripted.requests.find((request) => request.method === "session/set_mode")?.params).toEqual({
      sessionId: "s1",
      modeId: MODE("agent"),
    })

    scripted.finish()
    await settle()
    // Switching to plan sends session/set_mode with #plan; switching back sends #agent.
    await custom.session.configure({ agent: "plan" })
    await custom.session.configure({ agent: "build" })
    expect(scripted.requests.filter((request) => request.method === "session/set_mode").map((request) => request.params.modeId)).toEqual([
      MODE("agent"),
      MODE("plan"),
      MODE("agent"),
    ])

    // alwaysSetModel: false skips session/set_config_option when model already matches currentValue.
    const defaultModel = startCustom({ config: { alwaysSetModel: false }, model: "m1" })
    await defaultModel.session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    expect(defaultModel.lastAgent().methods()).not.toContain("session/set_config_option")
  })

  test("custom ACP supports native session/fork and _session/steering when advertised by the agent", async () => {
    const started = startCustom({
      config: { steers: false },
      agentOptions: {
        capabilities: { loadSession: true, sessionCapabilities: { fork: {}, list: {}, close: {} } },
        initMeta: { steering: { supported: true } },
      },
    })
    await started.session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    await started.session.prompt({ id: "msg_2", text: "steer", files: [] })
    await settle()
    expect(started.lastAgent().requests.find((r) => r.method === "_session/steering")?.params).toEqual({
      sessionId: "s1",
      prompt: [{ type: "text", text: "steer" }],
    })
    expect(started.events).toContainEqual({ type: "prompt.delivered", promptId: "msg_2" })
    started.lastAgent().finish()
    await settle()

    expect(await started.driver.fork({ directory: "/p", id: "s1" })).toBe("s1-fork")

    const noFork = startCustom({ agentOptions: { capabilities: { loadSession: true, sessionCapabilities: { list: {} } } } })
    await expect(noFork.driver.fork({ directory: "/p", id: "s1" })).rejects.toThrow(/does not advertise ACP session\/fork/)
  })

  test("Core loads, live-reloads, and removes custom ACP harnesses from config.json without shadowing built-ins", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mi-core-custom-acp-"))
    const configFile = path.join(dir, "config.json")
    try {
      writeFileSync(
        configFile,
        JSON.stringify({
          harnesses: {
            kimi: { name: "Kimi Code", command: ["kimi", "acp"] },
            claude: { name: "Shadow", command: ["fake-claude", "acp"] },
          },
        }),
      )
      const core = new Core({ dataDir: path.join(dir, "data"), configFile, log: () => {} })
      try {
        const initial = core.harnesses()
        expect(initial.map((entry) => entry.id)).toContain("kimi")
        expect(initial.find((entry) => entry.id === "claude")?.name).toBe("Claude Code")
        expect(initial.find((entry) => entry.id === "kimi")?.name).toBe("Kimi Code")

        // Updating config.json reloads the custom harness immediately; disabling removes it.
        writeFileSync(configFile, JSON.stringify({ harnesses: { kimi: { name: "Kimi v2", command: ["kimi", "acp", "--v2"] } } }))
        expect(core.harnesses().find((entry) => entry.id === "kimi")?.name).toBe("Kimi v2")

        writeFileSync(configFile, JSON.stringify({ harnesses: { kimi: { name: "Kimi v2", command: ["kimi", "acp"], enabled: false } } }))
        expect(core.harnesses().some((entry) => entry.id === "kimi")).toBe(false)
      } finally {
        await core.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
