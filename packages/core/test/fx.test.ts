// The fx driver against scripted CLI probes and an in-process ACP agent: CLI-only status probing (never opening an
// ACP session), multi-backend <backend>:<model> switching (provider -> model -> effort), explicit `ask` mode writes,
// turn lifecycle & permissions, session/load reopen, and fx tool/subagent mapping.
import { describe, expect, test } from "bun:test"
import { RequestError } from "@agentclientprotocol/sdk"
import type { Agent, StartInput } from "../src/driver"
import type { CommandOutput } from "../src/drivers/driver-base"
import {
  FxDriver,
  fxTool,
  fxToolResult,
  parseFxModels,
  parseFxStatus,
  parseFxSubagentOutcome,
  type FxExecOptions,
  type FxRuntime,
} from "../src/drivers/fx"
import { subjectFor } from "../src/subject"
import {
  ACP_PERMISSION_OPTIONS,
  createTestHost,
  makeAcpRuntime,
  SAMPLE_MCP_SERVERS,
  ScriptedAcpAgent,
  settle,
  testNotInstalledContract,
} from "./driver-testkit"

interface FxSessionConfigState {
  provider: string
  model: string
  effort: string
  mode: string
  includePlan?: boolean
  rejectModel?: string
  resetModeOnProviderSwitch?: boolean
}

function buildFxConfigOptions(state: FxSessionConfigState) {
  const modelsByProvider: Record<string, Array<{ value: string; name: string }>> = {
    gateway: [
      { value: "google/gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { value: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
    ],
    google: [
      { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    ],
  }
  const effortsByProvider: Record<string, Array<{ value: string; name: string }>> = {
    gateway: [
      { value: "auto", name: "Auto" },
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
    google: [
      { value: "auto", name: "Auto" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra High" },
    ],
  }
  const modeOptions = [
    { value: "auto", name: "Auto" },
    { value: "ask", name: "Ask" },
    { value: "full-access", name: "Full access" },
    ...(state.includePlan ? [{ value: "plan", name: "Plan" }] : []),
  ]
  return {
    configOptions: [
      {
        id: "provider",
        name: "Provider",
        type: "select",
        currentValue: state.provider,
        options: [
          { value: "gateway", name: "Vercel AI Gateway" },
          { value: "google", name: "Google" },
        ],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: state.model,
        options: modelsByProvider[state.provider] ?? [],
      },
      {
        id: "effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: state.effort,
        options: effortsByProvider[state.provider] ?? [],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: state.mode,
        options: modeOptions,
      },
    ],
  }
}

function makeFxAgent(initial: Partial<FxSessionConfigState> = {}, options: { replayOnLoad?: ReadonlyArray<Record<string, unknown>> } = {}) {
  const state: FxSessionConfigState = {
    provider: initial.provider ?? "gateway",
    model: initial.model ?? "google/gemini-2.5-pro",
    effort: initial.effort ?? "auto",
    mode: initial.mode ?? "ask",
    includePlan: initial.includePlan,
    rejectModel: initial.rejectModel,
    resetModeOnProviderSwitch: initial.resetModeOnProviderSwitch,
  }
  const scripted = new ScriptedAcpAgent({
    name: "fx",
    version: "0.0.21",
    sessionId: "fx-s1",
    replayOnLoad: options.replayOnLoad,
    sessionState: () => buildFxConfigOptions(state),
    onSetConfigOption: ({ configId, value }) => {
      if (configId === "provider") {
        state.provider = value
        state.model = value === "google" ? "gemini-2.5-flash" : "google/gemini-2.5-pro"
        state.effort = "auto"
        if (state.resetModeOnProviderSwitch) state.mode = "auto"
      } else if (configId === "model") {
        if (state.rejectModel && value === state.rejectModel) {
          throw new RequestError(-32602, "Model rejected")
        }
        state.model = value
      } else if (configId === "effort") {
        state.effort = value
      } else if (configId === "mode") {
        state.mode = value
      }
      return buildFxConfigOptions(state)
    },
  })
  return { scripted, state }
}

function startFx(options: {
  initial?: Partial<FxSessionConfigState>
  model?: string
  variant?: string
  agent?: Agent
  resume?: string
  mcpServers?: StartInput["mcpServers"]
  replayOnLoad?: ReadonlyArray<Record<string, unknown>>
} = {}) {
  let lastState: FxSessionConfigState | undefined
  const acp = makeAcpRuntime(() => {
    const created = makeFxAgent(options.initial, { replayOnLoad: options.replayOnLoad })
    lastState = created.state
    return created.scripted
  }, "/bin/fx")
  const driver = new FxDriver(acp.runtime)
  const testHost = createTestHost()
  const session = driver.start(
    {
      directory: "/p",
      model: options.model ?? "gateway:google/gemini-2.5-pro",
      variant: options.variant,
      agent: options.agent ?? "build",
      access: "project",
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
    },
    testHost.host,
  )
  return { driver, session, ...testHost, ...acp, state: () => lastState! }
}

describe("fx driver", () => {
  testNotInstalledContract("fx", () => new FxDriver({ executable: () => undefined }), "fx")

  test("CLI status probe reads version, status, and models across signed-in backends without opening an ACP session", async () => {
    const calls: Array<{ command: ReadonlyArray<string>; env?: Record<string, string> }> = []
    let connectCalled = false
    const runtime: FxRuntime = {
      executable: () => "/bin/fx",
      connect: () => {
        connectCalled = true
        throw new Error("probe() must never open an ACP session")
      },
      env: () => ({ FX_HOME: "/tmp/fx-home" }),
      readFile: async (filePath) =>
        filePath === "/tmp/fx-home/settings.json" ? JSON.stringify({ providers: { ollama: { url: "http://127.0.0.1:11434" } } }) : undefined,
      exec: async (command, options?: FxExecOptions): Promise<CommandOutput> => {
        calls.push({ command, env: options?.env })
        const sub = command[1]
        const provider = options?.env?.FX_PROVIDER
        if (sub === "--version") return { code: 0, stdout: "0.0.21\r\n", stderr: "" }
        if (sub === "status") {
          if (!provider || provider === "gateway") {
            return {
              code: 0,
              stdout: JSON.stringify({
                auth: "oauth",
                model: "anthropic/claude-sonnet-4.5",
                commands: [{ name: "compact", description: "Compact context" }],
              }),
              stderr: "",
            }
          }
          if (provider === "google") return { code: 0, stdout: JSON.stringify({ auth: "api_key", model_source: "Google" }), stderr: "" }
          if (provider === "ollama") return { code: 0, stdout: JSON.stringify({ auth: "configured", model_source: "ollama" }), stderr: "" }
          if (provider === "grok") return { code: 1, stdout: "", stderr: "error: unknown configured provider grok" }
          return { code: 0, stdout: JSON.stringify({ auth: "missing", model_source: "Codex subscription" }), stderr: "" }
        }
        if (sub === "models") {
          if (provider === "gateway") {
            return {
              code: 0,
              stdout: JSON.stringify({
                ids: ["anthropic/claude-sonnet-4.5", "anthropic/claude-haiku-4.5"],
                models: [
                  { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5", efforts: ["low", "medium", "high", "max"] },
                  { id: "anthropic/claude-haiku-4.5", name: "Claude Haiku 4.5", efforts: [] },
                ],
              }),
              stderr: "",
            }
          }
          if (provider === "google") {
            return {
              code: 0,
              stdout: JSON.stringify({
                ids: ["gemini-2.5-pro"],
                models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", efforts: ["low", "high"] }],
              }),
              stderr: "",
            }
          }
          if (provider === "ollama") {
            return {
              code: 0,
              stdout: JSON.stringify({ ids: ["llama3.3:70b"], models: [{ id: "llama3.3:70b", name: "Llama 3.3 70B", efforts: [] }] }),
              stderr: "",
            }
          }
        }
        return { code: 1, stdout: "", stderr: "unexpected command" }
      },
    }

    const driver = new FxDriver(runtime)
    const status = await driver.status()
    expect(connectCalled).toBe(false)
    expect(status).toMatchObject({
      installed: true,
      signedIn: true,
      version: "0.0.21",
      account: "oauth",
      defaultModel: "gateway:anthropic/claude-sonnet-4.5",
      commands: [{ name: "compact", description: "Compact context" }],
    })
    expect(status.models).toEqual([
      {
        id: "gateway:anthropic/claude-sonnet-4.5",
        name: "Claude Sonnet 4.5 (Vercel AI Gateway)",
        variants: ["auto", "low", "medium", "high", "max"],
        defaultVariant: "medium",
      },
      { id: "gateway:anthropic/claude-haiku-4.5", name: "Claude Haiku 4.5 (Vercel AI Gateway)" },
      {
        id: "google:gemini-2.5-pro",
        name: "Gemini 2.5 Pro (Google)",
        variants: ["auto", "low", "high"],
        defaultVariant: "auto",
      },
      { id: "ollama:llama3.3:70b", name: "Llama 3.3 70B (ollama)" },
    ])
    // Signed-out codex backend and unknown grok backend must not invoke `fx models --json`.
    expect(calls.filter((call) => call.command[1] === "models").map((call) => call.env?.FX_PROVIDER).sort()).toEqual([
      "gateway",
      "google",
      "ollama",
    ])
    expect(driver.knownCommands).toEqual(["compact"])
  })

  test("CLI status probe reports signedIn: false and sign-in hint when auth=missing, without opening an ACP session", async () => {
    let connectCalled = false
    const modelCalls: string[] = []
    const driver = new FxDriver({
      executable: () => "/bin/fx",
      connect: () => {
        connectCalled = true
        throw new Error("probe() must never open an ACP session")
      },
      exec: async (command, options) => {
        if (command[1] === "--version") return { code: 0, stdout: "0.0.21\n", stderr: "" }
        if (command[1] === "status" && command[2] === "--json") return { code: 2, stdout: "", stderr: "unknown flag: --json" }
        if (command[1] === "status") {
          return {
            code: 0,
            stdout: [
              "[status] model=google/gemini-2.5-pro",
              "[status] build_revision=1790ba8e6080",
              "[status] auth=missing",
              "[status] auth_help=Run fx login to sign in.",
            ].join("\n"),
            stderr: "",
          }
        }
        if (command[1] === "models") modelCalls.push(options?.env?.FX_PROVIDER ?? "")
        return { code: 1, stdout: "", stderr: "" }
      },
    })

    const status = await driver.status()
    expect(connectCalled).toBe(false)
    expect(modelCalls).toEqual([])
    expect(status).toMatchObject({
      installed: true,
      signedIn: false,
      version: "0.0.21",
      models: [],
      problem: "Run fx login to sign in.",
    })
  })

  test("CLI status probe succeeds with a warning when default backend is signed out but another backend is signed in", async () => {
    const driver = new FxDriver({
      executable: () => "/bin/fx",
      exec: async (command, options) => {
        const provider = options?.env?.FX_PROVIDER
        if (command[1] === "--version") return { code: 0, stdout: "0.0.21\n", stderr: "" }
        if (command[1] === "status") {
          if (provider === "google") return { code: 0, stdout: JSON.stringify({ auth: "oauth", model_source: "Google" }), stderr: "" }
          return { code: 0, stdout: JSON.stringify({ auth: "missing", model: "google/gemini-2.5-pro" }), stderr: "" }
        }
        if (command[1] === "models" && provider === "google") {
          return { code: 0, stdout: JSON.stringify({ ids: ["gemini-2.5-pro"], models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", efforts: ["low", "medium", "high"] }] }), stderr: "" }
        }
        return { code: 1, stdout: "", stderr: "" }
      },
    })

    const status = await driver.status()
    expect(status).toMatchObject({
      installed: true,
      signedIn: true,
      account: "Google",
      defaultModel: "google:gemini-2.5-pro",
      warning: expect.stringContaining("Vercel AI Gateway"),
    })
    expect(status.models).toEqual([
      { id: "google:gemini-2.5-pro", name: "Gemini 2.5 Pro", variants: ["auto", "low", "medium", "high"], defaultVariant: "medium" },
    ])
  })

  test("explicitly writes mode=ask even when fx initially reports ask, and falls back to ask when plan is not advertised", async () => {
    const build = startFx({ initial: { mode: "ask" }, agent: "build" })
    await build.session.prompt({ id: "m1", text: "hi", files: [] })
    await settle()
    const configWrites = build.lastAgent().requests.filter((request) => request.method === "session/set_config_option").map((request) => request.params)
    expect(configWrites).toEqual([{ sessionId: "fx-s1", configId: "mode", value: "ask" }])

    // Subsequent configure without mode change does not re-send mode=ask.
    build.lastAgent().finish()
    await settle()
    await build.session.configure({ variant: "high" })
    const afterConfigure = build.lastAgent().requests.filter((request) => request.method === "session/set_config_option").map((request) => request.params)
    expect(afterConfigure).toEqual([
      { sessionId: "fx-s1", configId: "mode", value: "ask" },
      { sessionId: "fx-s1", configId: "effort", value: "high" },
    ])

    // Plan agent with no advertised plan mode still enforces ask (never auto) and signals planFallback to Mi.
    const planFallback = startFx({ initial: { mode: "auto", includePlan: false }, agent: "plan" })
    await planFallback.session.prompt({ id: "m2", text: "plan", files: [] })
    await settle()
    expect(planFallback.state().mode).toBe("ask")
    expect(planFallback.session.planFallback).toBe(true)

    // Plan agent when plan IS advertised selects plan and does not need planFallback.
    const planSupported = startFx({ initial: { mode: "auto", includePlan: true }, agent: "plan" })
    await planSupported.session.prompt({ id: "m3", text: "plan", files: [] })
    await settle()
    expect(planSupported.state().mode).toBe("plan")
    expect(planSupported.session.planFallback).toBe(false)
    expect(build.session.planFallback).toBe(false)
  })

  test("CLI status probe tolerates a failing/throwing secondary backend and skips models when backend status exits non-zero", async () => {
    const modelCalls: string[] = []
    const driver = new FxDriver({
      executable: () => "/bin/fx",
      exec: async (command, options) => {
        const provider = options?.env?.FX_PROVIDER
        if (command[1] === "--version") return { code: 0, stdout: "0.0.21\n", stderr: "" }
        if (command[1] === "status") {
          if (!provider || provider === "gateway") {
            return { code: 0, stdout: JSON.stringify({ auth: "oauth", model: "anthropic/claude-sonnet-4.5" }), stderr: "" }
          }
          if (provider === "google") throw new Error("google backend timed out")
          if (provider === "codex") return { code: 1, stdout: "", stderr: "temporary backend error" }
          return { code: 0, stdout: JSON.stringify({ auth: "missing" }), stderr: "" }
        }
        if (command[1] === "models") {
          modelCalls.push(provider ?? "")
          if (provider === "gateway") {
            return {
              code: 0,
              stdout: JSON.stringify({ ids: ["anthropic/claude-sonnet-4.5"], models: [{ id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5" }] }),
              stderr: "",
            }
          }
        }
        return { code: 1, stdout: "", stderr: "" }
      },
    })

    const status = await driver.status()
    expect(status).toMatchObject({
      installed: true,
      signedIn: true,
      defaultModel: "gateway:anthropic/claude-sonnet-4.5",
    })
    expect(status.models.map((model) => model.id)).toEqual(["gateway:anthropic/claude-sonnet-4.5"])
    expect(modelCalls).toEqual(["gateway"])
  })

  test("writes mode=ask first before provider/model/effort, re-enforces mode if provider switch resets it, and never leaves auto on rejected model", async () => {
    const { session, lastAgent, state } = startFx({
      initial: { provider: "gateway", model: "google/gemini-2.5-pro", effort: "auto", mode: "auto" },
      model: "google:gemini-2.5-pro",
      variant: "xhigh",
    })
    await session.prompt({ id: "m1", text: "hi", files: [] })
    await settle()

    const writes = lastAgent().requests.filter((request) => request.method === "session/set_config_option").map((request) => request.params)
    expect(writes).toEqual([
      { sessionId: "fx-s1", configId: "mode", value: "ask" },
      { sessionId: "fx-s1", configId: "provider", value: "google" },
      { sessionId: "fx-s1", configId: "model", value: "gemini-2.5-pro" },
      { sessionId: "fx-s1", configId: "effort", value: "xhigh" },
    ])
    expect(state()).toMatchObject({ provider: "google", model: "gemini-2.5-pro", effort: "xhigh", mode: "ask" })

    // If a provider switch resets mode back to auto, fx re-writes mode=ask afterward.
    const resetsMode = startFx({
      initial: { provider: "gateway", model: "google/gemini-2.5-pro", effort: "auto", mode: "auto", resetModeOnProviderSwitch: true },
      model: "google:gemini-2.5-pro",
      variant: "high",
    })
    await resetsMode.session.prompt({ id: "m2", text: "hi", files: [] })
    await settle()
    expect(resetsMode.state().mode).toBe("ask")
    expect(resetsMode.lastAgent().requests.filter((request) => request.method === "session/set_config_option").map((request) => request.params)).toEqual([
      { sessionId: "fx-s1", configId: "mode", value: "ask" },
      { sessionId: "fx-s1", configId: "provider", value: "google" },
      { sessionId: "fx-s1", configId: "model", value: "gemini-2.5-pro" },
      { sessionId: "fx-s1", configId: "effort", value: "high" },
      { sessionId: "fx-s1", configId: "mode", value: "ask" },
    ])

    // If the initial model write rejects, mode=ask was already applied so fx is never left in auto.
    const rejected = startFx({
      initial: { provider: "gateway", model: "google/gemini-2.5-pro", mode: "auto", rejectModel: "anthropic/claude-sonnet-4.5" },
      model: "gateway:anthropic/claude-sonnet-4.5",
    })
    await expect(rejected.session.prompt({ id: "m3", text: "hi", files: [] })).rejects.toThrow("Model rejected")
    expect(rejected.state().mode).toBe("ask")
  })

  test("restores original provider and model when switching to a rejected model on another backend", async () => {
    const { session, state } = startFx({
      initial: { provider: "gateway", model: "anthropic/claude-sonnet-4.5", rejectModel: "gemini-2.5-pro" },
      model: "gateway:anthropic/claude-sonnet-4.5",
    })
    await session.prompt({ id: "m1", text: "hi", files: [] })
    await settle()
    expect(state()).toMatchObject({ provider: "gateway", model: "anthropic/claude-sonnet-4.5", mode: "ask" })
    await session.interrupt()
    await settle()

    await session.configure({ model: "google:gemini-2.5-pro" })
    expect(state()).toMatchObject({ provider: "gateway", model: "anthropic/claude-sonnet-4.5" })
  })

  test("turn lifecycle, single-use permissions, MCP pass-through, no mid-turn steering, and clean cancel", async () => {
    const { session, events, kinds, permissions, lastAgent } = startFx({ mcpServers: SAMPLE_MCP_SERVERS })
    await session.prompt({ id: "m1", text: "check", files: [] })
    await settle()

    const agent = lastAgent()
    expect(agent.requests.find((request) => request.method === "session/new")!.params.mcpServers).toHaveLength(2)

    // Mid-turn prompt is dropped back to Mi's queue (fx steering needs fx-specific prompt _meta).
    await session.prompt({ id: "m2", text: "also", files: [] })
    expect(events).toContainEqual({ type: "prompt.dropped", promptId: "m2" })

    await agent.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "shell", kind: "execute", status: "pending", rawInput: { command: "git status" } })
    expect(await agent.ask({ toolCall: { toolCallId: "t1" }, options: ACP_PERMISSION_OPTIONS })).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    })
    await agent.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { combinedOutput: "clean", exitCode: 0 } })
    await agent.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All clean." } })
    agent.finish()
    await settle()

    expect(permissions).toEqual(['bash:{"command":"git status"}'])
    expect(kinds()).toEqual(["turn.started", "prompt.dropped", "tool.started", "tool.done", "text.delta", "text.done", "turn.completed"])
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })

    // Interrupting cancels cleanly without restarting the process.
    await session.prompt({ id: "m3", text: "long", files: [] })
    await settle()
    await session.interrupt()
    await settle()
    expect(agent.cancelled).toBe(1)
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "interrupted" })
  })

  test("reopens stored sessions with session/load, skips replayed history, and writes mode=ask", async () => {
    const { session, kinds, lastAgent } = startFx({
      resume: "fx-s1",
      initial: { mode: "ask" },
      replayOnLoad: [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old user prompt" } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old agent answer" } },
      ],
    })
    await session.prompt({ id: "m1", text: "continue", files: [] })
    await settle()
    const agent = lastAgent()
    expect(agent.methods()).toContain("session/load")
    expect(agent.requests.find((request) => request.method === "session/set_config_option")?.params).toEqual({
      sessionId: "fx-s1",
      configId: "mode",
      value: "ask",
    })
    expect(kinds()).toEqual(["turn.started"])
  })

  test("maps fx tools, subagents, clipped subagent results, and cancellation/error envelopes", async () => {
    expect(fxTool({ toolCallId: "1", kind: "execute", rawInput: { cmd: "ls -la" } })).toMatchObject({ name: "bash", input: { command: "ls -la" } })
    expect(fxTool({ toolCallId: "2", title: "glob", kind: "search", rawInput: { pattern: "**/*.ts", path: "src" } })).toMatchObject({
      name: "glob",
      input: { pattern: "**/*.ts", path: "src" },
    })
    expect(fxTool({ toolCallId: "3", title: "mcp__github__list_issues", rawInput: { repo: "a/b" } })).toMatchObject({
      name: "github_list_issues",
      native: { name: "mcp__github__list_issues" },
    })
    const sub = fxTool({ toolCallId: "4", title: "subagent", rawInput: { request: { action: "run", task: "Audit tests", model: "openai/gpt-5.4" } } })
    expect(sub).toMatchObject({
      name: "task",
      input: { description: "Audit tests", subagent_type: "fx", prompt: "Audit tests", model: "openai/gpt-5.4" },
      native: { name: "task", input: { description: "Audit tests", subagent_type: "fx", prompt: "Audit tests", model: "openai/gpt-5.4" } },
    })
    expect(subjectFor(sub.native.name, sub.native.input, "/p")).toMatchObject({ action: "subagent", resources: ["fx"] })

    expect(parseFxSubagentOutcome('{"ok":true,"result":"Found 3 issues in auth')).toEqual({ ok: true, result: "Found 3 issues in auth…" })
    expect(
      fxToolResult({
        toolCallId: "5",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: '{"error":{"tool":"shell","code":"Cancelled","retryable":false}}' } }],
      }),
    ).toMatchObject({ error: "Cancelled" })

    // Subagent tool call emits subagent.started and subagent.done with parsed clipped result.
    const { session, events, lastAgent } = startFx()
    await session.prompt({ id: "m1", text: "delegate", files: [] })
    await settle()
    const agent = lastAgent()
    await agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "sub1",
      title: "subagent",
      kind: "other",
      status: "in_progress",
      rawInput: { action: "run", task: "Check docs" },
    })
    await agent.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "sub1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: '{"ok":true,"result":"Docs look good"}' } }],
    })
    agent.finish()
    await settle()

    expect(events).toContainEqual(expect.objectContaining({ type: "subagent.started", id: "sub1", agent: "fx", prompt: "Check docs" }))
    expect(events).toContainEqual({ type: "subagent.done", id: "sub1", outcome: "succeeded", summary: "Docs look good" })
  })

  test("filters fx skill discovery warnings out of assistant text and logs them", async () => {
    const { session, events, logs, lastAgent } = startFx()
    await session.prompt({ id: "m1", text: "hello", files: [] })
    await settle()
    const agent = lastAgent()
    await agent.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "skill discovery warning: failed to parse /tmp/bad/SKILL.md\n" },
    })
    await agent.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "skill discovery warning: duplicate skill name\nHello from fx." },
    })
    await agent.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: " Everything works." },
    })
    agent.finish()
    await settle()

    const deltas = events.filter((e) => e.type === "text.delta").map((e) => e.delta).join("")
    const done = events.find((e) => e.type === "text.done")
    expect(deltas).toBe("Hello from fx. Everything works.")
    expect(done).toMatchObject({ type: "text.done", text: "Hello from fx. Everything works." })
    expect(logs.filter((entry) => entry.message === "fx skill discovery warning")).toHaveLength(2)
  })

  test("listNative returns [] cleanly when ACP session/list fails with Authentication required", async () => {
    const acp = makeAcpRuntime(
      () =>
        new ScriptedAcpAgent({
          name: "fx",
          version: "0.0.21",
          onRequest: (method) => {
            if (method === "session/list") throw new RequestError(-32000, "Authentication required")
            return undefined
          },
        }),
      "/bin/fx",
    )
    const driver = new FxDriver(acp.runtime)
    expect(await driver.listNative({ directory: "/p", limit: 10 })).toEqual([])
  })

  test("parsers handle plain status text and legacy model JSON without efforts", () => {
    expect(parseFxStatus("[status] auth=oauth\n[status] model=google/gemini-2.5-pro\n[status] build_revision=abc123\n")).toEqual({
      auth: "oauth",
      model: "google/gemini-2.5-pro",
      buildRevision: "abc123",
    })
    expect(parseFxModels(JSON.stringify({ ids: ["openai/gpt-5.4"] }), "gateway")).toEqual([
      {
        id: "gateway:openai/gpt-5.4",
        name: "openai/gpt-5.4",
        variants: ["auto", "low", "medium", "high", "xhigh", "max"],
        defaultVariant: "medium",
      },
    ])
  })
})
