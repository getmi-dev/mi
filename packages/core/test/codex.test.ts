// The Codex driver against a scripted app-server: a turn's items, approvals, steering (read, or too late), plans,
// interrupts, rewinding a resumed thread, and the server exiting mid-turn.
import { describe, expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"
import type { DriverEvent, DriverHost, PermissionAnswer, ToolCall } from "../src/driver"
import type { StartAgent } from "../src/agents"
import { CodexDriver } from "../src/drivers/codex"
import { CodexRpc } from "../src/drivers/codex-rpc"
import type { McpServer } from "../src/mcp"
import { codexToolResult, unwrapCommand } from "../src/drivers/codex-tools"
import { judge, policyFor } from "../src/permissions"
import { subjectFor } from "../src/subject"
import {
  createTestHost,
  SAMPLE_MCP_SERVERS,
  SAMPLE_USER_AGENT,
  ScriptedRpcServer,
  settle,
  testNotInstalledContract,
} from "./driver-testkit"

type RpcHooks = ConstructorParameters<typeof ScriptedRpcServer>[0]

/** ScriptedRpcServer with Codex's default root threadId and request-only log. */
class CodexServer extends ScriptedRpcServer {
  readonly requests: Array<{ method: string; params: any }> = []
  constructor(
    hooks: RpcHooks,
    replies: Record<string, (params: any) => unknown>,
  ) {
    super(hooks, (method, params) => {
      this.requests.push({ method, params })
      return replies[method]?.(params) ?? {}
    })
  }
  send(method: string, params: Record<string, unknown>) {
    this.emit(method, { threadId: "th1", ...params })
  }
  override ask(method: string, params: Record<string, unknown>) {
    return super.ask(method, { threadId: "th1", ...params })
  }
  methods() {
    return this.requests.map((request) => request.method)
  }
}

function start(options: {
  question?: DriverHost["question"]
  onPermission?: (call: ToolCall, signal: AbortSignal) => Promise<PermissionAnswer>
  model?: string
  agent?: "build" | "plan"
  access?: "full" | "project"
  baseEnv?: Readonly<Record<string, string>>
  env?: Readonly<Record<string, string>>
  resume?: string
  resumeAt?: string
  replies?: Record<string, (params: any) => unknown>
  answer?: PermissionAnswer
  mcpServers?: McpServer[]
  interruptSettleMs?: number
  customAgent?: StartAgent
  sandbox?: { readonly mode: "workspace-write" | "read-only" | "off"; readonly network: boolean; readonly writable: ReadonlyArray<string> }
  webSearchDenied?: boolean
} = {}) {
  const servers: CodexServer[] = []
  let turn = 0
  const replies = {
    "thread/start": () => ({ thread: { id: "th1" } }),
    "thread/resume": () => ({ thread: { id: "th1" } }),
    "turn/start": () => ({ turn: { id: `turn${++turn}` } }),
    "skills/list": () => ({ data: [{ cwd: "/p", skills: [{ name: "review", description: "Review", path: "/s/review", enabled: true }], errors: [] }] }),
    ...options.replies,
  }
  const connectOptions: Array<{ cwd: string; env?: Record<string, string> }> = []
  const driver = new CodexDriver({
    executable: () => "/bin/codex",
    ...(options.interruptSettleMs !== undefined ? { interruptSettleMs: options.interruptSettleMs } : {}),
    connect: (handlers) => {
      connectOptions.push({ cwd: handlers.cwd, ...(handlers.env ? { env: handlers.env } : {}) })
      const server = new CodexServer(handlers as RpcHooks, replies)
      servers.push(server)
      return server
    },
  })
  const { host, events, permissions, permissionCalls, logs } = createTestHost({
    answer: options.answer,
    onPermission: options.onPermission,
    onQuestion: options.question ? (form, signal) => options.question!(form as never, signal) : async () => ({ q1: "blue" }),
    formatPermission: (call) => `${call.name}:${JSON.stringify(call.native.input)}`,
  })
  const session = driver.start(
    {
      directory: "/p",
      model: options.model ?? "gpt-x",
      agent: options.agent ?? "build",
      access: options.access ?? "project",
      ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.resumeAt ? { resumeAt: options.resumeAt } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
      ...(options.customAgent ? { customAgent: options.customAgent } : {}),
      ...(options.sandbox ? { sandbox: options.sandbox } : {}),
      ...(options.webSearchDenied ? { webSearchDenied: options.webSearchDenied } : {}),
    },
    host,
  )
  const kinds = () => events.map((event) => event.type).filter((type) => type !== "commands")
  return { driver, session, events, kinds, permissions, permissionCalls, logs, server: () => servers.at(-1)!, servers, connectOptions }
}

const commandItem = (status: string, extra: Record<string, unknown> = {}) => ({
  type: "commandExecution",
  id: "c1",
  command: "/bin/bash -lc 'ls -la'",
  cwd: "/p",
  status,
  aggregatedOutput: null,
  exitCode: null,
  commandActions: [],
  ...extra,
})

describe("Codex driver", () => {
  testNotInstalledContract("Codex", () => new CodexDriver({ executable: () => undefined }), "codex")

  test("Mi's MCP servers are thread config overrides, one key each, on a new and a resumed thread", async () => {
    const config = {
      "features.default_mode_request_user_input": true,
      "mcp_servers.fs": { command: "npx", args: ["-y", "fs-server"], env: { ROOT: "/p" } },
      "mcp_servers.api": { url: "https://example.com/mcp", http_headers: { Authorization: "Bearer t" } },
    }
    const fresh = start({ mcpServers: SAMPLE_MCP_SERVERS })
    await fresh.session.prompt({ id: "msg_1", text: "hi", files: [] })
    expect(fresh.server().requests.find((request) => request.method === "thread/start")!.params.config).toEqual(config)
    const resumed = start({ resume: "th1", mcpServers: SAMPLE_MCP_SERVERS })
    await resumed.session.prompt({ id: "msg_1", text: "hi", files: [] })
    expect(resumed.server().requests.find((request) => request.method === "thread/resume")!.params.config).toEqual(config)
    const plain = start()
    await plain.session.prompt({ id: "msg_1", text: "hi", files: [] })
    expect(plain.server().requests.find((request) => request.method === "thread/start")!.params.config).toEqual({ "features.default_mode_request_user_input": true })
  })

  test("only the built-in server gets the read-only transcript policy", async () => {
    for (const builtInMi of [true, undefined] as const) {
      const { session, server } = start({ mcpServers: [{ type: "remote", name: "mi", url: "http://localhost/mcp", headers: {}, ...(builtInMi ? { builtInMi } : {}) }] })
      await session.prompt({ id: "msg_1", text: "go", files: [] })
      const config = server().requests.find((request) => request.method === "thread/start")!.params.config["mcp_servers.mi"]
      expect(config.tools).toEqual(builtInMi ? { session_read: { approval_mode: "writes" } } : undefined)
    }
  })

  test("local MCP cwd (tilde and relative) and local/remote MCP timeout are forwarded as cwd and tool_timeout_sec", async () => {
    const mcpServers: McpServer[] = [
      { type: "local", name: "fs", command: "npx", args: ["-y", "fs-server"], env: {}, cwd: "~/mcp-dir", timeout: 1500 },
      { type: "local", name: "rel", command: "node", args: ["srv.js"], env: {}, cwd: "tools/mcp" },
      { type: "remote", name: "api", url: "https://example.com/mcp", headers: {}, timeout: 90_001 },
      { type: "remote", name: "mi", url: "http://localhost/mcp", headers: {}, timeout: 5_000, toolTimeout: 300 },
      { type: "remote", name: "mi_default", url: "http://localhost/mcp2", headers: {}, toolTimeout: 300 },
    ]
    const { session, server } = start({ mcpServers, baseEnv: { HOME: "/custom-home" } })
    await session.prompt({ id: "msg_1", text: "hi", files: [] })
    const config = server().requests.find((request) => request.method === "thread/start")!.params.config
    expect(config["mcp_servers.fs"]).toEqual({
      command: "npx",
      args: ["-y", "fs-server"],
      env: {},
      cwd: path.resolve("/custom-home", "mcp-dir"),
      tool_timeout_sec: 2,
    })
    expect(config["mcp_servers.rel"]).toEqual({
      command: "node",
      args: ["srv.js"],
      env: {},
      cwd: path.resolve("/p", "tools/mcp"),
    })
    expect(config["mcp_servers.api"]).toEqual({
      url: "https://example.com/mcp",
      http_headers: {},
      tool_timeout_sec: 91,
    })
    expect(config["mcp_servers.mi"]).toEqual({
      url: "http://localhost/mcp",
      http_headers: {},
      tool_timeout_sec: 5,
    })
    expect(config["mcp_servers.mi_default"]).toEqual({
      url: "http://localhost/mcp2",
      http_headers: {},
      tool_timeout_sec: 300,
    })
  })

  test("a custom agent's instructions are the thread's developer instructions, new or resumed; the turn's mode keeps its own", async () => {
    const customAgent: StartAgent = { ...SAMPLE_USER_AGENT, prompt: "Review carefully.", scope: "project" }
    const fresh = start({ customAgent })
    await fresh.session.prompt({ id: "msg_1", text: "hi", files: [] })
    expect(fresh.server().requests.find((request) => request.method === "thread/start")!.params.developerInstructions).toBe("Review carefully.")
    const resumed = start({ resume: "th1", customAgent })
    await resumed.session.prompt({ id: "msg_1", text: "hi", files: [] })
    expect(resumed.server().requests.find((request) => request.method === "thread/resume")!.params.developerInstructions).toBe("Review carefully.")
    const plain = start()
    await plain.session.prompt({ id: "msg_1", text: "hi", files: [] })
    expect(plain.server().requests.find((request) => request.method === "thread/start")!.params).not.toHaveProperty("developerInstructions")
  })

  test("explicit sandbox policy, /tmp exclusion, ~ expansion, and webSearchDenied flow to thread/start and turn/start", async () => {
    const { session, server } = start({
      sandbox: { mode: "workspace-write", network: false, writable: ["/cache", "~/.cache"] },
      webSearchDenied: true,
    })
    await session.prompt({ id: "msg_1", text: "hi", files: [] })
    const startReq = server().requests.find((r) => r.method === "thread/start")!
    expect(startReq.params.sandbox).toBe("workspace-write")
    expect(startReq.params.config.web_search).toBe("disabled")
    const turnReq = server().requests.find((r) => r.method === "turn/start")!
    expect(turnReq.params.sandboxPolicy).toEqual({
      type: "workspaceWrite",
      writableRoots: ["/cache", path.join(os.homedir(), ".cache")],
      networkAccess: false,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: true,
    })
    await session.close()

    // Explicit /tmp and $TMPDIR in sandbox.writable lift the corresponding exclusions.
    const withTmp = start({
      sandbox: { mode: "workspace-write", network: false, writable: ["/tmp", "/custom-tmp"] },
      env: { TMPDIR: "/custom-tmp" },
    })
    await withTmp.session.prompt({ id: "msg_1", text: "hi", files: [] })
    const tmpTurn = withTmp.server().requests.find((r) => r.method === "turn/start")!
    expect(tmpTurn.params.sandboxPolicy).toEqual({
      type: "workspaceWrite",
      writableRoots: ["/tmp", "/custom-tmp"],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    })
    await withTmp.session.close()
  })

  test("uses window baseEnv with PWD aligned to session directory instead of host process.env", async () => {
    const prevHostOnly = process.env.MI_TEST_HOST_ONLY
    const prevHostTmpdir = process.env.TMPDIR
    process.env.MI_TEST_HOST_ONLY = "from-window-1"
    process.env.TMPDIR = "/host-window1-tmp"
    try {
      const started = start({
        sandbox: { mode: "workspace-write", network: false, writable: ["/window-tmp"] },
        baseEnv: { PATH: "/repo/bin", PWD: "/home/user", OLDPWD: "/tmp", TMPDIR: "/window-tmp", REPO_KEY: "xyz" },
        env: { MI_MCP_URL: "http://127.0.0.1:2/mcp/s2" },
      })
      await started.session.prompt({ id: "msg_1", text: "hi", files: [] })
      const env = started.connectOptions[0]?.env ?? {}
      const turnReq = started.server().requests.find((r) => r.method === "turn/start")!
      expect({
        PWD: env.PWD,
        OLDPWD: env.OLDPWD,
        REPO_KEY: env.REPO_KEY,
        MI_TEST_HOST_ONLY: env.MI_TEST_HOST_ONLY,
        MI_MCP_URL: env.MI_MCP_URL,
        excludeTmpdirEnvVar: (turnReq.params.sandboxPolicy as { excludeTmpdirEnvVar?: boolean }).excludeTmpdirEnvVar,
      }).toEqual({
        PWD: "/p",
        OLDPWD: undefined,
        REPO_KEY: "xyz",
        MI_TEST_HOST_ONLY: undefined,
        MI_MCP_URL: "http://127.0.0.1:2/mcp/s2",
        excludeTmpdirEnvVar: false,
      })
      await started.session.close()

      // When window baseEnv omits TMPDIR, host process.env.TMPDIR must not leak into sandbox policy.
      const noTmpdir = start({
        sandbox: { mode: "workspace-write", network: false, writable: ["/host-window1-tmp"] },
        baseEnv: { PATH: "/repo/bin" },
      })
      await noTmpdir.session.prompt({ id: "msg_2", text: "hi", files: [] })
      const noTmpTurn = noTmpdir.server().requests.find((r) => r.method === "turn/start")!
      expect((noTmpTurn.params.sandboxPolicy as { excludeTmpdirEnvVar?: boolean }).excludeTmpdirEnvVar).toBe(true)
      await noTmpdir.session.close()
    } finally {
      if (prevHostOnly === undefined) delete process.env.MI_TEST_HOST_ONLY
      else process.env.MI_TEST_HOST_ONLY = prevHostOnly
      if (prevHostTmpdir === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = prevHostTmpdir
    }
  })

  test("unsandboxed escalation retries are denied and logged in full-access mode when OS sandbox is active", async () => {
    for (const mode of ["workspace-write", "read-only"] as const) {
      const { session, permissionCalls, logs, server } = start({
        access: "full",
        sandbox: { mode, network: false, writable: [] },
      })
      await session.prompt({ id: "msg_1", text: "work", files: [] })
      const rpc = server()

      // 1. Initial sandboxed command approval succeeds normally.
      expect(await rpc.ask("item/commandExecution/requestApproval", { itemId: "c1", command: "touch /outside" })).toEqual({ decision: "accept" })
      expect(permissionCalls).toHaveLength(1)

      // 2. Repeated itemId (unsandboxed retry after sandbox failure) is declined directly and logged.
      expect(
        await rpc.ask("item/commandExecution/requestApproval", {
          itemId: "c1",
          approvalId: "retry-1",
          reason: "Command failed in sandbox; retry without sandbox",
          command: "touch /outside",
        }),
      ).toEqual({ decision: "decline" })
      expect(permissionCalls).toHaveLength(1)
      expect(logs.at(-1)).toMatchObject({
        message: "permission",
        extra: { action: "shell", effect: "deny", rule: `sandbox "${mode}"` },
      })

      // 3. First-time approval carrying escalation signals (networkApprovalContext / additionalPermissions / approvalId / reason) is also declined.
      expect(
        await rpc.ask("item/commandExecution/requestApproval", {
          itemId: "c2",
          command: "curl https://example.com",
          networkApprovalContext: { host: "example.com", protocol: "https" },
        }),
      ).toEqual({ decision: "decline" })
      expect(
        await rpc.ask("item/commandExecution/requestApproval", {
          itemId: "c3",
          command: "cat /etc/shadow",
          additionalPermissions: { fileSystem: { read: ["/etc"] } },
        }),
      ).toEqual({ decision: "decline" })

      // 4. Legacy execCommandApproval escalation retry is also declined and logged.
      expect(await rpc.ask("execCommandApproval", { callId: "e1", command: ["touch", "/outside"] })).toEqual({ decision: "approved" })
      const legacyRetry = await rpc.ask("execCommandApproval", {
        callId: "e1",
        approvalId: "retry-legacy",
        reason: "Retry outside sandbox",
        command: ["touch", "/outside"],
      })
      expect(legacyRetry).toEqual({
        decision: { denied: { rejection: `Blocked unsandboxed escalation outside Codex ${mode} sandbox` } },
      })
      expect(permissionCalls).toHaveLength(2)
      await session.close()
    }

    // With sandbox off, escalation fields do not block commands.
    const unsandboxed = start({ access: "full", sandbox: { mode: "off", network: true, writable: [] } })
    await unsandboxed.session.prompt({ id: "msg_1", text: "work", files: [] })
    expect(
      await unsandboxed.server().ask("item/commandExecution/requestApproval", {
        itemId: "c1",
        approvalId: "cb-1",
        reason: "Needs network",
        command: "curl https://example.com",
      }),
    ).toEqual({ decision: "accept" })
    expect(unsandboxed.permissionCalls).toHaveLength(1)
    expect(unsandboxed.permissionCalls[0]!.native.input.unsandboxed).toBeUndefined()
    await unsandboxed.session.close()
  })

  test("unsandboxed escalation retries in ask/accept-edits mode prompt explicitly and never auto-allow", async () => {
    const { session, permissionCalls, server } = start({
      access: "project",
      sandbox: { mode: "workspace-write", network: false, writable: [] },
      onPermission: async (call) => {
        const subject = subjectFor(call.native.name, call.native.input, "/p")
        // Even with an explicit allow rule and session approval, unsandboxed escalation must ask (never auto-allow).
        const permissivePolicy = policyFor({
          mode: "accept-edits",
          user: [{ action: "shell", resource: "curl *", effect: "allow" }, { action: "shell", resource: "rm *", effect: "deny" }],
          approved: [{ action: "shell", resource: "curl *", effect: "allow" }],
        })
        const result = judge(permissivePolicy, subject)
        return result.effect === "allow" ? { allow: true } : { allow: false, message: result.reason ?? "denied" }
      },
    })
    await session.prompt({ id: "msg_1", text: "fetch", files: [] })
    const rpc = server()

    // Initial sandboxed curl matches allow rule.
    expect(await rpc.ask("item/commandExecution/requestApproval", { itemId: "c1", command: "curl https://example.com" })).toEqual({ decision: "accept" })

    // Escalation retry carries unsandboxed warning, clears save patterns, and forces ask instead of allow.
    expect(
      await rpc.ask("item/commandExecution/requestApproval", {
        itemId: "c1",
        approvalId: "retry-1",
        reason: "Network blocked by sandbox",
        command: "curl https://example.com",
      }),
    ).toEqual({ decision: "decline" })
    const retrySubject = subjectFor(permissionCalls[1]!.native.name, permissionCalls[1]!.native.input, "/p")
    expect(retrySubject.askReason).toContain("Unsandboxed escalation outside Codex workspace-write sandbox")
    expect(retrySubject.askReason).toContain("Network blocked by sandbox")
    expect(retrySubject.save).toEqual([])
    const decision = judge(
      policyFor({ mode: "accept-edits", user: [{ action: "shell", resource: "curl *", effect: "allow" }] }),
      retrySubject,
    )
    expect(decision).toMatchObject({ effect: "ask", reason: expect.stringContaining("Unsandboxed escalation") })

    // Deny rules still deny immediately even on escalation retries.
    await rpc.ask("item/commandExecution/requestApproval", {
      itemId: "c2",
      reason: "Retry outside sandbox",
      command: "rm /outside",
    })
    const denySubject = subjectFor(permissionCalls[2]!.native.name, permissionCalls[2]!.native.input, "/p")
    expect(
      judge(policyFor({ mode: "ask", user: [{ action: "shell", resource: "rm *", effect: "deny" }] }), denySubject).effect,
    ).toBe("deny")
    await session.close()
  })

  test("a turn: a new thread, text, a command that asks first, usage, the end with its checkpoint", async () => {
    const { session, events, kinds, permissions, server } = start()
    await session.prompt({ id: "msg_1", text: "hi", files: [] })
    const rpc = server()
    expect(rpc.methods()).toEqual(["initialize", "thread/start", "skills/list", "turn/start"])
    expect(rpc.requests[3]!.params).toMatchObject({ threadId: "th1", clientUserMessageId: "msg_1", approvalPolicy: "untrusted", model: "gpt-x", summary: "auto" })
    rpc.send("turn/started", { turn: { id: "turn1" } })
    rpc.send("item/agentMessage/delta", { itemId: "m1", delta: "Lo" })
    rpc.send("item/completed", { item: { type: "agentMessage", id: "m1", text: "Looking" } })
    rpc.send("item/started", { item: commandItem("inProgress") })
    expect(await rpc.ask("item/commandExecution/requestApproval", { itemId: "c1", command: "/bin/bash -lc 'ls -la'" })).toEqual({ decision: "accept" })
    rpc.send("item/commandExecution/outputDelta", { itemId: "c1", delta: "a.txt\n" })
    rpc.send("item/completed", { item: commandItem("completed", { aggregatedOutput: "a.txt\n", exitCode: 0 }) })
    rpc.send("thread/tokenUsage/updated", {
      tokenUsage: { last: { totalTokens: 10, inputTokens: 8, cachedInputTokens: 3, cacheWriteInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 1 }, modelContextWindow: 1000 },
    })
    rpc.send("turn/completed", { turn: { id: "turn1", status: "completed", error: null } })
    await settle()
    expect(kinds()).toEqual(["native", "turn.started", "text.delta", "text.done", "tool.started", "tool.updated", "tool.done", "usage", "turn.completed"])
    expect(permissions).toEqual(['bash:{"command":"/bin/bash -lc \'ls -la\'"}'])
    expect(events.find((event) => event.type === "tool.started")).toMatchObject({ call: { name: "bash", input: { command: "ls -la" } } })
    expect(events.find((event) => event.type === "usage")).toMatchObject({ context: { input: 5, output: 2, reasoning: 1, cache: { read: 3 } }, contextWindow: 1000 })
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded", checkpoint: "turn1" })
  })

  test("the name Codex gives the thread is passed on as its title", async () => {
    const { session, events, server } = start()
    await session.prompt({ id: "msg_1", text: "the login is broken", files: [] })
    server().send("thread/name/updated", { threadName: "Fix the login bug" })
    await settle()
    expect(events.at(-1)).toEqual({ type: "title", title: "Fix the login bug" })
  })

  test("a declined patch is declined to Codex and shows as failed", async () => {
    const { session, events, server } = start({ answer: { allow: false, message: "no" } })
    await session.prompt({ id: "msg_1", text: "edit", files: [] })
    const rpc = server()
    const change = { path: "/p/a.txt", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" }
    rpc.send("item/started", { item: { type: "fileChange", id: "f1", changes: [change], status: "inProgress" } })
    expect(await rpc.ask("item/fileChange/requestApproval", { itemId: "f1" })).toEqual({ decision: "decline" })
    rpc.send("item/completed", { item: { type: "fileChange", id: "f1", changes: [change], status: "declined" } })
    await settle()
    expect(events.find((event) => event.type === "tool.done")).toMatchObject({ error: "Declined", metadata: { files: [{ file: "/p/a.txt", patch: expect.stringContaining("+b") }] } })
  })

  test("a patch of several files shows as a patch listing each diff, before it is approved", async () => {
    const { session, events, server } = start()
    await session.prompt({ id: "msg_1", text: "edit", files: [] })
    const changes = [
      { path: "/p/a.txt", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
      { path: "/p/new.txt", kind: { type: "add" }, diff: "hello\n" },
    ]
    server().send("item/started", { item: { type: "fileChange", id: "f1", changes, status: "inProgress" } })
    await settle()
    expect(events.find((event) => event.type === "tool.started")).toMatchObject({ call: { name: "apply_patch" } })
    expect(events.find((event) => event.type === "tool.updated")).toMatchObject({
      metadata: { files: [{ file: "/p/a.txt", type: "update" }, { file: "/p/new.txt", type: "add", patch: "--- /dev/null\n+++ b/p/new.txt\n@@ -0,0 +1,1 @@\n+hello", additions: 1 }] },
    })
  })

  test("async Codex choices and free text use a form and deliver a single reply", async () => {
    const { session, server, events } = start({ question: async (form) => {
      expect(form.fields).toMatchObject([
        { key: "q1", description: "Which colour?", custom: true, options: [{ label: "blue (Recommended)", value: "blue" }, { label: "red" }] },
        { key: "q2", description: "Why?", custom: true },
      ])
      return { q1: "green", q2: "Better contrast" }
    } })
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    server().send("item/completed", { item: { type: "agentMessage", id: "a1", delivery: "async", text: "", questions: [
      { title: "Which colour?", options: ["blue", "red"] }, { title: "Why?", options: null },
    ] } })
    await settle()
    expect(events.filter((event) => event.type === "question.answered")).toEqual([
      { type: "question.answered", text: "Which colour?\ngreen\n\nWhy?\nBetter contrast" },
    ])
  })

  test("an explicit recommendation stays on its original option", async () => {
    const { session, server, events } = start({ question: async (form) => {
      expect(form.fields[0]).toMatchObject({ options: [{ label: "Wait" }, { label: "Go (Recommended)" }] })
      return { q1: "Wait" }
    } })
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    server().send("item/completed", { item: { type: "agentMessage", id: "a1", questions: [
      { title: "Continue?", options: ["Wait", "Go (Recommended)"] },
    ] } })
    await settle()
    expect(events).toContainEqual({ type: "question.answered", text: "Continue?\nWait" })
  })

  test("dismissing an async form sends nothing, blocking questions still answer the RPC", async () => {
    const { session, server, events } = start({ question: async () => undefined })
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    server().send("item/completed", { item: { type: "agentMessage", id: "a1", questions: [{ title: "Continue?" }] } })
    const response = await server().ask("item/tool/requestUserInput", { questions: [{ id: "q1", header: "Go", question: "Continue?" }] })
    expect(response).toEqual({ answers: { q1: { answers: [] } } })
    expect(events.some((event) => event.type === "question.answered")).toBe(false)
  })

  test("an empty MCP confirmation requires an explicit yes", async () => {
    for (const allow of [true, false, undefined]) {
      const { session, server } = start({ question: async () => allow === undefined ? undefined : { allow } })
      await session.prompt({ id: "msg_1", text: "go", files: [] })
      const response = await server().ask("mcpServer/elicitation/request", {
        serverName: "mi", mode: "form", message: "Allow session_read?", requestedSchema: { type: "object", properties: {} },
      })
      expect(response).toMatchObject({ action: allow ? "accept" : "decline" })
    }
  })

  test("an MCP server's question is asked as a form and answered as the server's schema says", async () => {
    const { session, server } = start()
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    const reply = await server().ask("mcpServer/elicitation/request", {
      serverName: "colors",
      mode: "form",
      message: "Pick one",
      requestedSchema: { type: "object", properties: { q1: { type: "string", enum: ["red", "blue"] } } },
    })
    expect(reply).toEqual({ action: "accept", content: { q1: "blue" }, _meta: null })
  })

  test("Codex MCP tool-call approval elicitations go through Mi permissions instead of prompting as a form", async () => {
    let questioned = false
    const { session, server, permissionCalls: calls } = start({
      question: async () => {
        questioned = true
        return { allow: false }
      },
      onPermission: async (call) => {
        const subject = subjectFor(call.native.name, call.native.input, "/p")
        const fullAccess = policyFor({ mode: "full-access", user: [{ action: "browse_tabs", resource: "*", effect: "deny" }] })
        const decision = judge(fullAccess, subject)
        return decision.effect === "allow" ? { allow: true } : { allow: false, message: "denied" }
      },
    })
    await session.prompt({ id: "msg_1", text: "browse", files: [] })
    const rpc = server()
    rpc.send("item/started", {
      item: { type: "mcpToolCall", id: "mcp-1", server: "browse", tool: "execute", arguments: { tab: 7, code: "return 1" }, status: "inProgress", result: null, error: null },
    })
    const allowed = await rpc.ask("mcpServer/elicitation/request", {
      serverName: "browse",
      mode: "form",
      message: 'Allow the browse MCP server to run tool "execute"?',
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "execute", tool_params: { tab: 7, code: "return 1" }, persist: ["session", "always"] },
    })
    expect(allowed).toEqual({ action: "accept", content: {}, _meta: null })
    expect(calls[0]).toEqual({
      id: "mcp-1",
      name: "browse_execute",
      input: { tab: 7, code: "return 1" },
      native: { name: "mcp__browse__execute", input: { tab: 7, code: "return 1" } },
    })

    const denied = await rpc.ask("mcpServer/elicitation/request", {
      serverName: "browse",
      mode: "form",
      message: 'Allow the browse MCP server to run tool "tabs"?',
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "tabs", tool_params: { action: "list" } },
    })
    expect(denied).toEqual({ action: "decline", content: null, _meta: null })
    expect(calls[1]).toMatchObject({
      name: "browse_tabs",
      input: { action: "list" },
      native: { name: "mcp__browse__tabs", input: { action: "list" } },
    })
    expect(questioned).toBe(false)
  })

  test("sensitive, interactive, non-empty, or URL MCP elicitations still prompt the user directly", async () => {
    const asked: string[] = []
    const { session, permissions, server } = start({
      question: async (form) => {
        asked.push(form.fields[0]?.description ?? "")
        return { allow: false, confirmed: false, note: "hi" }
      },
    })
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    const rpc = server()

    // Sensitive action flagged by Codex must not be auto-approved through permission rules.
    expect(await rpc.ask("mcpServer/elicitation/request", {
      serverName: "browse",
      mode: "form",
      message: "Confirm sensitive action",
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "execute", codex_sensitive_action: true },
    })).toEqual({ action: "decline", content: null, _meta: null })

    // Explicit interactive user-input flag must still prompt.
    expect(await rpc.ask("mcpServer/elicitation/request", {
      serverName: "browse",
      mode: "form",
      message: "Confirm user input",
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "execute", codex_requires_user_input: true },
    })).toEqual({ action: "decline", content: null, _meta: null })

    // Non-empty form schema is a real server elicitation, even if _meta carries codex_approval_kind.
    expect(await rpc.ask("mcpServer/elicitation/request", {
      serverName: "browse",
      mode: "form",
      message: "Enter note",
      requestedSchema: { type: "object", properties: { note: { type: "string" } } },
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "execute" },
    })).toEqual({ action: "accept", content: { note: "hi" }, _meta: null })

    // URL handoff elicitation (e.g. OAuth/login) must always go through the user form.
    expect(await rpc.ask("mcpServer/elicitation/request", {
      serverName: "browse",
      mode: "url",
      message: "Sign in to continue",
      url: "https://example.com/login",
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "execute" },
    })).toEqual({ action: "decline", content: null, _meta: null })

    expect(permissions).toEqual([])
    expect(asked).toHaveLength(4)
  })

  test("a steer Codex reads is delivered where its user message starts", async () => {
    const { session, kinds, server } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    const rpc = server()
    rpc.send("turn/started", { turn: { id: "turn1" } })
    await session.prompt({ id: "msg_2", text: "also", files: [] })
    expect(rpc.requests.at(-1)).toMatchObject({ method: "turn/steer", params: { expectedTurnId: "turn1", clientUserMessageId: "msg_2" } })
    rpc.send("item/started", { item: { type: "userMessage", id: "u2", clientId: "msg_2", content: [] } })
    rpc.send("turn/completed", { turn: { id: "turn1", status: "completed", error: null } })
    await settle()
    expect(kinds()).toEqual(["native", "turn.started", "prompt.delivered", "turn.completed"])
  })

  test("a steer the turn ended before reading goes back to Mi; one the server refused starts the next turn", async () => {
    const refused = start({ replies: { "turn/steer": () => Promise.reject(new Error("no active turn")) } })
    await refused.session.prompt({ id: "msg_1", text: "work", files: [] })
    refused.server().send("turn/started", { turn: { id: "turn1" } })
    refused.server().send("turn/completed", { turn: { id: "turn1", status: "completed", error: null } })
    await refused.session.prompt({ id: "msg_2", text: "late", files: [] })
    expect(refused.server().methods().filter((method) => method.startsWith("turn/"))).toEqual(["turn/start", "turn/start"])

    const unread = start()
    await unread.session.prompt({ id: "msg_1", text: "work", files: [] })
    unread.server().send("turn/started", { turn: { id: "turn1" } })
    await unread.session.prompt({ id: "msg_2", text: "also", files: [] })
    unread.server().send("turn/completed", { turn: { id: "turn1", status: "completed", error: null } })
    await settle()
    expect(unread.kinds()).toEqual(["native", "turn.started", "prompt.dropped", "turn.completed"])
  })

  test("Codex's plan is the todo list, finished with the turn", async () => {
    const { session, events, server } = start()
    await session.prompt({ id: "msg_1", text: "plan", files: [] })
    const rpc = server()
    rpc.send("turn/plan/updated", { turnId: "turn1", plan: [{ step: "Read", status: "inProgress" }] })
    rpc.send("turn/plan/updated", { turnId: "turn1", plan: [{ step: "Read", status: "completed" }] })
    rpc.send("turn/completed", { turn: { id: "turn1", status: "completed", error: null } })
    await settle()
    expect(events.filter((event) => event.type.startsWith("tool")).map((event) => event.type)).toEqual(["tool.started", "tool.updated", "tool.done"])
    expect(events.find((event) => event.type === "tool.done")).toMatchObject({ input: { todos: [{ content: "Read", status: "completed" }] } })
  })

  test("interrupting asks Codex to stop the turn and withdraws its open approval", async () => {
    // The permission waits until the interrupt aborts it.
    const { session, events, server } = start({
      onPermission: (_call, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ allow: false, message: "stop" }))),
    })
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    const rpc = server()
    rpc.send("turn/started", { turn: { id: "turn1" } })
    rpc.send("item/started", { item: commandItem("inProgress") })
    const approval = rpc.ask("item/commandExecution/requestApproval", { itemId: "c1" })
    await settle(10)
    await session.interrupt()
    expect(await approval).toEqual({ decision: "decline" })
    // Then the commands Codex left running are stopped.
    expect(rpc.requests.slice(-2)).toMatchObject([
      { method: "turn/interrupt", params: { threadId: "th1", turnId: "turn1" } },
      { method: "thread/backgroundTerminals/clean", params: { threadId: "th1" } },
    ])
    rpc.send("turn/completed", { turn: { id: "turn1", status: "interrupted", error: null } })
    await settle()
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", outcome: "interrupted" })
  })

  for (const result of ["success", "failure"]) {
    test(`a late interrupt ${result} leaves the next Codex turn running`, async () => {
      const interrupt = Promise.withResolvers<void>()
      const { session, events, server } = start({
        interruptSettleMs: 10,
        replies: { "turn/interrupt": () => interrupt.promise },
      })
      await session.prompt({ id: "msg_1", text: "first", files: [] })
      const rpc = server()
      const stopping = session.interrupt()
      rpc.send("turn/completed", { turn: { id: "turn1", status: "interrupted" } })
      await session.prompt({ id: "msg_2", text: "second", files: [] })
      if (result === "success") interrupt.resolve()
      else interrupt.reject(new Error("turn already finished"))
      await stopping
      await settle(30)
      expect(rpc.running).toBe(true)
      expect(rpc.methods()).not.toContain("thread/backgroundTerminals/clean")
      rpc.send("turn/completed", { turn: { id: "turn2", status: "completed" } })
      expect(events.at(-1)).toMatchObject({ type: "turn.completed", outcome: "succeeded", checkpoint: "turn2" })
    })
  }

  test("a missing undo checkpoint blocks the prompt and can be retried", async () => {
    const data = [{ id: "turn1" }]
    const { session, server } = start({
      resume: "th1",
      resumeAt: "turn2",
      replies: { "thread/turns/list": () => ({ data }) },
    })
    const prompt = { id: "msg_1", text: "again", files: [] }
    await expect(session.prompt(prompt)).rejects.toThrow("turn2")
    expect(server().methods()).not.toContain("turn/start")
    data.push({ id: "turn2" })
    await session.prompt(prompt)
    expect(server().methods()).toContain("thread/turns/list")
    expect(server().methods()).not.toContain("thread/revert")
    expect(server().methods()).toContain("turn/start")
  })

  test("a repeated cursor cannot masquerade as the end of a rewound thread", async () => {
    const { session, server } = start({
      resume: "th1",
      resumeAt: "turn1",
      replies: { "thread/turns/list": ({ cursor }) => ({ data: cursor ? [] : [{ id: "turn1" }], nextCursor: "p2" }) },
    })
    await expect(session.prompt({ id: "msg_1", text: "again", files: [] })).rejects.toThrow("repeated turns cursor")
    expect(server().methods()).not.toContain("turn/start")
  })

  test("a resumed thread is rewound to the turn an undo left it at", async () => {
    const { session, server } = start({
      resume: "th1",
      resumeAt: "turn1",
      replies: { "thread/turns/list": () => ({ data: [{ id: "turn1" }, { id: "turn2" }, { id: "turn3" }] }) },
    })
    await session.prompt({ id: "msg_1", text: "again", files: [] })
    const rpc = server()
    expect(rpc.methods().slice(0, 4)).toEqual(["initialize", "thread/resume", "thread/turns/list", "thread/revert"])
    expect(rpc.requests[3]!.params).toEqual({ threadId: "th1", beforeTurnId: "turn2" })
  })

  test("a skill named at the start of a prompt is sent as Codex's skill input", async () => {
    const { session, server } = start()
    await session.prompt({ id: "msg_1", text: "/review the diff", files: [] })
    expect(server().requests.at(-1)!.params.input).toEqual([
      { type: "skill", name: "review", path: "/s/review" },
      { type: "text", text: "the diff", text_elements: [] },
    ])
  })

  test("the server exiting mid-turn ends the turn as failed", async () => {
    const { session, events, server } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    server().send("item/started", { item: commandItem("inProgress") })
    server().exit(1, "boom")
    await settle()
    expect(events.at(-2)).toMatchObject({ type: "tool.done", id: "c1", error: "Interrupted" })
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", outcome: "failed" })
  })

  test("commands are shown without Codex's login-shell wrapper", () => {
    expect(unwrapCommand("/bin/bash -lc 'ls -la'")).toBe("ls -la")
    expect(unwrapCommand(`/bin/bash -lc "printf 'hi' > made.txt"`)).toBe("printf 'hi' > made.txt")
    expect(unwrapCommand("/bin/bash -lc 'echo '\\''x'\\'''")).toBe("echo 'x'")
    expect(unwrapCommand("make test")).toBe("make test")
  })

  test("native collabAgentToolCall and child thread notifications surface as subagent events", async () => {
    const { session, events, server } = start()
    await session.prompt({ id: "msg_1", text: "delegate", files: [] })
    const rpc = server()
    const collab = {
      type: "collabAgentToolCall",
      id: "collab-1",
      tool: "spawnAgent",
      status: "completed",
      senderThreadId: "th1",
      receiverThreadIds: ["th-child"],
      prompt: "Inspect tests",
      model: "gpt-x",
      reasoningEffort: null,
      agentsStates: { "th-child": { status: "running", message: null } },
    }
    rpc.send("item/started", { item: collab })
    rpc.send("item/completed", { item: collab })
    rpc.emit("turn/started", { threadId: "th-child", turn: { id: "child-turn-1", items: [], status: "inProgress", error: null } })
    rpc.emit("item/agentMessage/delta", { threadId: "th-child", itemId: "cm1", delta: "Reading tests" })
    await settle()

    expect(events.find((event) => event.type === "subagent.started")).toMatchObject({
      id: "th-child",
      toolCallId: "collab-1",
      title: "Inspect tests",
      agent: "Codex",
    })
    expect(events.find((event) => event.type === "subagent.event")).toMatchObject({
      id: "th-child",
      event: { type: "text.delta", delta: "Reading tests" },
    })

    await session.stopSubagent!("th-child")
    expect(rpc.requests.at(-1)).toEqual({ method: "turn/interrupt", params: { threadId: "th-child", turnId: "child-turn-1" } })

    rpc.emit("turn/completed", { threadId: "th-child", turn: { id: "child-turn-1", items: [], status: "completed", error: null } })
    await settle()
    expect(events.find((event) => event.type === "subagent.done")).toMatchObject({ id: "th-child", outcome: "succeeded" })
  })

  test("subagent command and fileChange approvals look up items via params.threadId", async () => {
    const { session, permissionCalls, server } = start()
    await session.prompt({ id: "msg_1", text: "delegate", files: [] })
    const rpc = server()
    rpc.send("item/started", {
      item: {
        type: "collabAgentToolCall",
        id: "collab-1",
        tool: "spawnAgent",
        status: "inProgress",
        senderThreadId: "th1",
        receiverThreadIds: ["th-child"],
        prompt: "Edit and inspect",
        model: "gpt-x",
        reasoningEffort: null,
        agentsStates: { "th-child": { status: "running", message: null } },
      },
    })
    rpc.emit("item/started", {
      threadId: "th-child",
      item: commandItem("inProgress", { id: "sub-c1", command: "/bin/bash -lc 'cat secret.txt'", cwd: "/etc" }),
    })
    rpc.emit("item/started", {
      threadId: "th-child",
      item: {
        type: "fileChange",
        id: "sub-f1",
        changes: [{ path: "/p/sub.txt", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b\n" }],
        status: "inProgress",
      },
    })

    expect(await rpc.ask("item/commandExecution/requestApproval", { threadId: "th-child", itemId: "sub-c1" })).toEqual({ decision: "accept" })
    expect(await rpc.ask("item/fileChange/requestApproval", { threadId: "th-child", itemId: "sub-f1" })).toEqual({ decision: "accept" })

    expect(permissionCalls[0]).toMatchObject({
      id: "sub-c1",
      name: "bash",
      input: { command: "cat secret.txt", cwd: "/etc" },
      native: { name: "bash", input: { command: "cd /etc && /bin/bash -lc 'cat secret.txt'", cwd: "/etc" } },
    })
    expect(permissionCalls[1]).toMatchObject({
      id: "sub-f1",
      name: "edit",
      input: { path: "/p/sub.txt" },
      native: { name: "edit", input: { path: "/p/sub.txt", paths: [] } },
    })
  })

  test("one-shot completed subagent emits subagent.started followed by subagent.done without duplicates", async () => {
    const { session, events, server } = start()
    await session.prompt({ id: "msg_1", text: "delegate", files: [] })
    const rpc = server()
    const collab = {
      type: "collabAgentToolCall",
      id: "collab-done",
      tool: "spawnAgent",
      status: "completed",
      senderThreadId: "th1",
      receiverThreadIds: ["th-oneshot"],
      prompt: "Quick check",
      model: "gpt-x",
      reasoningEffort: null,
      agentsStates: { "th-oneshot": { status: "completed", message: "All good" } },
    }
    rpc.send("item/started", { item: collab })
    rpc.send("item/completed", { item: collab })
    rpc.send("item/completed", {
      item: { type: "subAgentActivity", id: "act-1", agentThreadId: "th-act", agentPath: "/root/reviewer", kind: "completed", model: "gpt-x" },
    })
    await settle()

    const oneshot = events.filter((event) => "id" in event && event.id === "th-oneshot" && event.type.startsWith("subagent."))
    expect(oneshot.map((event) => event.type)).toEqual(["subagent.started", "subagent.done", "subagent.updated"])
    expect(oneshot.find((event) => event.type === "subagent.done")).toEqual({
      type: "subagent.done",
      id: "th-oneshot",
      outcome: "succeeded",
      summary: "All good",
    })

    const activity = events.filter((event) => "id" in event && event.id === "th-act" && event.type.startsWith("subagent."))
    expect(activity.map((event) => event.type)).toEqual(["subagent.started", "subagent.done"])
    expect(activity[1]).toEqual({ type: "subagent.done", id: "th-act", outcome: "succeeded" })
  })

  test("closing during open() suppresses late commands emits", async () => {
    const skills = Promise.withResolvers<unknown>()
    const { session, events } = start({ replies: { "skills/list": () => skills.promise } })
    const prompting = session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    await session.close()
    skills.resolve({ data: [{ cwd: "/p", skills: [{ name: "review", description: "Review", path: "/s/review", enabled: true }], errors: [] }] })
    await expect(prompting).rejects.toThrow("Session is closed")
    expect(events.some((event) => event.type === "commands")).toBe(false)
  })

  test("resumeAt rewinds across paginated turns once and never re-rewinds after an app-server restart", async () => {
    const { session, servers } = start({
      resume: "th1",
      resumeAt: "turn2",
      replies: {
        "thread/turns/list": (params: { cursor?: string }) =>
          params.cursor === "p2"
            ? { data: [{ id: "turn3" }, { id: "turn4" }], nextCursor: null }
            : { data: [{ id: "turn1" }, { id: "turn2" }], nextCursor: "p2" },
      },
    })
    await session.prompt({ id: "msg_1", text: "first", files: [] })
    expect(servers[0]!.requests.filter((r) => r.method === "thread/turns/list")).toHaveLength(2)
    expect(servers[0]!.requests.find((r) => r.method === "thread/revert")!.params).toEqual({ threadId: "th1", beforeTurnId: "turn3" })
    servers[0]!.send("turn/completed", { turn: { id: "turn1", status: "completed", error: null } })
    // Simulate app-server crash/restart and send a second prompt: must NOT rewind again.
    servers[0]!.exit(1, "restarted")
    await session.prompt({ id: "msg_2", text: "second", files: [] })
    expect(servers).toHaveLength(2)
    expect(servers[1]!.methods()).not.toContain("thread/turns/list")
    expect(servers[1]!.methods()).not.toContain("thread/revert")
  })

  test("execCommandApproval reconstructs argv without breaking shell parsing and forwards rejection message", async () => {
    const { session, permissionCalls, server } = start({ answer: { allow: false, message: "Blocked .env read" } })
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    const reply = await server().ask("execCommandApproval", { callId: "e1", command: ["/bin/bash", "-lc", "cat .env"] })
    expect(reply).toEqual({ decision: { denied: { rejection: "Blocked .env read" } } })
    expect(permissionCalls[0]!.native.input.command).toBe("cat .env")
    expect(subjectFor("bash", permissionCalls[0]!.native.input, "/p").reads).toEqual({ resources: [".env"], external: [] })

    await server().ask("execCommandApproval", { callId: "e2", command: ["cat", "my .env"], cwd: "/etc" })
    expect(subjectFor("bash", permissionCalls[1]!.native.input, "/p").reads).toEqual({ resources: ["/etc/my .env"], external: ["/etc/*"] })
  })

  test("item/commandExecution/requestApproval prefers non-empty params.command and respects params.cwd", async () => {
    const { session, permissions, server } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    const rpc = server()
    rpc.send("item/started", { item: commandItem("inProgress", { command: "echo safe", cwd: "/p" }) })
    await rpc.ask("item/commandExecution/requestApproval", { itemId: "c1", command: "cat passwd", cwd: "/etc" })
    const nativeInput = JSON.parse(permissions[0]!.slice("bash:".length))
    expect(subjectFor("bash", nativeInput, "/p").reads).toEqual({ resources: ["/etc/passwd"], external: ["/etc/*"] })
  })

  test("plan mode works when model is default by using resolved model from thread/start", async () => {
    const { session, server } = start({
      model: "default",
      agent: "plan",
      replies: { "thread/start": () => ({ thread: { id: "th1" }, model: "gpt-5-codex" }) },
    })
    await session.prompt({ id: "msg_1", text: "plan this", files: [] })
    const turnStart = server().requests.find((r) => r.method === "turn/start")!.params
    expect(turnStart.model).toBeUndefined()
    expect(turnStart.collaborationMode).toEqual({
      mode: "plan",
      settings: { model: "gpt-5-codex", reasoning_effort: null, developer_instructions: null },
    })
  })

  test("interrupt settles when turn/completed never arrives and drops steers while turnId is unset", async () => {
    const { session, events, server } = start({ interruptSettleMs: 30 })
    await session.compact("cmp_1")
    // Prompt sent while compacting (running && !turnId) is dropped instead of starting a second turn.
    await session.prompt({ id: "msg_during_compact", text: "hi", files: [] })
    expect(server().methods().filter((m) => m === "turn/start")).toHaveLength(0)
    expect(events).toContainEqual({ type: "prompt.dropped", promptId: "msg_during_compact" })

    // Interrupt with no turnId stops the server and finishes as interrupted.
    await session.interrupt()
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "interrupted" })

    // Start a real turn, interrupt, and never send turn/completed: settle timer finishes it.
    await session.prompt({ id: "msg_2", text: "work", files: [] })
    server().send("turn/started", { turn: { id: "turn1" } })
    await session.interrupt()
    await settle(80)
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "interrupted" })

    await session.close()
    await expect(session.prompt({ id: "msg_3", text: "after close", files: [] })).rejects.toThrow("Session is closed")
  })

  test("auto-compaction, plan items, and bounded outputDelta previews", async () => {
    const { session, events, server } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    const rpc = server()
    rpc.send("item/started", { item: { type: "contextCompaction", id: "cc1" } })
    rpc.send("item/completed", { item: { type: "plan", id: "pl1", text: "1. Do X" } })
    rpc.send("item/started", { item: commandItem("inProgress") })
    const big = "x".repeat(40_000)
    rpc.send("item/commandExecution/outputDelta", { itemId: "c1", delta: big })
    rpc.send("item/commandExecution/outputDelta", { itemId: "c1", delta: big })
    rpc.send("item/commandExecution/outputDelta", { itemId: "c1", delta: "TAIL" })
    await settle(150)
    expect(events).toContainEqual({ type: "compaction", status: "started", auto: true })
    expect(events).toContainEqual({ type: "text.done", id: "pl1", text: "1. Do X" })
    const updates = events.filter((e): e is Extract<DriverEvent, { type: "tool.updated" }> => e.type === "tool.updated" && e.id === "c1")
    expect(updates.length).toBeLessThanOrEqual(2)
    const lastOutput = String(updates.at(-1)!.metadata?.output ?? "")
    expect(lastOutput.length).toBe(64 * 1024)
    expect(lastOutput.endsWith("TAIL")).toBe(true)
  })

  test("unwrapCommand preserves compound commands and editedFile handles empty added files and headers", () => {
    expect(unwrapCommand("bash -lc 'echo a' && echo 'b'")).toBe("bash -lc 'echo a' && echo 'b'")
    expect(unwrapCommand('bash -lc "echo a" && echo "b"')).toBe('bash -lc "echo a" && echo "b"')
    const emptyAdd = codexToolResult({
      type: "fileChange",
      id: "f1",
      status: "completed",
      changes: [{ path: "/p/empty.txt", kind: { type: "add" }, diff: "" }],
    } as never)
    expect((emptyAdd.metadata?.files as Array<{ additions: number; deletions: number }>)[0]).toMatchObject({ additions: 0, deletions: 0 })

    const withHeaders = codexToolResult({
      type: "fileChange",
      id: "f2",
      status: "completed",
      changes: [{ path: "/p/a.txt", kind: { type: "update", move_path: null }, diff: "--- a/p/a.txt\n+++ b/p/a.txt\n@@ -1 +1 @@\n-old\n+new\n" }],
    } as never)
    expect((withHeaders.metadata?.files as Array<{ additions: number; deletions: number }>)[0]).toMatchObject({ additions: 1, deletions: 1 })
  })

  test("status coalesces concurrent probes, paginates model/list, and does not cache transient errors", async () => {
    let connects = 0
    let fail = true
    const driver = new CodexDriver({
      executable: () => "/bin/codex",
      connect: (handlers) => {
        connects++
        return new CodexServer(handlers as RpcHooks, {
          "account/read": async () => {
            await settle(20)
            if (fail) throw new Error("transient boom")
            return { account: null, requiresOpenaiAuth: false }
          },
          "model/list": (params: { cursor?: string }) =>
            params.cursor === "m2"
              ? { data: [{ model: "m2", displayName: "M2", hidden: false, isDefault: false, supportedReasoningEfforts: [], defaultReasoningEffort: "medium" }], nextCursor: null }
              : { data: [{ model: "m1", displayName: "M1", hidden: false, isDefault: true, supportedReasoningEfforts: [], defaultReasoningEffort: "medium" }], nextCursor: "m2" },
        })
      },
    })
    const [a, b] = await Promise.all([driver.status(), driver.status()])
    expect(connects).toBe(1)
    expect(a.problem).toBe("transient boom")
    expect(b.problem).toBe("transient boom")

    fail = false
    const ok = await driver.status()
    expect(connects).toBe(2)
    expect(ok.models.map((m) => m.id)).toEqual(["m1", "m2"])
    await driver.status()
    expect(connects).toBe(2)
  })

  test("CodexRpc enforces timeouts, survives malformed notifications, and parses final EOF line without newline", async () => {
    const notifications: string[] = []
    const script = [
      "const rl = require('readline').createInterface({ input: process.stdin });",
      "process.stdout.write('null\\n');",
      "process.stdout.write('[1,2]\\n');",
      "process.stdout.write(JSON.stringify({ method: 'boom', params: {} }) + '\\n');",
      "rl.on('line', (line) => {",
      "  const msg = JSON.parse(line);",
      "  if (msg.method === 'echo') process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');",
      "  if (msg.method === 'eof') { process.stdout.write(JSON.stringify({ method: 'tail', params: { end: 1 } })); process.exit(0); }",
      "});",
    ].join(" ")
    const rpc = new CodexRpc({
      command: [process.execPath, "-e", script],
      cwd: process.cwd(),
      onNotification: (method) => {
        notifications.push(method)
        if (method === "boom") throw new Error("handler threw")
      },
      onRequest: async () => ({}),
      onExit: () => {},
    })
    try {
      expect(await rpc.request("echo", {}, 2_000)).toEqual({ ok: true })
      await expect(rpc.request("hang", {}, 50)).rejects.toThrow("timed out")
      rpc.notify("eof")
      await settle(150)
      expect(notifications).toEqual(["boom", "tail"])
    } finally {
      await rpc.close()
    }
  })
})
