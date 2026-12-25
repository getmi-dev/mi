// Muse Code driver tests against a scripted MSP JSON-RPC 2.0 server: status probe, handshake, permissions,
// streaming items/deltas/usage, steering, plan mode, MCP servers, compaction, subagents, resume, and native reads.
import { describe, expect, test } from "bun:test"
import type { PermissionAnswer } from "../src/driver"
import { MuseDriver } from "../src/drivers/muse"
import { StdioRpcError, type StdioRpcOptions } from "../src/drivers/stdio-rpc"
import { subjectFor } from "../src/subject"
import {
  createTestHost,
  SAMPLE_MCP_SERVERS,
  SAMPLE_USER_AGENT,
  ScriptedRpcServer,
  settle,
  testNotInstalledContract,
} from "./driver-testkit"

interface MuseServerHandle {
  readonly rpc: ScriptedRpcServer
  readonly options: StdioRpcOptions
  readonly requests: ReadonlyArray<{ method: string; params: any }>
  readonly notifications: ReadonlyArray<{ method: string; params: unknown }>
  readonly closed: boolean
  send(method: string, params: Record<string, unknown>, sessionId?: string): void
  sendGlobal(method: string, params: Record<string, unknown>): void
  ask(method: string, params: Record<string, unknown>, sessionId?: string): Promise<unknown>
  exit(code: number | null, stderr?: string): void
  find(method: string): { method: string; params: any } | undefined
}

function createMuseServerHandle(
  options: StdioRpcOptions,
  replies: Record<string, (params: any) => unknown>,
): MuseServerHandle {
  const rpc = new ScriptedRpcServer(options, (method, params) => {
    const handler = replies[method]
    return handler ? handler(params) : {}
  })
  return {
    rpc,
    options,
    get requests() {
      return rpc.sent as Array<{ method: string; params: any }>
    },
    get notifications() {
      return rpc.sent.filter((entry) => entry.method === "initialized")
    },
    get closed() {
      return rpc.closed
    },
    send: (method, params, sessionId = "sess-1") => rpc.emit(method, { sessionId, ...params }),
    sendGlobal: (method, params) => rpc.emit(method, params),
    ask: (method, params, sessionId = "sess-1") => rpc.ask(method, { sessionId, ...params }),
    exit: (code, stderr = "") => rpc.exit(code, stderr),
    find: (method) => rpc.sent.find((entry) => entry.method === method) as { method: string; params: any } | undefined,
  }
}

function defaultReplies(overrides: Record<string, (params: any) => unknown> = {}): Record<string, (params: any) => unknown> {
  let turnSeq = 0
  return {
    initialize: () => ({
      schema: { version: 1, fingerprint: "fp-v1" },
      grantedCapabilities: ["sessionMcp"],
      serverInfo: { name: "muse", version: "1.4.4-R2" },
    }),
    "model/list": () => ({
      providerId: "meta",
      source: "providerCatalog",
      models: [
        {
          modelId: "muse-1",
          displayLabel: "muse-1",
          providerId: "meta",
          isDefault: true,
          contextLimit: 200_000,
          variants: ["low", "medium", "high", "max"],
          defaultReasoningEffort: "high",
        },
        {
          modelId: "muse-fast",
          displayLabel: "Muse Fast",
          providerId: "meta",
          isDefault: false,
          contextLimit: 128_000,
          variants: "unknown",
        },
      ],
    }),
    "usage/read": () => ({
      usage: {
        observedAtMs: 1_700_000_000_000,
        tier: "pro",
        window: { usedPercent: 42.4, windowDurationMins: 300, resetsAtMs: 1_700_018_000_000 },
        weekly: { usedPercent: 18.6, resetsAtMs: 1_700_600_000_000 },
      },
    }),
    "session/start": () => ({
      session: { sessionId: "sess-1", modelId: "muse-1", providerId: "meta" },
    }),
    "session/resume": (params) => ({
      session: { sessionId: params.sessionId ?? "sess-1", modelId: "muse-1", providerId: "meta" },
    }),
    "session/setApprovalMode": () => ({ status: "accepted", applyOutcome: "completed" }),
    "session/setModel": () => ({ status: "accepted" }),
    "session/setReasoningEffort": () => ({ status: "accepted" }),
    "skill/list": () => ({
      skills: [{ selector: "review", displayName: "Review", description: "Code review", argumentHint: "<path>", source: "project" }],
    }),
    "turn/start": () => ({ turnId: `turn-${++turnSeq}`, disposition: "started", startedNewTurn: true, status: "accepted" }),
    "turn/steer": (params) => ({ turnId: params.expectedTurnId, status: "accepted" }),
    "turn/interrupt": (params) => ({ turnId: params.turnId, status: "accepted" }),
    "approval/decide": (params) => ({ approvalId: params.approvalId, commandId: params.commandId, status: "accepted", terminal: true }),
    "userInput/answer": () => ({ status: "accepted" }),
    "userInput/cancel": () => ({ status: "accepted" }),
    "session/compact": () => ({ status: "accepted" }),
    "subagent/stop": () => ({ status: "accepted" }),
    ...overrides,
  }
}

function setup(options: {
  replies?: Record<string, (params: any) => unknown>
  model?: string
  variant?: string
  agent?: "build" | "plan"
  access?: "project" | "full"
  resume?: string
  mcpServers?: typeof SAMPLE_MCP_SERVERS
  customAgent?: typeof SAMPLE_USER_AGENT
  answer?: PermissionAnswer
  onPermission?: (call: import("../src/driver").ToolCall, signal: AbortSignal) => Promise<PermissionAnswer>
  answers?: Record<string, unknown>
  interruptSettleMs?: number
  version?: () => Promise<string | undefined>
} = {}) {
  const servers: MuseServerHandle[] = []
  const replies = defaultReplies(options.replies)
  const driver = new MuseDriver({
    executable: () => "/usr/local/bin/muse",
    ...(options.version ? { version: options.version } : {}),
    ...(options.interruptSettleMs !== undefined ? { interruptSettleMs: options.interruptSettleMs } : {}),
    connect: (rpcOptions) => {
      const handle = createMuseServerHandle(rpcOptions, replies)
      servers.push(handle)
      return handle.rpc
    },
  })
  const recorded = createTestHost({
    ...(options.answer ? { answer: options.answer } : {}),
    ...(options.onPermission ? { onPermission: options.onPermission } : {}),
    ...(options.answers ? { answers: options.answers } : {}),
  })
  const session = driver.start(
    {
      directory: "/repo",
      model: options.model ?? "muse-1",
      ...(options.variant ? { variant: options.variant } : {}),
      agent: options.agent ?? "build",
      access: options.access ?? "project",
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
      ...(options.customAgent ? { customAgent: options.customAgent } : {}),
    },
    recorded.host,
  )
  return { driver, session, servers, server: () => servers.at(-1)!, ...recorded }
}

describe("MuseDriver", () => {
  testNotInstalledContract("muse", () => new MuseDriver({ executable: () => undefined }), "muse")

  test("status probe uses read-only serve args, validates handshake, and returns models, plan, and limits", async () => {
    const { driver, server } = setup({ version: async () => "muse 1.4.4-R2" })
    const status = await driver.status()

    expect(server().options.jsonrpcVersion).toBe(true)
    expect(server().options.command).toEqual([
      "/usr/local/bin/muse",
      "serve",
      "--disable-shell",
      "--disable-write",
      "--no-session-log",
    ])
    expect(server().find("initialize")?.params).toEqual({
      clientInfo: { name: "mi", title: "Mi", version: "0.1.0" },
      capabilities: { requestedCapabilities: [] },
    })
    expect(server().notifications).toEqual([{ method: "initialized", params: undefined }])
    expect(server().closed).toBe(true)

    expect(status).toMatchObject({
      installed: true,
      version: "1.4.4-R2",
      signedIn: true,
      plan: "pro",
      defaultModel: "muse-1",
      models: [
        {
          id: "muse-1",
          name: "Muse 1",
          variants: ["low", "medium", "high", "max"],
          defaultVariant: "high",
          contextWindow: 200_000,
        },
        {
          id: "muse-fast",
          name: "Muse Fast",
          variants: ["low", "medium", "high", "xhigh", "max"],
          defaultVariant: "high",
          contextWindow: 128_000,
        },
      ],
      limits: [
        { id: "window", label: "5-hour limit", usedPercent: 42, resetsAt: 1_700_018_000_000 },
        { id: "weekly", label: "Weekly limit", usedPercent: 19, resetsAt: 1_700_600_000_000 },
      ],
    })
  })

  test("status probe reports sign-in hint when authRequired or model catalog is empty", async () => {
    const authErr = setup({
      replies: {
        "model/list": () => {
          throw new StdioRpcError("model/list", {
            code: -32010,
            message: "Authentication required",
            data: { kind: "authRequired" },
          })
        },
      },
    })
    expect(await authErr.driver.status()).toMatchObject({
      installed: true,
      signedIn: false,
      models: [],
      problem: "Muse Code is not signed in. Run `muse login`, then try again.",
    })

    const empty = setup({
      replies: { "model/list": () => ({ providerId: "meta", models: [] }) },
    })
    expect(await empty.driver.status()).toMatchObject({
      installed: true,
      signedIn: false,
      models: [],
      problem: "Muse Code is not signed in. Run `muse login`, then try again.",
    })
  })

  test("initialize rejects unsupported MSP schema version", async () => {
    const { driver } = setup({
      replies: { initialize: () => ({ schema: { version: 2 }, grantedCapabilities: [] }) },
    })
    const status = await driver.status()
    expect(status.problem).toContain("unsupported MSP protocol version")
  })

  test("session launch flags respect access sandbox fence and always enforce :ask-me + promptUnmatched", async () => {
    const project = setup({ access: "project" })
    await project.session.prompt({ id: "p1", text: "hi", files: [] })
    expect(project.server().options.command).toEqual(["/usr/local/bin/muse", "serve", "--trust-workspace"])
    expect(project.server().find("session/start")?.params).toMatchObject({
      workspaceRoot: "/repo",
      permissionProfile: ":ask-me",
      approvalMode: "promptUnmatched",
      modelId: "muse-1",
    })

    const full = setup({ access: "full" })
    await full.session.prompt({ id: "p2", text: "hi", files: [] })
    expect(full.server().options.command).toEqual(["/usr/local/bin/muse", "serve", "--trust-workspace", "--disable-sandbox"])
    expect(full.server().find("session/start")?.params).toMatchObject({
      permissionProfile: ":ask-me",
      approvalMode: "promptUnmatched",
    })
  })

  test("plan mode disables shell/write flags and switching to build restarts and resumes", async () => {
    const ctx = setup({ agent: "plan" })
    await ctx.session.prompt({ id: "p1", text: "plan this", files: [] })
    expect(ctx.servers).toHaveLength(1)
    expect(ctx.server().options.command).toEqual([
      "/usr/local/bin/muse",
      "serve",
      "--trust-workspace",
      "--disable-shell",
      "--disable-write",
    ])
    ctx.server().send("turn/completed", { turnId: "turn-1", terminal: "completed" })

    await ctx.session.configure({ agent: "build" })
    await ctx.session.prompt({ id: "p2", text: "implement it", files: [] })
    expect(ctx.servers).toHaveLength(2)
    expect(ctx.servers[0]!.closed).toBe(true)
    expect(ctx.server().options.command).toEqual(["/usr/local/bin/muse", "serve", "--trust-workspace"])
    expect(ctx.server().find("session/resume")?.params).toMatchObject({
      sessionId: "sess-1",
      permissionProfile: ":ask-me",
    })
    expect(ctx.server().find("session/setApprovalMode")?.params).toMatchObject({
      sessionId: "sess-1",
      mode: "promptUnmatched",
    })
  })

  test("streams text, reasoning, tools (OpenCode shapes + MCP), todos, usage, and turn completion", async () => {
    const ctx = setup({ variant: "high", mcpServers: SAMPLE_MCP_SERVERS })
    await ctx.session.prompt({ id: "p1", text: "check repo", files: [] })

    expect(ctx.server().find("turn/start")?.params).toMatchObject({
      sessionId: "sess-1",
      reasoningEffort: "high",
      input: [{ type: "text", text: "check repo" }],
      workspaceRoots: ["/repo"],
    })

    // Reasoning deltas & done
    ctx.server().send("item/started", { item: { itemId: "r1", kind: "reasoning", revision: 1, status: "inProgress" } })
    ctx.server().send("item/delta", { itemId: "r1", field: "summary.0", delta: "Thinking..." })
    ctx.server().send("item/completed", {
      item: { itemId: "r1", kind: "reasoning", revision: 2, status: "completed", summary: ["Thinking..."] },
    })

    // Shell tool call with live output delta
    ctx.server().send("item/started", {
      item: { itemId: "t1", kind: "toolCall", revision: 1, status: "inProgress", tool: "bash", args: JSON.stringify({ command: "ls -la" }) },
    })
    ctx.server().send("item/delta", { itemId: "t1", field: "output", delta: "README.md\n" })
    ctx.server().send("item/completed", {
      item: {
        itemId: "t1",
        kind: "toolCall",
        revision: 2,
        status: "completed",
        tool: "bash",
        args: JSON.stringify({ command: "ls -la" }),
        visibleOutput: "README.md\n",
        exitCode: 0,
      },
    })

    // Edit & MCP tool calls
    ctx.server().send("item/completed", {
      item: {
        itemId: "t2",
        kind: "toolCall",
        revision: 1,
        status: "completed",
        tool: "edit_file",
        args: JSON.stringify({ file_path: "a.ts", old_string: "foo", new_string: "bar" }),
        visibleOutput: "edited",
      },
    })
    ctx.server().send("item/completed", {
      item: {
        itemId: "t3",
        kind: "toolCall",
        revision: 1,
        status: "completed",
        tool: "mcp__fs__read_file",
        args: JSON.stringify({ path: "a.ts" }),
        visibleOutput: "bar",
      },
    })

    // Todo list, context usage, token usage, title
    ctx.server().send("session/todoListChanged", {
      items: [
        { text: "Read repo", status: "completed" },
        { text: "Fix bug", status: "inProgress" },
      ],
    })
    ctx.server().send("session/contextUsage", { usedTokens: 1200, windowTokens: 200_000 })
    ctx.server().send("session/tokenUsage", {
      turnId: "turn-1",
      promptTokens: 1000,
      usage: { inputTokens: 1000, outputTokens: 200, cachedTokens: 300, reasoningTokens: 50, cacheReadTokens: 300, cacheWriteTokens: 100 },
    })
    ctx.server().send("session/nameChanged", { generatedName: "Repo inspection", name: "repo-inspection" })

    // Agent text deltas & done
    ctx.server().send("item/started", { item: { itemId: "m1", kind: "agentMessage", revision: 1, status: "inProgress", text: "" } })
    ctx.server().send("item/delta", { itemId: "m1", delta: "All " })
    ctx.server().send("item/delta", { itemId: "m1", delta: "good." })
    ctx.server().send("item/completed", { item: { itemId: "m1", kind: "agentMessage", revision: 2, status: "completed", text: "All good." } })

    // Turn completed
    ctx.server().send("turn/completed", { turnId: "turn-1", terminal: "completed" })

    expect(ctx.events).toContainEqual({ type: "reasoning.delta", id: "r1", delta: "Thinking..." })
    expect(ctx.events).toContainEqual({ type: "reasoning.done", id: "r1", text: "Thinking..." })
    expect(ctx.events).toContainEqual({
      type: "tool.started",
      call: { id: "t1", name: "bash", input: { command: "ls -la" }, native: { name: "bash", input: { command: "ls -la" } } },
    })
    expect(ctx.events).toContainEqual({ type: "tool.updated", id: "t1", metadata: { output: "README.md\n" } })
    expect(ctx.events).toContainEqual({
      type: "tool.done",
      id: "t1",
      output: "README.md\n",
      metadata: { output: "README.md\n", exit: 0 },
    })
    const editDone = ctx.events.find((e) => e.type === "tool.done" && e.id === "t2")
    expect(editDone).toMatchObject({
      type: "tool.done",
      id: "t2",
      metadata: { files: [{ filePath: "a.ts", type: "update", additions: 1, deletions: 1 }] },
    })
    expect(ctx.events).toContainEqual({
      type: "tool.started",
      call: { id: "t3", name: "fs_read_file", input: { path: "a.ts" }, native: { name: "mcp__fs__read_file", input: { path: "a.ts" } } },
    })
    expect(ctx.events).toContainEqual({
      type: "usage",
      context: { input: 600, output: 200, reasoning: 50, cache: { read: 300, write: 100 } },
      contextWindow: 200_000,
    })
    expect(ctx.events).toContainEqual({ type: "title", title: "Repo inspection" })
    expect(ctx.events).toContainEqual({ type: "text.delta", id: "m1", delta: "All " })
    expect(ctx.events).toContainEqual({ type: "text.done", id: "m1", text: "All good." })
    expect(ctx.events).toContainEqual({ type: "turn.completed", outcome: "succeeded", checkpoint: "turn-1" })
  })

  test("approval/decide picks ONLY single-use allow/deny choices and aborts pending approvals on interrupt", async () => {
    // Allow once (never session/persistent even if listed first)
    const allowCtx = setup({ answer: { allow: true } })
    await allowCtx.session.prompt({ id: "p1", text: "run", files: [] })
    allowCtx.server().send("approval/requested", {
      approvalId: "ap-1",
      itemId: "t1",
      toolName: "bash",
      rawArgs: JSON.stringify({ command: "echo hi" }),
      currentRequirementId: { approvalId: "ap-1", sourceIndex: 0 },
      availableChoices: [
        { choiceId: "session-yes", label: "Allow for session", decision: "approvedForSession", scope: "session" },
        { choiceId: "once-yes", label: "Allow once", decision: "approved", scope: "once" },
        { choiceId: "abort-no", label: "Abort", decision: "abort", scope: "once" },
      ],
      subject: { kind: "shell", command: "echo hi" },
    })
    await settle()
    expect(allowCtx.permissionCalls[0]).toMatchObject({ id: "t1", name: "bash", input: { command: "echo hi" } })
    expect(allowCtx.server().find("approval/decide")?.params).toMatchObject({
      sessionId: "sess-1",
      approvalId: "ap-1",
      requirementId: { approvalId: "ap-1", sourceIndex: 0 },
      choiceId: "once-yes",
    })

    // Deny falls back to abort for shell approvals and passes feedback when accepted
    const denyCtx = setup({ answer: { allow: false, message: "Too risky" } })
    await denyCtx.session.prompt({ id: "p1", text: "run", files: [] })
    const receipt = await denyCtx.server().ask("approval/request", {
      approvalId: "ap-2",
      itemId: "t2",
      toolName: "bash",
      rawArgs: JSON.stringify({ command: "rm -rf /tmp/x" }),
      currentRequirementId: { approvalId: "ap-2", sourceIndex: 0 },
      availableChoices: [
        { choiceId: "once-yes", label: "Allow once", decision: "approved", scope: "once" },
        { choiceId: "abort-no", label: "Abort", decision: "abort", scope: "once", acceptsFeedback: true },
      ],
      subject: { kind: "shell", command: "rm -rf /tmp/x" },
    })
    expect(receipt).toEqual({})
    await settle()
    expect(denyCtx.server().find("approval/decide")?.params).toMatchObject({
      approvalId: "ap-2",
      choiceId: "abort-no",
      feedback: "Too risky",
    })

    // Interrupt aborts pending host.permission and sends no stale approval/decide
    let aborted = false
    const abortCtx = setup({
      interruptSettleMs: 30,
      onPermission: (_call, signal) =>
        new Promise<PermissionAnswer>((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true
            resolve({ allow: false, message: "Aborted" })
          })
        }),
    })
    await abortCtx.session.prompt({ id: "p1", text: "run", files: [] })
    abortCtx.server().send("approval/requested", {
      approvalId: "ap-3",
      itemId: "t3",
      toolName: "edit_file",
      rawArgs: JSON.stringify({ file_path: "x.ts" }),
      currentRequirementId: { approvalId: "ap-3", sourceIndex: 0 },
      availableChoices: [{ choiceId: "once-yes", label: "Allow", decision: "approved", scope: "once" }],
      subject: { kind: "fileAccess", access: "write", path: "x.ts" },
    })
    await settle()
    await abortCtx.session.interrupt()
    await settle()
    expect(aborted).toBe(true)
    expect(abortCtx.server().find("approval/decide")).toBeUndefined()
    expect(abortCtx.server().find("turn/interrupt")?.params).toMatchObject({ sessionId: "sess-1", turnId: "turn-1" })
  })

  test("aligns approval subjects (quoted shell argv, fileAccess read/write, network, MCP) with subjectFor", async () => {
    const ctx = setup({ answer: { allow: true }, mcpServers: SAMPLE_MCP_SERVERS })
    await ctx.session.prompt({ id: "p1", text: "check approvals", files: [] })

    // 1. Shell approval with stage.argv containing spaces/quotes
    ctx.server().send("approval/requested", {
      approvalId: "ap-sh",
      itemId: "t-sh",
      toolName: "exec_command",
      rawArgs: JSON.stringify({ cmd: "ignored" }),
      currentRequirementId: { approvalId: "ap-sh", sourceIndex: 1 },
      availableChoices: [{ choiceId: "once", decision: "approved", scope: "once" }],
      subject: {
        kind: "shell",
        stages: [
          { argv: ["cat", "/etc/my hosts"], requirementId: { approvalId: "ap-sh", sourceIndex: 1 } },
        ],
      },
    })

    // 2. fileAccess read (external path, non-canonical toolName)
    ctx.server().send("approval/requested", {
      approvalId: "ap-rd",
      itemId: "t-rd",
      toolName: "read_file",
      rawArgs: JSON.stringify({ file_path: "ignored.txt" }),
      currentRequirementId: { approvalId: "ap-rd", sourceIndex: 0 },
      availableChoices: [{ choiceId: "once", decision: "approved", scope: "once" }],
      subject: { kind: "fileAccess", access: "read", path: "/etc/hosts" },
    })

    // 3. fileAccess write with multiple paths
    ctx.server().send("approval/requested", {
      approvalId: "ap-ed",
      itemId: "t-ed",
      toolName: "edit_file",
      rawArgs: JSON.stringify({ file_path: "src/a.ts" }),
      currentRequirementId: { approvalId: "ap-ed", sourceIndex: 0 },
      availableChoices: [{ choiceId: "once", decision: "approved", scope: "once" }],
      subject: { kind: "fileAccess", access: "write", path: "src/a.ts", paths: ["src/a.ts", "/tmp/out.ts"] },
    })

    // 4. network approval
    ctx.server().send("approval/requested", {
      approvalId: "ap-net",
      itemId: "t-net",
      toolName: "fetch_url",
      rawArgs: JSON.stringify({}),
      currentRequirementId: { approvalId: "ap-net", sourceIndex: 0 },
      availableChoices: [{ choiceId: "once", decision: "approved", scope: "once" }],
      subject: { kind: "network", protocol: "https", host: "example.com", origin: { url: "https://example.com/api" } },
    })

    // 5. MCP approvals with mcp:<server>:<tool> and <server>/<tool>
    ctx.server().send("approval/requested", {
      approvalId: "ap-mcp1",
      itemId: "t-mcp1",
      toolName: "mcp:github:create_issue",
      rawArgs: JSON.stringify({ title: "Bug" }),
      currentRequirementId: { approvalId: "ap-mcp1", sourceIndex: 0 },
      availableChoices: [{ choiceId: "once", decision: "approved", scope: "once" }],
    })
    ctx.server().send("approval/requested", {
      approvalId: "ap-mcp2",
      itemId: "t-mcp2",
      toolName: "fs/read_file",
      rawArgs: JSON.stringify({ path: "a.ts" }),
      currentRequirementId: { approvalId: "ap-mcp2", sourceIndex: 0 },
      availableChoices: [{ choiceId: "once", decision: "approved", scope: "once" }],
    })

    await settle()
    expect(ctx.permissionCalls).toHaveLength(6)

    expect(ctx.permissionCalls[0]!.native).toEqual({ name: "bash", input: { command: "cat '/etc/my hosts'" } })
    expect(subjectFor(ctx.permissionCalls[0]!.native.name, ctx.permissionCalls[0]!.native.input, "/repo")).toMatchObject({
      action: "shell",
      resources: ["cat /etc/my hosts"],
      reads: { resources: ["/etc/my hosts"], external: ["/etc/*"] },
    })

    expect(ctx.permissionCalls[1]!.native).toEqual({ name: "read", input: { path: "/etc/hosts" } })
    expect(subjectFor(ctx.permissionCalls[1]!.native.name, ctx.permissionCalls[1]!.native.input, "/repo")).toMatchObject({
      action: "read",
      resources: ["/etc/hosts"],
      external: ["/etc/*"],
    })

    expect(ctx.permissionCalls[2]!.native).toEqual({
      name: "edit",
      input: { path: "src/a.ts", paths: ["src/a.ts", "/tmp/out.ts"] },
    })
    expect(subjectFor(ctx.permissionCalls[2]!.native.name, ctx.permissionCalls[2]!.native.input, "/repo")).toMatchObject({
      action: "edit",
      resources: ["src/a.ts", "src/a.ts", "/tmp/out.ts"],
      external: ["/tmp/*"],
    })

    expect(ctx.permissionCalls[3]!.native).toEqual({ name: "webfetch", input: { url: "https://example.com/api" } })
    expect(subjectFor(ctx.permissionCalls[3]!.native.name, ctx.permissionCalls[3]!.native.input, "/repo")).toMatchObject({
      action: "webfetch",
      resources: ["https://example.com/api"],
    })

    expect(ctx.permissionCalls[4]!.native).toEqual({ name: "mcp__github__create_issue", input: { title: "Bug" } })
    expect(subjectFor(ctx.permissionCalls[4]!.native.name, ctx.permissionCalls[4]!.native.input, "/repo")).toMatchObject({
      action: "github_create_issue",
    })

    expect(ctx.permissionCalls[5]!.native).toEqual({ name: "mcp__fs__read_file", input: { path: "a.ts" } })
    expect(subjectFor(ctx.permissionCalls[5]!.native.name, ctx.permissionCalls[5]!.native.input, "/repo")).toMatchObject({
      action: "fs_read_file",
    })
  })

  test("falls back to deny/abort (never persistent scope or hang) when single-use allow choice is missing", async () => {
    const fallbackCtx = setup({ answer: { allow: true } })
    await fallbackCtx.session.prompt({ id: "p1", text: "run", files: [] })
    fallbackCtx.server().send("approval/requested", {
      approvalId: "ap-persist",
      itemId: "t1",
      toolName: "bash",
      rawArgs: JSON.stringify({ command: "echo hi" }),
      currentRequirementId: { approvalId: "ap-persist", sourceIndex: 0 },
      availableChoices: [
        { choiceId: "session-yes", label: "Allow for session", decision: "approvedForSession", scope: "session" },
        { choiceId: "abort-no", label: "Abort", decision: "abort", scope: "once", acceptsFeedback: true },
      ],
      subject: { kind: "shell", command: "echo hi" },
    })
    await settle()
    expect(fallbackCtx.server().find("approval/decide")?.params).toMatchObject({
      approvalId: "ap-persist",
      choiceId: "abort-no",
      feedback: expect.stringContaining("single-use"),
    })
    expect(fallbackCtx.logs.some((entry) => entry.message.includes("no single-use allow choice"))).toBe(true)

    // When neither single-use allow nor deny/abort exists, interrupts instead of hanging.
    const noChoiceCtx = setup({ answer: { allow: true }, interruptSettleMs: 30 })
    await noChoiceCtx.session.prompt({ id: "p1", text: "run", files: [] })
    noChoiceCtx.server().send("approval/requested", {
      approvalId: "ap-none",
      itemId: "t2",
      toolName: "bash",
      rawArgs: JSON.stringify({ command: "echo hi" }),
      currentRequirementId: { approvalId: "ap-none", sourceIndex: 0 },
      availableChoices: [
        { choiceId: "session-yes", label: "Allow for session", decision: "approvedForSession", scope: "session" },
      ],
      subject: { kind: "shell", command: "echo hi" },
    })
    await settle()
    expect(noChoiceCtx.server().find("approval/decide")).toBeUndefined()
    expect(noChoiceCtx.server().find("turn/interrupt")).toBeDefined()
  })

  test("userInput/requested prompts host.question and sends userInput/answer", async () => {
    const ctx = setup({ answers: { q1: "TypeScript" } })
    await ctx.session.prompt({ id: "p1", text: "ask me", files: [] })
    ctx.server().send("userInput/requested", {
      userInputId: "ui-1",
      turnId: "turn-1",
      questions: [
        {
          id: "q1",
          header: "Language",
          question: "Which language?",
          options: [{ label: "TypeScript", description: "Typed JS" }, { label: "Rust" }],
          selection: { mode: "single" },
        },
      ],
    })
    await settle()
    expect(ctx.forms).toHaveLength(1)
    expect(ctx.server().find("userInput/answer")?.params).toMatchObject({
      sessionId: "sess-1",
      userInputId: "ui-1",
      answers: [{ questionId: "q1", selectedLabel: "TypeScript" }],
    })
  })

  test("steering emits prompt.delivered when confirmed and prompt.dropped when turn finishes unread", async () => {
    const ctx = setup()
    await ctx.session.prompt({ id: "p1", text: "first", files: [] })
    await ctx.session.prompt({ id: "p2", text: "steer delivered", files: [] })
    const steer1 = ctx.server().requests.filter((r) => r.method === "turn/steer")[0]!
    expect(steer1.params).toMatchObject({
      sessionId: "sess-1",
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "steer delivered" }],
    })
    ctx.server().send("item/started", {
      item: { itemId: "u2", kind: "userMessage", revision: 1, status: "completed", commandId: steer1.params.commandId, steered: true },
    })
    expect(ctx.events).toContainEqual({ type: "prompt.delivered", promptId: "p2" })

    await ctx.session.prompt({ id: "p3", text: "steer dropped", files: [] })
    ctx.server().send("turn/completed", { turnId: "turn-1", terminal: "completed" })
    expect(ctx.events).toContainEqual({ type: "prompt.dropped", promptId: "p3" })
  })

  test("passes MCP servers only when sessionMcp is granted, and passes customAgent developerPrompt", async () => {
    const granted = setup({ mcpServers: SAMPLE_MCP_SERVERS, customAgent: SAMPLE_USER_AGENT })
    await granted.session.prompt({ id: "p1", text: "hi", files: [] })
    expect(granted.server().find("session/start")?.params.config).toEqual({
      developerPrompt: "Review.",
      mcpServers: {
        fs: { transport: "stdio", mode: "optional", command: "npx", args: ["-y", "fs-server"], env: { ROOT: "/p" } },
        api: { transport: "streamableHttp", mode: "optional", url: "https://example.com/mcp", headers: { Authorization: "Bearer t" } },
      },
    })

    const ungranted = setup({
      mcpServers: SAMPLE_MCP_SERVERS,
      replies: { initialize: () => ({ schema: { version: 1 }, grantedCapabilities: [] }) },
    })
    await ungranted.session.prompt({ id: "p1", text: "hi", files: [] })
    expect(ungranted.server().find("session/start")?.params.config).toBeUndefined()
  })

  test("compaction handles accepted + item completion and noop", async () => {
    const ctx = setup()
    await ctx.session.compact("cmp-1")
    expect(ctx.server().find("session/compact")?.params).toMatchObject({ sessionId: "sess-1" })
    ctx.server().send("item/completed", {
      item: { itemId: "c1", kind: "compaction", revision: 1, status: "completed", outcome: "compacted", trigger: "manual", text: "Summarized" },
    })
    expect(ctx.events).toContainEqual({ type: "compaction", status: "started" })
    expect(ctx.events).toContainEqual({ type: "compaction", status: "completed", summary: "Summarized" })
    expect(ctx.events).toContainEqual({ type: "turn.completed", outcome: "succeeded" })

    const noopCtx = setup({
      replies: { "session/compact": () => ({ status: "noop", reason: "no_compactable_history" }) },
    })
    await noopCtx.session.compact("cmp-2")
    expect(noopCtx.events).toContainEqual({ type: "compaction", status: "completed", summary: "no_compactable_history" })
    expect(noopCtx.events).toContainEqual({ type: "turn.completed", outcome: "succeeded" })
  })

  test("subagent items emit lifecycle events and stopSubagent sends subagent/stop", async () => {
    const ctx = setup()
    await ctx.session.prompt({ id: "p1", text: "delegate", files: [] })
    ctx.server().send("item/started", {
      item: {
        itemId: "sub-item-1",
        kind: "subagent",
        revision: 1,
        status: "inProgress",
        subagentId: "sub-42",
        role: "Explorer",
        objective: "Find all tests",
      },
    })
    expect(ctx.events).toContainEqual({
      type: "subagent.started",
      id: "sub-42",
      title: "Explorer",
      agent: "Explorer",
      prompt: "Find all tests",
    })

    await ctx.session.stopSubagent?.("sub-42")
    expect(ctx.server().find("subagent/stop")?.params).toMatchObject({ sessionId: "sess-1", subagentId: "sub-42" })

    ctx.server().send("item/completed", {
      item: {
        itemId: "sub-item-1",
        kind: "subagent",
        revision: 2,
        status: "completed",
        subagentId: "sub-42",
        controlStatus: "resultReady",
        result: { summary: "Found 12 tests" },
      },
    })
    expect(ctx.events).toContainEqual({
      type: "subagent.done",
      id: "sub-42",
      outcome: "succeeded",
      summary: "Found 12 tests",
    })
  })

  test("resume, listNative, readNative, and fork use MSP endpoints accurately", async () => {
    const ctx = setup({
      resume: "old-sess",
      replies: {
        "session/list": () => ({
          sessions: [
            {
              sessionId: "s-root",
              kind: "root",
              title: "Fix login",
              workspaceRoot: "/repo",
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-02T00:00:00Z",
            },
            {
              sessionId: "s-child",
              kind: "subagent",
              title: "Child work",
              workspaceRoot: "/repo",
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-02T00:00:00Z",
            },
          ],
        }),
        "session/read": () => ({
          session: { sessionId: "s-root", modelId: "muse-1" },
          history: {
            items: [
              { itemId: "u1", kind: "userMessage", revision: 1, status: "completed", text: "Hello", recordedAt: "2026-01-01T00:00:01Z" },
              { itemId: "r1", kind: "reasoning", revision: 1, status: "completed", turnId: "t1", summary: ["Plan"], recordedAt: "2026-01-01T00:00:02Z" },
              {
                itemId: "tc1",
                kind: "toolCall",
                revision: 1,
                status: "completed",
                turnId: "t1",
                tool: "read_file",
                args: JSON.stringify({ file_path: "README.md" }),
                visibleOutput: "# Hi",
                recordedAt: "2026-01-01T00:00:03Z",
              },
              { itemId: "a1", kind: "agentMessage", revision: 1, status: "completed", turnId: "t1", text: "Done", recordedAt: "2026-01-01T00:00:04Z" },
            ],
          },
        }),
        "session/fork": () => ({ session: { sessionId: "s-forked" } }),
      },
    })

    // Resume enforces :ask-me + promptUnmatched
    await ctx.session.prompt({ id: "p1", text: "continue", files: [] })
    expect(ctx.server().find("session/resume")?.params).toMatchObject({
      sessionId: "old-sess",
      permissionProfile: ":ask-me",
      excludeItems: true,
    })
    expect(ctx.server().find("session/setApprovalMode")?.params).toMatchObject({
      sessionId: "old-sess",
      mode: "promptUnmatched",
    })

    // listNative skips subagent sessions
    const listed = await ctx.driver.listNative({ directory: "/repo", limit: 20 })
    expect(listed).toEqual([
      {
        id: "s-root",
        title: "Fix login",
        directory: "/repo",
        updated: Date.parse("2026-01-02T00:00:00Z"),
        created: Date.parse("2026-01-01T00:00:00Z"),
      },
    ])

    // readNative folds user & assistant messages with tools
    const messages = await ctx.driver.readNative({ directory: "/repo", id: "s-root" })
    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({ id: "u1", role: "user", text: "Hello" })
    expect(messages[1]).toMatchObject({
      id: "t1",
      role: "assistant",
      text: "Done",
      reasoning: "Plan",
      model: "muse-1",
      tools: [{ id: "tc1", name: "read", input: { path: "README.md" }, output: "# Hi" }],
    })

    // fork calls session/fork on a writable serve process with cutPoint
    const forkedId = await ctx.driver.fork({ directory: "/repo", id: "s-root", upTo: "t1" })
    expect(forkedId).toBe("s-forked")
    expect(ctx.server().options.command).toEqual(["/usr/local/bin/muse", "serve", "--trust-workspace"])
    expect(ctx.server().find("session/fork")?.params).toMatchObject({
      sessionId: "s-root",
      excludeItems: true,
      cutPoint: { lastTurnId: "t1" },
    })
    expect(ctx.driver.capabilities).toEqual({ rewind: false, forkAt: true })
  })
})
