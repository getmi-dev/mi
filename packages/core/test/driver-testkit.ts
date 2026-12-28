// Shared test helpers for harness driver suites: host recorder, scripted in-process ACP agent, and common fixtures.
// Keeps each driver's test file focused on its harness-specific behavior instead of repeating boilerplate.
import { expect, test } from "bun:test"
import { agent, RequestError, type AgentContext, type ClientApp } from "@agentclientprotocol/sdk"
import type { StartAgent } from "../src/agents"
import type { Driver, DriverEvent, DriverHost, PermissionAnswer, ToolCall } from "../src/driver"
import type { AcpRuntime, ConnectInput, Link } from "../src/drivers/acp"
import type { McpServer } from "../src/mcp"

export const SAMPLE_USER_AGENT: StartAgent = {
  name: "reviewer",
  description: "Reviews",
  mode: "build",
  prompt: "Review.",
  source: "/h/.config/mi/agents/reviewer.md",
  scope: "user",
}

export const SAMPLE_MCP_SERVERS: McpServer[] = [
  { type: "local", name: "fs", command: "npx", args: ["-y", "fs-server"], env: { ROOT: "/p" } },
  { type: "remote", name: "api", url: "https://example.com/mcp", headers: { Authorization: "Bearer t" } },
]

export const ACP_PERMISSION_OPTIONS = [
  { optionId: "once", name: "Allow once", kind: "allow_once" },
  { optionId: "always", name: "Allow always", kind: "allow_always" },
  { optionId: "no", name: "Reject", kind: "reject_once" },
]

export interface TestHostOptions {
  readonly answer?: PermissionAnswer
  readonly onPermission?: (call: ToolCall, signal: AbortSignal) => Promise<PermissionAnswer>
  readonly answers?: Record<string, unknown>
  readonly onQuestion?: (form: unknown, signal: AbortSignal) => Promise<Record<string, unknown> | undefined>
  readonly formatPermission?: (call: ToolCall) => string
}

/** Creates a DriverHost that records emitted events, permission checks, and question forms. */
export function createTestHost(options: TestHostOptions = {}) {
  const events: DriverEvent[] = []
  const permissions: string[] = []
  const permissionCalls: ToolCall[] = []
  const forms: unknown[] = []
  const logs: Array<{ message: string; extra?: unknown }> = []
  const format = options.formatPermission ?? ((call: ToolCall) => `${call.name}:${JSON.stringify(call.input)}`)

  const host: DriverHost = {
    emit: (event) => events.push(event),
    permission: async (call, signal) => {
      permissionCalls.push(call)
      permissions.push(format(call))
      return options.onPermission ? options.onPermission(call, signal) : (options.answer ?? { allow: true })
    },
    question: async (form, signal) => {
      forms.push(form)
      return options.onQuestion ? options.onQuestion(form, signal) : options.answers
    },
    log: (message, extra) => logs.push({ message, extra }),
  }

  const kinds = () => events.map((event) => event.type).filter((type) => type !== "native")
  return { host, events, kinds, permissions, permissionCalls, forms, logs }
}

export interface ScriptedAcpOptions {
  readonly name?: string
  readonly version?: string
  readonly sessionId?: string
  readonly capabilities?: Record<string, unknown>
  readonly initMeta?: Record<string, unknown>
  readonly authMethods?: ReadonlyArray<Record<string, unknown>>
  readonly signedIn?: boolean
  readonly failNew?: unknown
  readonly failLoad?: unknown
  readonly replayOnLoad?: ReadonlyArray<Record<string, unknown>>
  readonly sessionState?: () => Record<string, unknown>
  readonly onSetConfigOption?: (params: { sessionId: string; configId: string; value: string }) => Record<string, unknown>
  readonly onSetModel?: (params: { sessionId: string; modelId: string }) => Record<string, unknown>
  readonly onListSessions?: (params: unknown) => Record<string, unknown>
  readonly onFork?: (params: unknown) => Record<string, unknown>
  readonly onSteering?: (params: unknown) => Record<string, unknown>
  readonly onPrompt?: (params: unknown) => Promise<{ stopReason: string }> | undefined
  readonly onRequest?: (method: string, params: unknown) => Promise<unknown> | unknown
}

/** Reusable scripted in-process ACP agent for testing AcpDriver subclasses. */
export class ScriptedAcpAgent {
  readonly requests: Array<{ method: string; params: any }> = []
  client: AgentContext | undefined
  cancelled = 0
  readonly cancelledSessions: string[] = []
  private prompts: Array<{ resolve: (value: { stopReason: string }) => void; reject: (error: unknown) => void }> = []

  constructor(private readonly options: ScriptedAcpOptions = {}) {}

  get sid() {
    return this.options.sessionId ?? "s1"
  }

  private state() {
    return (
      this.options.sessionState?.() ?? {
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] },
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
          {
            id: "effort",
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
    )
  }

  app() {
    const record = (method: string, params: unknown) => void this.requests.push({ method, params })
    const sid = this.sid
    return agent({ name: this.options.name ?? "acp" })
      .onConnect((connection) => void (this.client = connection.client))
      .onRequest("initialize", async ({ params }) => {
        record("initialize", params)
        return {
          protocolVersion: 1,
          agentInfo: { name: this.options.name ?? "acp", version: this.options.version ?? "1.0.0" },
          agentCapabilities: this.options.capabilities ?? { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { list: {}, close: {} } },
          ...(this.options.authMethods ? { authMethods: this.options.authMethods } : {}),
          ...(this.options.initMeta ? { _meta: this.options.initMeta } : {}),
        } as never
      })
      .onRequest("authenticate", async ({ params }) => {
        record("authenticate", params)
        if (this.options.signedIn === false) throw new RequestError(-32000, "Authentication required")
        return {} as never
      })
      .onRequest("session/new", async ({ params }) => {
        record("session/new", params)
        if (this.options.failNew) throw this.options.failNew
        return { sessionId: sid, ...this.state() } as never
      })
      .onRequest("session/resume", async ({ params }) => {
        record("session/resume", params)
        return this.state() as never
      })
      .onRequest("session/load", async ({ params }) => {
        record("session/load", params)
        if (this.options.failLoad) throw this.options.failLoad
        for (const update of this.options.replayOnLoad ?? []) {
          await this.update(update, params.sessionId)
        }
        return this.state() as never
      })
      .onRequest("session/close", async ({ params }) => (record("session/close", params), {}) as never)
      .onRequest("session/list", async ({ params }) => {
        record("session/list", params)
        return (this.options.onListSessions?.(params) ?? { sessions: [] }) as never
      })
      .onRequest("session/set_config_option", async ({ params }) => {
        record("session/set_config_option", params)
        if (this.options.onSetConfigOption) return this.options.onSetConfigOption(params as never) as never
        const state = this.state() as { configOptions?: unknown[] }
        return { configOptions: state.configOptions ?? [] } as never
      })
      .onRequest("session/set_mode", async ({ params }) => (record("session/set_mode", params), {}) as never)
      .onRequest("session/prompt", ({ params }) => {
        record("session/prompt", params)
        const custom = this.options.onPrompt?.(params)
        if (custom) return custom as never
        return new Promise((resolve, reject) => this.prompts.push({ resolve: resolve as never, reject })) as never
      })
      .onRequest("*", async ({ method, params }) => {
        record(method, params)
        if (method === "session/fork") return (this.options.onFork?.(params) ?? { sessionId: `${sid}-fork` }) as never
        if (method === "session/delete") return {} as never
        if (method === "_session/steering") return (this.options.onSteering?.(params) ?? { outcome: "injected" }) as never
        if (method === "session/set_model") return (this.options.onSetModel?.(params as never) ?? {}) as never
        if (this.options.onRequest) return (await this.options.onRequest(method, params)) as never
        throw new RequestError(-32601, `Method not found: ${method}`)
      })
      .onNotification("session/cancel", (context: { params?: { sessionId?: string } }) => {
        const target = context.params?.sessionId
        if (target) this.cancelledSessions.push(target)
        if (!target || target === sid) {
          this.cancelled++
          for (const prompt of this.prompts.splice(0)) prompt.resolve({ stopReason: "cancelled" })
        }
      })
  }

  update(update: Record<string, unknown>, sessionId = this.sid) {
    return this.client!.notify("session/update", { sessionId, update } as never)
  }

  notify(method: string, params: unknown) {
    return (this.client!.notify as (method: string, params: unknown) => Promise<void>)(method, params)
  }

  ask(params: Record<string, unknown>, sessionId = this.sid) {
    return this.client!.request("session/request_permission", { sessionId, ...params } as never)
  }

  elicit(params: Record<string, unknown>, sessionId = this.sid) {
    return this.client!.request("elicitation/create", { sessionId, ...params } as never)
  }

  finish(stopReason = "end_turn") {
    for (const prompt of this.prompts.splice(0)) prompt.resolve({ stopReason })
  }

  fail(error: unknown) {
    for (const prompt of this.prompts.splice(0)) prompt.reject(error)
  }

  methods() {
    return this.requests.map((request) => request.method)
  }
}

/** Wires an AcpRuntime that spawns a ScriptedAcpAgent per connection and tracks connects/agents. */
export function makeAcpRuntime(
  createAgent: (input: ConnectInput) => ScriptedAcpAgent,
  executable = "/bin/acp-agent",
): {
  readonly runtime: AcpRuntime
  readonly connects: ConnectInput[]
  readonly agents: ScriptedAcpAgent[]
  readonly lastAgent: () => ScriptedAcpAgent
} {
  const connects: ConnectInput[] = []
  const agents: ScriptedAcpAgent[] = []
  const runtime: AcpRuntime = {
    executable: () => executable,
    connect: (app: ClientApp, input: ConnectInput): Link => {
      connects.push(input)
      const scripted = createAgent(input)
      agents.push(scripted)
      const connection = app.connect(scripted.app())
      let exit: () => void = () => {}
      const exited = new Promise<void>((resolve) => (exit = resolve))
      return { connection, exited, close: async () => (connection.close(), exit()) }
    },
  }
  return { runtime, connects, agents, lastAgent: () => agents.at(-1)! }
}

/** Standard contract tests for missing-binary detection across all drivers. */
export function testNotInstalledContract(name: string, makeMissingDriver: () => Driver, expectedBinary: string) {
  test(`${name}: known() and status() report not installed when ${expectedBinary} is missing`, async () => {
    const driver = makeMissingDriver()
    expect(driver.known()).toMatchObject({ installed: false, problem: expect.stringContaining(expectedBinary) })
    expect(await driver.status()).toMatchObject({ installed: false, problem: expect.stringContaining(expectedBinary) })
  })
}

import { waitUntil } from "./fixture"
export { settle } from "./fake-driver"

/** Polls until `condition()` is true, or throws after `timeoutMs`. */
export async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  await waitUntil(condition, { timeoutMs })
}

/** Lightweight reusable scripted JSON-RPC peer for Codex driver tests. */
export class ScriptedRpcServer {
  readonly sent: Array<{ method: string; params: unknown }> = []
  running = true
  closed = false

  constructor(
    private readonly hooks: {
      readonly onNotification: (method: string, params: unknown) => void
      readonly onRequest: (method: string, params: unknown) => Promise<unknown>
      readonly onExit: (code: number | null, stderr: string) => void
    },
    private readonly handle: (method: string, params: unknown) => unknown | Promise<unknown>,
  ) {}

  async request<T>(method: string, params: unknown): Promise<T> {
    this.sent.push({ method, params })
    return (await this.handle(method, params)) as T
  }

  notify(method: string, params?: unknown) {
    this.sent.push({ method, params })
  }

  emit(method: string, params: unknown) {
    this.hooks.onNotification(method, params)
  }

  ask(method: string, params: unknown) {
    return this.hooks.onRequest(method, params)
  }

  exit(code: number | null = 0, stderr = "") {
    if (!this.running) return
    this.running = false
    this.hooks.onExit(code, stderr)
  }

  close() {
    this.closed = true
    this.running = false
  }
}
