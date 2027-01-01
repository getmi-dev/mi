// Unit tests for the native headless JSON-RPC Copilot driver (`copilot --headless --stdio`).
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { StartAgent } from "../src/agents"
import { CopilotDriver, type CopilotRpcClient, type CopilotRpcOptions, type CopilotRuntime } from "../src/drivers/copilot"
import { StdioRpcError } from "../src/drivers/stdio-rpc"
import type { McpServer } from "../src/mcp"
import type { ResolvedSandbox } from "../src/permissions"
import { createTestHost, SAMPLE_USER_AGENT, settle, testNotInstalledContract, type TestHostOptions } from "./driver-testkit"

interface SentRpcCall {
  readonly method: string
  readonly params: any
}

/** Scripted in-process Copilot headless JSON-RPC peer for deterministic driver testing. */
class ScriptedCopilotRpc implements CopilotRpcClient {
  readonly sent: SentRpcCall[] = []
  running = true
  closed = false

  constructor(
    readonly options: CopilotRpcOptions,
    private readonly handle: (method: string, params: any, rpc: ScriptedCopilotRpc) => unknown | Promise<unknown>,
  ) {}

  async request<T>(method: string, params?: unknown): Promise<T> {
    this.sent.push({ method, params })
    return (await this.handle(method, params, this)) as T
  }

  notify(method: string, params?: unknown): void {
    this.sent.push({ method, params })
  }

  event(sessionId: string, type: string, data: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): void {
    this.options.onNotification("session.event", { sessionId, event: { type, ...extra, data } })
  }

  ask(method: string, params: unknown): Promise<unknown> {
    return this.options.onRequest(method, params)
  }

  exit(code: number | null = 0, stderr = ""): void {
    if (!this.running) return
    this.running = false
    this.options.onExit(code, stderr)
  }

  close(): void {
    this.closed = true
    this.running = false
  }

  methods(): string[] {
    return this.sent.map((entry) => entry.method)
  }

  find(method: string): SentRpcCall | undefined {
    return this.sent.find((entry) => entry.method === method)
  }

  all(method: string): SentRpcCall[] {
    return this.sent.filter((entry) => entry.method === method)
  }
}

interface HarnessOptions extends TestHostOptions {
  readonly directory?: string
  readonly model?: string
  readonly variant?: string
  readonly agent?: "build" | "plan"
  readonly sandbox?: ResolvedSandbox
  readonly resume?: string
  readonly mcpServers?: McpServer[]
  readonly customAgent?: StartAgent
  readonly baseEnv?: Readonly<Record<string, string>>
  readonly env?: Readonly<Record<string, string>>
  readonly home?: string
  readonly interruptSettleMs?: number
  readonly handle?: (method: string, params: any, rpc: ScriptedCopilotRpc) => unknown | Promise<unknown>
}

function defaultHandler(method: string, params: any): unknown {
  switch (method) {
    case "connect":
      return { serverVersion: "1.0.130" }
    case "ping":
      return { message: "pong" }
    case "auth.getStatus":
      return { isAuthenticated: true, login: "octocat" }
    case "account.getCurrentAuth":
      return { authInfo: { login: "octocat", copilotUser: { copilot_plan: "individual_pro_plus", chat_enabled: true } } }
    case "models.list":
      return {
        models: [
          {
            id: "gpt-5",
            name: "GPT-5",
            supportedReasoningEfforts: ["low", "medium", "high"],
            defaultReasoningEffort: "medium",
            capabilities: { limits: { max_context_window_tokens: 272_000 } },
            policy: { state: "enabled" },
          },
          {
            id: "claude-sonnet-4.5",
            name: "Claude Sonnet 4.5",
            capabilities: { limits: { max_context_window_tokens: 200_000 } },
            policy: { state: "enabled" },
          },
        ],
      }
    case "session.create":
    case "session.resume":
      return { sessionId: params.sessionId }
    case "session.commands.list":
      return { commands: [] }
    case "session.skills.list":
      return { skills: [] }
    case "session.history.compact":
      return { success: true, summaryContent: "Compacted context." }
    default:
      return {}
  }
}

function setup(options: HarnessOptions = {}) {
  const peers: ScriptedCopilotRpc[] = []
  const runtime: CopilotRuntime = {
    executable: () => "/bin/copilot",
    interruptSettleMs: options.interruptSettleMs ?? 50,
    ...(options.home ? { home: () => options.home! } : {}),
    connect: (rpcOptions) => {
      const peer = new ScriptedCopilotRpc(rpcOptions, (method, params, rpc) => {
        const custom = options.handle?.(method, params, rpc)
        return custom !== undefined ? custom : defaultHandler(method, params)
      })
      peers.push(peer)
      return peer
    },
  }
  const driver = new CopilotDriver(runtime)
  const testHost = createTestHost(options)
  const session = driver.start(
    {
      directory: options.directory ?? "/repo",
      model: options.model ?? "gpt-5",
      ...(options.variant !== undefined ? { variant: options.variant } : { variant: "high" }),
      agent: options.agent ?? "build",
      access: "project",
      ...(options.sandbox ? { sandbox: options.sandbox } : {}),
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
      ...(options.customAgent ? { customAgent: options.customAgent } : {}),
      ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
      ...(options.env ? { env: options.env } : {}),
    },
    testHost.host,
  )
  return { driver, session, peers, peer: () => peers.at(-1)!, ...testHost }
}

describe("Copilot driver (headless JSON-RPC)", () => {
  testNotInstalledContract("Copilot", () => new CopilotDriver({ executable: () => undefined }), "copilot")

  test("status(): signed out, chat_enabled=false, 403 models.list, connect->ping fallback, and signed in models", async () => {
    const signedOut = setup({
      handle: (method) => (method === "auth.getStatus" ? { isAuthenticated: false } : undefined),
    })
    expect(await signedOut.driver.status()).toMatchObject({
      installed: true,
      signedIn: false,
      version: "1.0.130",
      models: [],
      problem: expect.stringContaining("copilot login"),
    })
    expect(signedOut.peer().find("runtime.shutdown")?.params).toBeNull()
    expect(signedOut.peer().closed).toBe(true)

    const chatDisabled = setup({
      handle: (method) =>
        method === "account.getCurrentAuth"
          ? { authInfo: { login: "alice", copilotUser: { copilot_plan: "business", chat_enabled: false } } }
          : undefined,
    })
    expect(await chatDisabled.driver.status()).toMatchObject({
      installed: true,
      signedIn: true,
      version: "1.0.130",
      account: "octocat",
      plan: "Business",
      models: [],
      problem: expect.stringContaining("isn't enabled for this account"),
    })

    const blocked = setup({
      handle: (method) => {
        if (method === "models.list") {
          throw new StdioRpcError("models.list", {
            code: -32603,
            message: '403 "unauthorized: not authorized to use this Copilot feature"',
            data: { status: 403, category: "permission_denied" },
          })
        }
        return undefined
      },
    })
    expect(await blocked.driver.status()).toMatchObject({
      installed: true,
      signedIn: true,
      models: [],
      problem: expect.stringContaining("isn't enabled for this account"),
    })

    const ok = setup({
      handle: (method) => {
        if (method === "connect") throw new StdioRpcError("connect", { code: -32601, message: "Method not found" })
        if (method === "ping") return { serverVersion: "1.0.140" }
        if (method === "models.list") {
          return {
            models: [
              {
                id: "gpt-5",
                name: "GPT-5",
                supportedReasoningEfforts: ["low", "medium", "high"],
                defaultReasoningEffort: "medium",
                capabilities: { limits: { max_context_window_tokens: 272_000 } },
                policy: { state: "enabled" },
              },
              { id: "disabled-model", name: "Disabled", policy: { state: "disabled" } },
              { id: "title-gen", name: "Title Generator", utility: true, policy: { state: "enabled" } },
              { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5", capabilities: { limits: { max_context_window_tokens: 200_000 } } },
            ],
          }
        }
        return undefined
      },
    })
    const status = await ok.driver.status()
    expect(ok.peer().methods().slice(0, 2)).toEqual(["connect", "ping"])
    expect(status).toMatchObject({
      installed: true,
      signedIn: true,
      version: "1.0.140",
      account: "octocat",
      plan: "Pro+",
      defaultModel: "gpt-5",
      models: [
        { id: "gpt-5", name: "GPT-5", variants: ["low", "medium", "high"], defaultVariant: "medium", contextWindow: 272_000 },
        { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5", contextWindow: 200_000 },
      ],
    })
    expect(ok.peer().find("runtime.shutdown")?.params).toBeNull()
  })

  test("session.create sends v4 events/inference/github, manual permissions, sandbox, MCP servers, plan mode, and never systemMessage", async () => {
    const mcpServers: McpServer[] = [
      { type: "local", name: "fs", command: "node", args: ["srv.js"], env: { ROOT: "/repo" } },
      { type: "remote", name: "mi", url: "http://127.0.0.1:4321/mcp/tok", headers: { Authorization: "Bearer x" }, toolTimeout: 60 },
    ]
    const { session, peer, events } = setup({
      agent: "plan",
      mcpServers,
      sandbox: { mode: "workspace-write", network: false, writable: ["/tmp/extra"] },
    })

    await session.prompt({ id: "p1", text: "plan refactor", files: [] })
    const rpc = peer()
    const create = rpc.find("session.create")!
    expect(create.params).toMatchObject({
      sessionId: expect.any(String),
      workingDirectory: "/repo",
      enableConfigDiscovery: true,
      model: "gpt-5",
      events: { streaming: true, includeSubAgentStreamingEvents: true },
      github: { telemetryEnabled: false, interactiveUser: true },
      inference: { reasoningEffort: "high" },
      interaction: { requestUserInput: true, askUserVariant: "legacy", requestElicitation: true },
      permissions: {
        request: true,
        mode: "manual",
        sandbox: { enabled: true, addCurrentWorkingDirectory: true, allowBypass: false },
      },
      filesystem: { additionalDirectories: ["/tmp/extra"] },
      mcp: {
        envValueMode: "direct",
        servers: {
          fs: { type: "stdio", command: "node", args: ["srv.js"], env: { ROOT: "/repo" }, tools: ["*"] },
          mi: { type: "http", url: "http://127.0.0.1:4321/mcp/tok" },
        },
      },
    })
    expect("streaming" in create.params).toBe(false)
    expect("reasoningEffort" in create.params).toBe(false)
    expect("systemMessage" in create.params).toBe(false)
    expect(rpc.find("session.mode.set")?.params).toEqual({ sessionId: session.nativeId, mode: "plan" })
    expect(events).toContainEqual({ type: "native", id: session.nativeId! })

    rpc.event(session.nativeId!, "session.idle")
    await settle()
    await session.close()
    expect(rpc.find("session.detach")?.params).toEqual({ sessionId: session.nativeId })
    expect(rpc.find("runtime.shutdown")?.params).toBeNull()
  })

  test("empty mcpServers omits mcp on session.create and session.resume, and session.resume resets mode explicitly", async () => {
    const fresh = setup({ mcpServers: [] })
    await fresh.session.prompt({ id: "p1", text: "hi", files: [] })
    expect("mcp" in fresh.peer().find("session.create")!.params).toBe(false)
    fresh.peer().event(fresh.session.nativeId!, "session.idle")
    await fresh.session.close()

    const resumed = setup({ resume: "existing-sid", agent: "build", mcpServers: [] })
    await resumed.session.prompt({ id: "p2", text: "continue", files: [] })
    const resumeCall = resumed.peer().find("session.resume")!
    expect(resumeCall.params).toMatchObject({
      sessionId: "existing-sid",
      suppressResumeEvent: true,
      enableConfigDiscovery: true,
      events: { streaming: true, includeSubAgentStreamingEvents: true },
      github: { telemetryEnabled: false, interactiveUser: true },
      interaction: { requestUserInput: true, askUserVariant: "legacy", requestElicitation: true },
    })
    expect("mcp" in resumeCall.params).toBe(false)
    expect("systemMessage" in resumeCall.params).toBe(false)
    expect(resumed.peer().find("session.mode.set")?.params).toEqual({ sessionId: "existing-sid", mode: "interactive" })
  })

  test("discovers commands and classifies skills via standardSkillSources/discoverSkillOrigins", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mi-copilot-skills-"))
    const home = path.join(root, "home")
    const repo = path.join(root, "repo")
    try {
      mkdirSync(path.join(repo, ".git"), { recursive: true })
      mkdirSync(path.join(repo, ".github/skills/repo-skill"), { recursive: true })
      writeFileSync(path.join(repo, ".github/skills/repo-skill/SKILL.md"), "---\nname: repo-skill\n---\n")
      mkdirSync(path.join(home, ".agents/skills/shared-skill"), { recursive: true })
      writeFileSync(path.join(home, ".agents/skills/shared-skill/SKILL.md"), "---\nname: shared-skill\n---\n")
      mkdirSync(path.join(home, ".copilot/skills/copilot-skill"), { recursive: true })
      writeFileSync(path.join(home, ".copilot/skills/copilot-skill/SKILL.md"), "---\nname: copilot-skill\n---\n")

      const { session, events } = setup({
        directory: repo,
        home,
        handle: (method) => {
          if (method === "session.commands.list") {
            return { commands: [{ name: "/review", description: "Review code" }, { name: "repo-skill", description: "dup" }] }
          }
          if (method === "session.skills.list") {
            return {
              skills: [
                { name: "repo-skill", description: "Project skill", enabled: true },
                { name: "shared-skill", description: "Shared skill", enabled: true },
                { name: "copilot-skill", description: "Harness skill", enabled: true },
                { name: "disabled-skill", description: "Off", enabled: false },
              ],
            }
          }
          return undefined
        },
      })

      await session.prompt({ id: "p1", text: "hi", files: [] })
      expect(events.find((event) => event.type === "commands")).toEqual({
        type: "commands",
        commands: [
          { name: "repo-skill", description: "Project skill", skill: true, source: "skill", skillOrigin: "project" },
          { name: "shared-skill", description: "Shared skill", skill: true, source: "skill", skillOrigin: "shared" },
          { name: "copilot-skill", description: "Harness skill", skill: true, source: "skill", skillOrigin: "harness" },
          { name: "review", description: "Review code", source: "harness" },
        ],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("permissions: approve-once, reject + interrupt, resolvedByHook skipped, and denied write diff is not cached", async () => {
    let denyNextWrite = false
    const { session, peer, events, permissions } = setup({
      onPermission: async (call) => {
        if (call.name === "bash" && call.input.command === "rm -rf /tmp/x") {
          return { allow: false, message: "Denied by rule", interrupt: true }
        }
        if (call.name === "edit" && denyNextWrite) {
          denyNextWrite = false
          return { allow: false, message: "Write denied" }
        }
        return { allow: true }
      },
    })

    await session.prompt({ id: "p1", text: "edit and run", files: [] })
    const rpc = peer()
    const sid = session.nativeId!

    // resolvedByHook: true must be skipped completely
    rpc.event(sid, "permission.requested", {
      requestId: "perm-hook",
      resolvedByHook: true,
      permissionRequest: { kind: "shell", fullCommandText: "echo hook" },
    })
    await settle()
    expect(permissions).toHaveLength(0)
    expect(rpc.all("session.permissions.handlePendingPermissionRequest")).toHaveLength(0)

    // Denied write must NOT attach diff to its own tool.done OR pollute a subsequent edit of the same file
    denyNextWrite = true
    const deniedDiff = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-bad\n+denied"
    rpc.event(sid, "tool.execution_start", { toolCallId: "t-deny", toolName: "edit", arguments: { path: "src/a.ts" } })
    rpc.event(sid, "permission.requested", {
      requestId: "perm-write-deny",
      permissionRequest: { kind: "write", toolCallId: "t-deny", resolvedPath: "/repo/src/a.ts", diff: deniedDiff },
    })
    await settle()
    rpc.event(sid, "tool.execution_complete", { toolCallId: "t-deny", success: true, result: { content: "Skipped" } })
    // Follow-up edit of the same file without its own permission request must not inherit the denied diff
    rpc.event(sid, "tool.execution_start", { toolCallId: "t-later", toolName: "edit", arguments: { path: "src/a.ts" } })
    rpc.event(sid, "tool.execution_complete", { toolCallId: "t-later", success: true, result: { content: "Later" } })
    await settle()
    expect(events.find((e) => e.type === "tool.done" && e.id === "t-deny")).toEqual({
      type: "tool.done",
      id: "t-deny",
      output: "Skipped",
    })
    expect(events.find((e) => e.type === "tool.done" && e.id === "t-later")).toEqual({
      type: "tool.done",
      id: "t-later",
      output: "Later",
    })

    // Approved write attaches unified diff to tool.done
    const diff = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new"
    rpc.event(sid, "tool.execution_start", { toolCallId: "t-edit", toolName: "edit", arguments: { path: "src/a.ts" } })
    rpc.event(sid, "permission.requested", {
      requestId: "perm-write",
      permissionRequest: { kind: "write", toolCallId: "t-edit", resolvedPath: "/repo/src/a.ts", diff },
    })
    await settle()
    expect(rpc.all("session.permissions.handlePendingPermissionRequest")[1]!.params).toEqual({
      sessionId: sid,
      requestId: "perm-write",
      result: { kind: "approve-once", approvedInteractively: true },
    })
    rpc.event(sid, "tool.execution_complete", { toolCallId: "t-edit", success: true, result: { content: "Edited src/a.ts" } })
    await settle()
    expect(events.find((e) => e.type === "tool.done" && e.id === "t-edit")).toMatchObject({
      id: "t-edit",
      output: "Edited src/a.ts",
      metadata: { files: [{ type: "update", filePath: "/repo/src/a.ts", additions: 1, deletions: 1, patch: diff }] },
    })

    // Denied permission with interrupt: true -> reject + session.abort
    rpc.event(sid, "permission.requested", {
      requestId: "perm-deny",
      permissionRequest: { kind: "shell", fullCommandText: "rm -rf /tmp/x" },
    })
    await settle()
    expect(rpc.all("session.permissions.handlePendingPermissionRequest")[2]!.params).toEqual({
      sessionId: sid,
      requestId: "perm-deny",
      result: { kind: "reject", feedback: "Denied by rule" },
    })
    expect(rpc.find("session.abort")?.params).toEqual({ sessionId: sid, reason: "user_initiated" })
  })

  test("legacy ask_user via userInput.request handles choices, freeform, and decline", async () => {
    let nextAnswer: Record<string, unknown> | undefined = { answer: "PostgreSQL" }
    const { session, peer, forms } = setup({ onQuestion: async () => nextAnswer })

    await session.prompt({ id: "p1", text: "setup db", files: [] })
    const rpc = peer()
    const sid = session.nativeId!

    expect(
      await rpc.ask("userInput.request", {
        sessionId: sid,
        question: "Pick a database",
        choices: ["PostgreSQL", "SQLite"],
        allowFreeform: true,
      }),
    ).toEqual({ answer: "PostgreSQL", wasFreeform: false })
    expect(forms[0]).toEqual({
      title: "Copilot asks",
      fields: [
        {
          key: "answer",
          title: "Pick a database",
          type: "string",
          required: true,
          options: [
            { value: "PostgreSQL", label: "PostgreSQL" },
            { value: "SQLite", label: "SQLite" },
          ],
          custom: true,
        },
      ],
    })

    nextAnswer = { answer: "DuckDB" }
    expect(
      await rpc.ask("userInput.request", {
        sessionId: sid,
        question: "Pick a database",
        choices: ["PostgreSQL", "SQLite"],
        allowFreeform: true,
      }),
    ).toEqual({ answer: "DuckDB", wasFreeform: true })

    nextAnswer = undefined
    await expect(rpc.ask("userInput.request", { sessionId: sid, question: "Proceed?" })).rejects.toThrow("User declined the request")
  })

  test("external MCP elicitation.requested handles form and URL elicitations via session.ui.handlePendingElicitation", async () => {
    let reply: Record<string, unknown> | undefined = { env: "prod", replicas: "3" }
    const { session, peer, forms } = setup({ onQuestion: async () => reply })

    await session.prompt({ id: "p1", text: "deploy", files: [] })
    const rpc = peer()
    const sid = session.nativeId!

    rpc.event(sid, "elicitation.requested", {
      requestId: "el-form",
      elicitationSource: "github",
      mode: "form",
      message: "Deploy configuration",
      requestedSchema: {
        type: "object",
        properties: { env: { type: "string", enum: ["staging", "prod"] }, replicas: { type: "integer" } },
        required: ["env"],
      },
    })
    await settle()
    expect(forms[0]).toMatchObject({
      title: "github asks",
      fields: [
        expect.objectContaining({ key: "env", custom: false, required: true }),
        expect.objectContaining({ key: "replicas", type: "integer" }),
      ],
    })
    expect(rpc.all("session.ui.handlePendingElicitation")[0]!.params).toEqual({
      sessionId: sid,
      requestId: "el-form",
      result: { action: "accept", content: { env: "prod", replicas: 3 } },
    })

    reply = { confirmed: true }
    rpc.event(sid, "elicitation.requested", {
      requestId: "el-url",
      elicitationSource: "oauth",
      mode: "url",
      message: "Authorize account",
      url: "https://example.com/auth",
    })
    await settle()
    expect(rpc.all("session.ui.handlePendingElicitation")[1]!.params).toEqual({
      sessionId: sid,
      requestId: "el-url",
      result: { action: "accept" },
    })
  })

  test("steering sends mode: 'immediate' while running and re-ensures session if server exits mid-steer", async () => {
    const { session, peer, peers, events } = setup({
      handle: (method, params, rpc) => {
        if (method === "session.send" && params.mode === "immediate" && params.prompt === "crash-steer") {
          rpc.exit(1, "boom")
          throw new Error("Connection closed")
        }
        return undefined
      },
    })
    await session.prompt({ id: "p1", text: "first", files: [] })
    await session.prompt({ id: "p2", text: "steer now", files: [] })

    const sends = peer().all("session.send")
    expect(sends.map((s) => s.params.mode)).toEqual(["enqueue", "immediate"])
    expect(events).toContainEqual({ type: "prompt.delivered", promptId: "p2" })

    // If steering fails after the server exited, prompt() re-opens via ensure() and starts a fresh turn
    await session.prompt({ id: "p3", text: "crash-steer", files: [] })
    expect(peers).toHaveLength(2)
    expect(peer().find("session.send")?.params).toMatchObject({ prompt: "crash-steer", mode: "enqueue" })
    expect(events).toContainEqual({ type: "turn.started", promptId: "p3" })
  })

  test("streaming: reasoning, text, report_intent hidden, tool.shell_output text, autopilot idle ignored, and usage/cost/maxPromptTokens", async () => {
    const { session, peer, events, kinds } = setup()
    await session.prompt({ id: "p1", text: "check repo", files: [] })
    const rpc = peer()
    const sid = session.nativeId!

    rpc.event(sid, "session.title_changed", { title: "Repo check" })
    rpc.event(sid, "assistant.reasoning_delta", { reasoningId: "r1", deltaContent: "Thinking..." })
    rpc.event(sid, "assistant.reasoning", { reasoningId: "r1", content: "Thinking..." })

    rpc.event(sid, "tool.execution_start", { toolCallId: "intent-1", toolName: "report_intent", arguments: { intent: "Testing" } })
    rpc.event(sid, "tool.execution_complete", { toolCallId: "intent-1", success: true })

    // tool.shell_output uses `text` field and tool.done does NOT include dead metadata.output
    rpc.event(sid, "tool.execution_start", { toolCallId: "sh-1", toolName: "bash", arguments: { command: "bun test" } })
    rpc.event(sid, "tool.shell_output", { toolCallId: "sh-1", text: "running tests...\n" })
    rpc.event(sid, "tool.execution_complete", { toolCallId: "sh-1", success: true, result: { content: "10 passed" } })

    // session.usage_info emits ONLY contextWindow (never context), and assistant.usage omits non-USD premium multiplier `cost`
    rpc.event(sid, "session.usage_info", { tokenLimit: 200_000, currentTokens: 12_000 })
    rpc.event(sid, "assistant.usage", {
      inputTokens: 10_000,
      outputTokens: 500,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 100,
      maxPromptTokens: 128_000,
      cost: 1,
    })

    // assistant.idle fires before session.idle in Copilot 1.0.129 and must NOT prematurely end the turn
    rpc.event(sid, "assistant.idle")
    // session.idle with mode: "autopilot" must NOT finish the turn
    rpc.event(sid, "session.idle", { mode: "autopilot" })
    expect(events.some((e) => e.type === "turn.completed")).toBe(false)

    rpc.event(sid, "assistant.message_delta", { messageId: "m1", deltaContent: "All " })
    rpc.event(sid, "assistant.message_delta", { messageId: "m1", deltaContent: "good." })
    rpc.event(sid, "assistant.message", { messageId: "m1", content: "All good." })
    rpc.event(sid, "session.idle")
    await settle()

    expect(events).toContainEqual({ type: "title", title: "Repo check" })
    expect(events.filter((e) => e.type === "tool.started")).toHaveLength(1)
    expect(events).toContainEqual({ type: "tool.updated", id: "sh-1", metadata: { output: "running tests...\n" } })
    expect(events).toContainEqual({ type: "tool.done", id: "sh-1", output: "10 passed" })
    expect(events.filter((e) => e.type === "usage")).toEqual([
      { type: "usage", contextWindow: 200_000 },
      {
        type: "usage",
        context: { input: 10_000, output: 500, reasoning: 0, cache: { read: 2_000, write: 100 } },
        contextWindow: 128_000,
      },
    ])
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })
    expect(kinds()).toContain("reasoning.done")
    expect(kinds()).toContain("text.done")
  })

  test("session.todos_changed reads SQL todos and emits todowrite started/updated/done", async () => {
    let calls = 0
    const { session, peer, events } = setup({
      handle: (method) => {
        if (method === "session.plan.readSqlTodos") {
          calls++
          return {
            rows:
              calls === 1
                ? [
                    { id: "t1", title: "Step 1", status: "in_progress" },
                    { id: "t2", title: "Step 2", status: "pending" },
                  ]
                : [
                    { id: "t1", title: "Step 1", status: "done" },
                    { id: "t2", title: "Step 2", status: "blocked" },
                  ],
          }
        }
        return undefined
      },
    })
    await session.prompt({ id: "p1", text: "plan work", files: [] })
    const rpc = peer()
    const sid = session.nativeId!

    rpc.event(sid, "session.todos_changed", {})
    await settle()
    rpc.event(sid, "session.todos_changed", {})
    await settle()
    rpc.event(sid, "session.idle")
    await settle()

    const started = events.find((e) => e.type === "tool.started" && e.call.name === "todowrite")
    expect(started).toMatchObject({
      type: "tool.started",
      call: {
        name: "todowrite",
        input: {
          todos: [
            { content: "Step 1", status: "in_progress" },
            { content: "Step 2", status: "pending" },
          ],
        },
      },
    })
    const finalTodos = [
      { content: "Step 1", status: "completed" },
      { content: "Step 2", status: "cancelled" },
    ]
    expect(events).toContainEqual({ type: "tool.updated", id: (started as any).call.id, input: { todos: finalTodos } })
    expect(events).toContainEqual({ type: "tool.done", id: (started as any).call.id, output: "2 todos", input: { todos: finalTodos } })
  })

  test("subagents: routing, unknown/finished agentId isolation, background survival, and idle interrupt", async () => {
    const { session, peer, events } = setup()
    await session.prompt({ id: "p1", text: "explore", files: [] })
    const rpc = peer()
    const sid = session.nativeId!

    // Unknown subagent event must NOT leak into root transcript
    rpc.event(sid, "assistant.message_delta", { deltaContent: "ghost" }, { agentId: "unknown-agent" })
    rpc.event(sid, "tool.execution_start", { toolCallId: "ghost-t", parentToolCallId: "missing-task", toolName: "bash", arguments: { command: "ls" } })

    // Foreground subagent
    rpc.event(sid, "tool.execution_start", {
      toolCallId: "task1",
      toolName: "task",
      arguments: { agent_type: "explore", description: "Find tests", prompt: "Locate test files" },
    })
    rpc.event(sid, "subagent.started", { toolCallId: "task1" }, { agentId: "agent-1" })
    rpc.event(sid, "assistant.message_delta", { deltaContent: "Searching" }, { agentId: "agent-1" })
    rpc.event(sid, "tool.execution_start", { toolCallId: "g1", parentToolCallId: "task1", toolName: "glob", arguments: { pattern: "*.test.ts" } })
    rpc.event(sid, "tool.execution_complete", { toolCallId: "g1", parentToolCallId: "task1", success: true, result: { content: "a.test.ts" } })
    rpc.event(sid, "tool.execution_complete", { toolCallId: "task1", success: true, result: { content: "Found 1 test" } })

    // Late event for finished subagent must NOT leak into root transcript
    rpc.event(sid, "assistant.message_delta", { deltaContent: "late-subagent" }, { agentId: "agent-1" })

    // Background subagent survives turn idle, then is interrupted even when root is idle
    rpc.event(sid, "tool.execution_start", {
      toolCallId: "task-bg",
      toolName: "task",
      arguments: { agent_type: "general", description: "Watch", prompt: "Watch build", mode: "background" },
    })
    rpc.event(sid, "tool.execution_complete", { toolCallId: "task-bg", success: true, result: { content: "Started" } })
    rpc.event(sid, "session.idle")
    await settle()

    expect(events.some((e) => (e.type === "text.delta" || e.type === "text.done") && JSON.stringify(e).includes("ghost"))).toBe(false)
    expect(events.some((e) => (e.type === "text.delta" || e.type === "text.done") && JSON.stringify(e).includes("late-subagent"))).toBe(false)
    expect(events.some((e) => e.type === "tool.started" && e.call.id === "ghost-t")).toBe(false)
    expect(events).toContainEqual(
      expect.objectContaining({ type: "subagent.started", id: "task1", agent: "explore", title: "Find tests", prompt: "Locate test files" }),
    )
    expect(events).toContainEqual({
      type: "subagent.event",
      id: "task1",
      event: expect.objectContaining({ type: "text.delta", delta: "Searching" }),
    })
    expect(events).toContainEqual({ type: "subagent.done", id: "task1", outcome: "succeeded", summary: "Found 1 test" })
    expect(events.some((e) => e.type === "subagent.done" && e.id === "task-bg")).toBe(false)

    await session.interrupt()
    expect(events).toContainEqual({ type: "subagent.done", id: "task-bg", outcome: "interrupted" })
  })

  test("compaction and no double turn.completed on idle-during-compact or process exit during session.send", async () => {
    const { session, peer, events } = setup({
      handle: (method, params, rpc) => {
        if (method === "session.history.compact") {
          // Spurious session.idle while compacting must not trigger an extra turn.completed
          rpc.event(params.sessionId, "session.idle")
          return { success: true, summaryContent: "Compacted context." }
        }
        return undefined
      },
    })
    await session.prompt({ id: "p1", text: "go", files: [] })
    const rpc = peer()
    const sid = session.nativeId!

    // Skipped auto-compaction must still emit completed to clear the running spinner
    rpc.event(sid, "session.compaction_start", {})
    rpc.event(sid, "session.compaction_complete", { success: true, outcome: "skipped" })
    rpc.event(sid, "session.idle")
    await settle()
    expect(events).toContainEqual({ type: "compaction", status: "started", auto: true })
    expect(events).toContainEqual({ type: "compaction", status: "completed" })

    const beforeCompact = events.filter((e) => e.type === "turn.completed").length
    await session.compact("cmp_1")
    expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(beforeCompact + 1)
    expect(events.slice(-4)).toEqual([
      { type: "turn.started", promptId: "cmp_1" },
      { type: "compaction", status: "started", auto: false },
      { type: "compaction", status: "completed", summary: "Compacted context." },
      { type: "turn.completed", outcome: "succeeded" },
    ])

    // Process exit during session.send must emit turn.completed exactly once
    const crashing = setup({
      handle: (method, _params, rpc) => {
        if (method === "session.send") {
          rpc.exit(1, "crashed")
          throw new Error("RPC closed")
        }
        return undefined
      },
    })
    await crashing.session.prompt({ id: "p-crash", text: "boom", files: [] })
    expect(crashing.events.filter((e) => e.type === "turn.completed")).toEqual([
      { type: "turn.completed", outcome: "failed", error: { type: "harness", message: "Copilot exited" } },
    ])

    // Prompt arriving during manual compact is dropped without emitting a duplicate turn.started
    let releaseCompact!: () => void
    const gated = setup({
      handle: (method) => {
        if (method === "session.history.compact") {
          return new Promise((resolve) => {
            releaseCompact = () => resolve({ success: true, summaryContent: "Done" })
          })
        }
        return undefined
      },
    })
    const compactRun = gated.session.compact("cmp_gate")
    await settle()
    await expect(gated.session.prompt({ id: "p-during-compact", text: "hi", files: [] })).rejects.toThrow("Compaction is in progress")
    expect(gated.events).toContainEqual({ type: "prompt.dropped", promptId: "p-during-compact" })
    releaseCompact()
    await compactRun
    expect(gated.events.filter((e) => e.type === "turn.started")).toHaveLength(1)
    expect(gated.events.filter((e) => e.type === "turn.completed")).toHaveLength(1)
  })

  test("configure() clears stale variant on model switch, switches mode, and finishes active turn on mid-turn sandbox change", async () => {
    const { session, peers, peer, events } = setup({ model: "gpt-5", variant: "medium", agent: "build" })
    await session.prompt({ id: "p1", text: "first", files: [] })
    const first = peer()
    const sid = session.nativeId!
    first.event(sid, "session.idle")
    await settle()

    await session.configure({ variant: "high" })
    expect(first.find("session.model.setReasoningEffort")?.params).toEqual({ sessionId: sid, reasoningEffort: "high" })

    // Switching model without passing variant clears stale reasoningEffort
    await session.configure({ model: "claude-sonnet-4.5" })
    expect(first.find("session.model.switchTo")?.params).toEqual({ sessionId: sid, modelId: "claude-sonnet-4.5" })

    await session.configure({ agent: "plan" })
    await session.configure({ agent: "build" })
    expect(first.all("session.mode.set").map((r) => r.params)).toEqual([
      { sessionId: sid, mode: "plan" },
      { sessionId: sid, mode: "interactive" },
    ])

    // Mid-turn sandbox change finishes the active turn cleanly instead of wedging running = true
    await session.prompt({ id: "p2", text: "running turn", files: [] })
    await session.configure({ sandbox: { mode: "workspace-write", network: false, writable: ["/tmp/out"] } })
    expect(first.closed).toBe(true)
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "interrupted" })

    // Next prompt spawns a fresh RPC, resumes with sandbox, and starts a new turn normally (not steering)
    await session.prompt({ id: "p3", text: "after sandbox", files: [] })
    expect(peers).toHaveLength(2)
    const second = peer()
    expect(second.find("session.resume")?.params).toMatchObject({
      sessionId: sid,
      suppressResumeEvent: true,
      permissions: { request: true, mode: "manual", sandbox: { enabled: true, addCurrentWorkingDirectory: true, allowBypass: false } },
      filesystem: { additionalDirectories: ["/tmp/out"] },
    })
    expect(second.find("session.send")?.params).toMatchObject({ prompt: "after sandbox", mode: "enqueue" })
  })

  test("interrupt() settle timeout stops wedged server, and session.abort failure still emits tool.done on running tools", async () => {
    const timedOut = setup({ interruptSettleMs: 15 })
    await timedOut.session.prompt({ id: "p1", text: "stuck", files: [] })
    const stuckRpc = timedOut.peer()
    await timedOut.session.interrupt()
    await settle(40)
    expect(timedOut.events.at(-1)).toEqual({ type: "turn.completed", outcome: "interrupted" })
    expect(stuckRpc.closed).toBe(true)

    const abortFails = setup({
      handle: (method) => {
        if (method === "session.abort") throw new Error("abort failed")
        return undefined
      },
    })
    await abortFails.session.prompt({ id: "p2", text: "run tool", files: [] })
    const failRpc = abortFails.peer()
    failRpc.event(abortFails.session.nativeId!, "tool.execution_start", {
      toolCallId: "t-run",
      toolName: "bash",
      arguments: { command: "sleep 60" },
    })
    await abortFails.session.interrupt()
    expect(abortFails.events).toContainEqual({ type: "tool.done", id: "t-run", output: "", error: "Interrupted" })
    expect(abortFails.events.at(-1)).toEqual({ type: "turn.completed", outcome: "interrupted" })
    expect(failRpc.closed).toBe(true)
  })

  test("customAgent prompt is retried after failed first send, prepended once, and lost-session resets nativeId", async () => {
    let failOnce = true
    const { session, peer, peers } = setup({
      customAgent: { ...SAMPLE_USER_AGENT, scope: "project" },
      handle: (method) => {
        if (method === "session.send" && failOnce) {
          failOnce = false
          throw new Error("session not found: lost")
        }
        return undefined
      },
    })
    await session.prompt({ id: "p1", text: "check this", files: [] })
    await settle()
    expect(session.nativeId).toBeUndefined()

    // Retry creates a fresh session and still includes customAgent instructions
    await session.prompt({ id: "p2", text: "retry this", files: [] })
    expect(peers).toHaveLength(2)
    expect(peer().find("session.create")).toBeDefined()
    expect(peer().all("session.send")[0]!.params.prompt).toBe("Review.\n\nretry this")
    peer().event(session.nativeId!, "session.idle")
    await settle()

    await session.prompt({ id: "p3", text: "follow up", files: [] })
    expect(peer().all("session.send")[1]!.params.prompt).toBe("follow up")
  })

  test("listNative() calls session.list directly (returning [] on 401) and readNative() reconstructs transcript cleanly", async () => {
    const signedOut = setup({
      handle: (method) => {
        if (method === "session.list") throw new Error("401 unauthenticated")
        return undefined
      },
    })
    expect(await signedOut.driver.listNative({ directory: "/repo", limit: 5 })).toEqual([])
    expect(signedOut.peer().methods()).not.toContain("auth.getStatus")

    const { driver, peer } = setup({
      handle: (method) => {
        if (method === "session.list") {
          return {
            sessions: [
              { sessionId: "old", summary: "Older chat", context: { cwd: "/repo" }, modifiedTime: "2026-01-01T00:00:00Z", startTime: "2026-01-01T00:00:00Z" },
              { sessionId: "newest", summary: "Latest chat", context: { cwd: "/repo" }, modifiedTime: "2026-01-03T00:00:00Z", startTime: "2026-01-02T00:00:00Z" },
              { sessionId: "mid", summary: "Middle chat", context: { cwd: "/repo" }, modifiedTime: "2026-01-02T00:00:00Z" },
            ],
          }
        }
        if (method === "session.getMessages") {
          return {
            events: [
              { id: "e1", type: "user.message", timestamp: 1700000000, data: { content: "Inspect tests" } },
              { id: "e2", type: "assistant.reasoning", timestamp: 1700000001, data: { content: "Need to run grep" } },
              { id: "e3", type: "tool.execution_start", timestamp: 1700000002, data: { toolCallId: "ri", toolName: "report_intent" } },
              { id: "e4", type: "tool.execution_complete", timestamp: 1700000002, data: { toolCallId: "ri", success: true } },
              { id: "e5", type: "tool.execution_start", timestamp: 1700000003, data: { toolCallId: "t1", toolName: "bash", arguments: { command: "ls" } } },
              { id: "e6", type: "tool.execution_complete", timestamp: 1700000004, data: { toolCallId: "t1", success: true, result: { content: "a.ts" } } },
              { id: "e7", type: "assistant.message", agentId: "sub-1", timestamp: 1700000005, data: { content: "subagent text" } },
              { id: "e8", type: "assistant.message", timestamp: 1700000006, data: { messageId: "m1", content: "Done inspecting", model: "gpt-5" } },
            ],
          }
        }
        return undefined
      },
    })

    const listed = await driver.listNative({ directory: "/repo", limit: 2 })
    expect(peer().methods()).not.toContain("auth.getStatus")
    expect(peer().find("session.list")?.params).toEqual({ filter: { cwd: "/repo" } })
    expect(listed.map((s) => s.id)).toEqual(["newest", "mid"])

    const messages = await driver.readNative({ directory: "/repo", id: "newest" })
    expect(peer().find("session.resume")?.params).toEqual({
      sessionId: "newest",
      workingDirectory: "/repo",
      suppressResumeEvent: true,
    })
    expect(peer().find("session.getMessages")?.params).toEqual({ sessionId: "newest" })
    expect(peer().find("session.detach")?.params).toEqual({ sessionId: "newest" })
    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({ role: "user", text: "Inspect tests" })
    expect(messages[1]).toMatchObject({
      role: "assistant",
      reasoning: "Need to run grep",
      text: "Done inspecting",
      model: "gpt-5",
      tools: [expect.objectContaining({ id: "t1", name: "bash", output: "a.ts" })],
    })
  })

  test("runtime.connect receives headless command, cwd, session env overrides, and stripped NODE_DEBUG", async () => {
    const { session, peer } = setup({
      directory: "/work/repo",
      baseEnv: {
        PATH: "/usr/bin:/bin",
        HOME: "/home/tester",
        NODE_DEBUG: "fs,stream",
        WINDOW_VAR: "from-window",
      },
      env: {
        MI_MCP_URL: "http://127.0.0.1:1234/mcp/session",
        NODE_DEBUG: "child",
      },
    })
    await session.prompt({ id: "p1", text: "hi", files: [] })
    const opts = peer().options
    expect(opts.command).toEqual(["/bin/copilot", "--headless", "--no-auto-update", "--disable-client-telemetry", "--stdio"])
    expect(opts.cwd).toBe("/work/repo")
    expect(opts.env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/home/tester",
      PWD: "/work/repo",
      WINDOW_VAR: "from-window",
      MI_MCP_URL: "http://127.0.0.1:1234/mcp/session",
    })
  })
})
