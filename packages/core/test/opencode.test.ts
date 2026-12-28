import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  createOpenCodeClient,
  type CredentialEntry,
  type IntegrationInfo,
  type OpenCodeModelInfo,
  type OpenCodeProviderInfo as ProviderInfo,
  type OpenCodeSessionInfo as SessionInfo,
} from "../src/drivers/opencode-client"
import type { FormInfo, SessionMessageInfo } from "../src/types"
import { Core } from "../src/core"
import { MI_TOOL_TIMEOUT_S } from "../src/delegation"
import {
  OPENCODE_SIGN_IN,
  OpenCodeDriver,
  basicAuthHeader,
  buildOpenCodeEnv,
  openCodePermissionToolCall,
  openCodeToolCall,
  parseOpenCodeModel,
  type OpenCodeConnectOptions,
  type OpenCodeConnection,
  type OpenCodeRuntime,
} from "../src/drivers/opencode"
import { judge, policyFor } from "../src/permissions"
import { subjectFor } from "../src/subject"
import { SAMPLE_MCP_SERVERS, SAMPLE_USER_AGENT, createTestHost, testNotInstalledContract, waitFor } from "./driver-testkit"

interface RecordedRequest {
  readonly method: string
  readonly path: string
  readonly query: Record<string, string>
  readonly body: unknown
}

interface FakeServerOptions {
  readonly password?: string
  readonly version?: string
  readonly rejectAuth?: boolean
  readonly coldModelResponses?: ReadonlyArray<ReadonlyArray<OpenCodeModelInfo>>
  readonly models?: ReadonlyArray<OpenCodeModelInfo>
  readonly providers?: ReadonlyArray<ProviderInfo>
  readonly integrations?: ReadonlyArray<IntegrationInfo>
  readonly credentials?: ReadonlyArray<CredentialEntry>
  readonly agents?: ReadonlyArray<{ readonly id: string; readonly name?: string }>
  readonly defaultModel?: OpenCodeModelInfo | null
  readonly commands?: ReadonlyArray<{ readonly name: string; readonly description?: string }>
  readonly skills?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly description?: string; readonly path: string; readonly content: string }>
  readonly limits?: unknown
  readonly sessions?: ReadonlyArray<SessionInfo>
  readonly messages?: Record<string, ReadonlyArray<SessionMessageInfo>>
  readonly disablePlanAgent?: boolean
  readonly asyncPlanNotFound?: boolean
  readonly onPrompt?: (sessionID: string, body: Record<string, unknown>, server: FakeOpenCodeServer) => void
  readonly onCompact?: (sessionID: string, body: Record<string, unknown>, server: FakeOpenCodeServer) => void
  readonly onInterrupt?: (sessionID: string, server: FakeOpenCodeServer) => void
}

const DEFAULT_MODELS: OpenCodeModelInfo[] = [
  {
    id: "claude-sonnet-4-6",
    modelID: "claude-sonnet-4-6",
    providerID: "anthropic",
    name: "Claude Sonnet 4.6",
    capabilities: {} as OpenCodeModelInfo["capabilities"],
    variants: [{ id: "low" }, { id: "medium" }, { id: "high" }],
    time: { released: 1_700_000_000_000 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: 200_000, output: 16_000 },
  },
  {
    id: "gpt-5",
    modelID: "gpt-5",
    providerID: "openai",
    name: "GPT-5",
    capabilities: {} as OpenCodeModelInfo["capabilities"],
    variants: [{ id: "low" }, { id: "high" }],
    time: { released: 1_700_000_000_000 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: 400_000, output: 32_000 },
  },
  {
    id: "legacy-model",
    modelID: "legacy-model",
    providerID: "openai",
    name: "Legacy",
    capabilities: {} as OpenCodeModelInfo["capabilities"],
    variants: [],
    time: { released: 1_600_000_000_000 },
    cost: [],
    status: "deprecated",
    enabled: true,
    limit: { context: 8_000, output: 2_000 },
  },
]

const DEFAULT_PROVIDERS: ProviderInfo[] = [
  { id: "anthropic", name: "Anthropic", activation: "enabled", package: "@ai-sdk/anthropic" },
  { id: "openai", name: "OpenAI", activation: "auto", package: "@ai-sdk/openai" },
]

function makeSessionInfo(id: string, directory = "/project", overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    projectID: "proj-1",
    agent: "build",
    model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_700_000_000_000, updated: 1_700_000_010_000 },
    location: { directory },
    ...overrides,
  }
}

class FakeOpenCodeServer {
  readonly server: ReturnType<typeof Bun.serve>
  readonly url: string
  readonly password: string
  readonly requests: RecordedRequest[] = []
  readonly connects: OpenCodeConnectOptions[] = []
  closedConnections = 0
  private readonly sseControllers = new Set<ReadableStreamDefaultController<Uint8Array>>()
  private readonly encoder = new TextEncoder()
  private modelCalls = 0
  private sessionSeq = 0
  private readonly sessions = new Map<string, SessionInfo>()
  private readonly messages: Record<string, ReadonlyArray<SessionMessageInfo>>

  constructor(private readonly options: FakeServerOptions = {}) {
    this.password = options.password ?? "ephemeral-test-secret"
    for (const session of options.sessions ?? []) this.sessions.set(session.id, session)
    this.messages = { ...(options.messages ?? {}) }

    const expectedAuth = basicAuthHeader(this.password)
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const url = new URL(req.url)
        if (options.rejectAuth || req.headers.get("authorization") !== expectedAuth) {
          return Response.json({ _tag: "UnauthorizedError", message: "Unauthorized" }, { status: 401 })
        }
        const query = Object.fromEntries(url.searchParams.entries())
        let body: unknown
        if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "DELETE") {
          const text = await req.text()
          body = text ? JSON.parse(text) : undefined
        }
        this.requests.push({ method: req.method, path: url.pathname, query, body })

        if (req.method === "GET" && url.pathname === "/api/info") {
          return Response.json({
            version: options.version ?? "2.5.1",
            pid: process.pid,
            urls: [this.url],
            paths: { tmp: "/tmp" },
          })
        }
        if (req.method === "GET" && url.pathname === "/api/event") {
          let ctrl!: ReadableStreamDefaultController<Uint8Array>
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              ctrl = controller
              this.sseControllers.add(controller)
              controller.enqueue(
                this.encoder.encode(
                  `data: ${JSON.stringify({ id: "ev-conn", created: Date.now(), type: "server.connected", data: {} })}\n\n`,
                ),
              )
            },
            cancel: () => {
              this.sseControllers.delete(ctrl)
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
          })
        }
        if (req.method === "GET" && url.pathname === "/api/model") {
          const data = options.coldModelResponses
            ? (options.coldModelResponses[Math.min(this.modelCalls++, options.coldModelResponses.length - 1)] ?? [])
            : (options.models ?? DEFAULT_MODELS)
          return Response.json({ location: { directory: "/project" }, data })
        }
        if (req.method === "GET" && url.pathname === "/api/model/default") {
          const data = options.defaultModel === undefined ? DEFAULT_MODELS[0]! : options.defaultModel
          return Response.json({ location: { directory: "/project" }, data })
        }
        if (req.method === "GET" && url.pathname === "/api/provider") {
          return Response.json({ location: { directory: "/project" }, data: options.providers ?? DEFAULT_PROVIDERS })
        }
        if (req.method === "GET" && url.pathname === "/api/integration") {
          return Response.json({ location: { directory: "/project" }, data: options.integrations ?? [] })
        }
        if (req.method === "GET" && url.pathname === "/api/credential") {
          return Response.json({ data: options.credentials ?? [] })
        }
        if (req.method === "GET" && url.pathname === "/api/agent") {
          if (options.agents) {
            return Response.json({
              location: { directory: "/project" },
              data: options.agents.map((entry) => ({
                id: entry.id,
                name: entry.name ?? entry.id,
                request: { settings: {}, headers: {}, body: {} },
                mode: "primary",
                hidden: false,
                permissions: [],
              })),
            })
          }
          return Response.json({ message: "Not found" }, { status: 404 })
        }
        if (req.method === "GET" && url.pathname === "/api/command") {
          return Response.json({
            location: { directory: "/project" },
            data: options.commands ?? [{ name: "review", description: "Review changes" }],
          })
        }
        if (req.method === "GET" && url.pathname === "/api/skill") {
          return Response.json({
            location: { directory: "/project" },
            data: options.skills ?? [{ id: "debug", name: "Debug", description: "Debug skill", path: "/skills/debug.md", content: "" }],
          })
        }
        if (req.method === "GET" && url.pathname === "/api/experimental/usage/limits") {
          return Response.json({ location: { directory: "/project" }, data: options.limits ?? null })
        }
        if (req.method === "GET" && url.pathname === "/api/session") {
          const list = [...this.sessions.values()]
          const filtered = query.directory ? list.filter((item) => item.location.directory === query.directory) : list
          const limit = query.limit ? Number(query.limit) : filtered.length
          return Response.json({ data: filtered.slice(0, limit), cursor: { next: null, previous: null } })
        }
        if (req.method === "POST" && url.pathname === "/api/session") {
          const payload = (body ?? {}) as Record<string, unknown>
          if (options.disablePlanAgent && payload.agent === "plan") {
            return Response.json({ _tag: "AgentNotFoundError", message: "Agent plan not found" }, { status: 404 })
          }
          const id = `ses_${++this.sessionSeq}`
          const created = makeSessionInfo(id, (payload.location as { directory?: string } | undefined)?.directory ?? "/project", {
            agent: (payload.agent as string | undefined) ?? "build",
            model: (payload.model as SessionInfo["model"] | undefined) ?? { providerID: "anthropic", id: "claude-sonnet-4-6" },
            permissions: payload.permissions as SessionInfo["permissions"],
          })
          this.sessions.set(id, created)
          return Response.json({ data: created })
        }
        const sessionMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname)
        if (sessionMatch) {
          const id = decodeURIComponent(sessionMatch[1]!)
          if (req.method === "GET") {
            const found = this.sessions.get(id) ?? makeSessionInfo(id)
            return Response.json({ data: found })
          }
          if (req.method === "PATCH") {
            return new Response(null, { status: 204 })
          }
        }
        const agentMatch = /^\/api\/session\/([^/]+)\/agent$/.exec(url.pathname)
        if (agentMatch && req.method === "POST") {
          const sid = decodeURIComponent(agentMatch[1]!)
          const payload = (body ?? {}) as { agent?: string }
          if (options.disablePlanAgent && payload.agent === "plan") {
            return Response.json({ _tag: "AgentNotFoundError", message: "Agent plan not found" }, { status: 404 })
          }
          const existing = this.sessions.get(sid)
          if (existing && payload.agent) this.sessions.set(sid, { ...existing, agent: payload.agent })
          return new Response(null, { status: 204 })
        }
        if (/^\/api\/session\/[^/]+\/model$/.test(url.pathname) && req.method === "POST") {
          return new Response(null, { status: 204 })
        }
        const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(url.pathname)
        if (promptMatch && req.method === "POST") {
          const sid = decodeURIComponent(promptMatch[1]!)
          const payload = (body ?? {}) as Record<string, unknown>
          const current = this.sessions.get(sid)
          if (options.asyncPlanNotFound && current?.agent === "plan") {
            queueMicrotask(() => {
              this.sendEvent({
                type: "session.execution.failed",
                data: { sessionID: sid, error: { type: "AgentNotFoundError", message: 'Agent not found: "plan"' } },
              })
            })
          } else {
            queueMicrotask(() => options.onPrompt?.(sid, payload, this))
          }
          return Response.json({
            data: { id: payload.id ?? "inb_1", type: "user", time: { created: Date.now() }, delivery: payload.delivery ?? "queue", payload: { text: payload.text ?? "" } },
          })
        }
        const compactMatch = /^\/api\/session\/([^/]+)\/compact$/.exec(url.pathname)
        if (compactMatch && req.method === "POST") {
          const sid = decodeURIComponent(compactMatch[1]!)
          const payload = (body ?? {}) as Record<string, unknown>
          queueMicrotask(() => options.onCompact?.(sid, payload, this))
          return Response.json({ data: { id: payload.id ?? "cmp_1", type: "compaction", time: { created: Date.now() }, delivery: "queue", payload: {} } })
        }
        const interruptMatch = /^\/api\/session\/([^/]+)\/interrupt$/.exec(url.pathname)
        if (interruptMatch && req.method === "POST") {
          const sid = decodeURIComponent(interruptMatch[1]!)
          queueMicrotask(() => options.onInterrupt?.(sid, this))
          return Response.json({ data: { interrupted: true } })
        }
        const forkMatch = /^\/api\/session\/([^/]+)\/fork$/.exec(url.pathname)
        if (forkMatch && req.method === "POST") {
          const sid = decodeURIComponent(forkMatch[1]!)
          return Response.json({ data: makeSessionInfo(`${sid}_fork`) })
        }
        const msgMatch = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname)
        if (msgMatch && req.method === "GET") {
          const sid = decodeURIComponent(msgMatch[1]!)
          const list = this.messages[sid] ?? []
          return Response.json({ data: list, cursor: { next: null, previous: null } })
        }
        if (/^\/api\/session\/[^/]+\/revert\/stage$/.test(url.pathname) && req.method === "POST") {
          return Response.json({ data: { messageID: (body as { messageID?: string })?.messageID ?? "m1" } })
        }
        if (/^\/api\/session\/[^/]+\/revert\/commit$/.test(url.pathname) && req.method === "POST") {
          return new Response(null, { status: 204 })
        }
        if (/^\/api\/session\/[^/]+\/permission\/[^/]+\/reply$/.test(url.pathname) && req.method === "POST") {
          return new Response(null, { status: 204 })
        }
        if (/^\/api\/session\/[^/]+\/form\/[^/]+\/reply$/.test(url.pathname) && req.method === "POST") {
          return new Response(null, { status: 204 })
        }
        if (/^\/api\/session\/[^/]+\/form\/[^/]+$/.test(url.pathname) && req.method === "DELETE") {
          return new Response(null, { status: 204 })
        }
        if (/^\/api\/experimental\/session\/[^/]+\/instructions\/entries\/[^/]+$/.test(url.pathname) && req.method === "PUT") {
          return new Response(null, { status: 204 })
        }
        return Response.json({ message: `Unhandled ${req.method} ${url.pathname}` }, { status: 404 })
      },
    })
    this.url = `http://127.0.0.1:${this.server.port}`
  }

  sendEvent(event: { readonly type: string; readonly data: Record<string, unknown> }) {
    const payload = this.encoder.encode(
      `data: ${JSON.stringify({ id: `ev_${Math.random().toString(36).slice(2)}`, created: Date.now(), ...event })}\n\n`,
    )
    for (const ctrl of this.sseControllers) {
      try {
        ctrl.enqueue(payload)
      } catch {
        this.sseControllers.delete(ctrl)
      }
    }
  }

  runtime(overrides: Partial<OpenCodeRuntime> = {}): OpenCodeRuntime {
    return {
      executable: () => "/usr/bin/opencode",
      catalogPollMs: 5,
      catalogTimeoutMs: 500,
      interruptSettleMs: 50,
      sseReadyMs: 500,
      connect: async (opts): Promise<OpenCodeConnection> => {
        this.connects.push(opts)
        let running = true
        let resolveExit: (value: { code: number | null; stderr: string }) => void = () => {}
        const exited = new Promise<{ code: number | null; stderr: string }>((resolve) => {
          resolveExit = resolve
        })
        const client = createOpenCodeClient({
          baseUrl: this.url,
          headers: { Authorization: basicAuthHeader(this.password) },
        })
        return {
          url: this.url,
          password: this.password,
          client,
          get running() {
            return running
          },
          exited,
          close: async () => {
            if (!running) return
            running = false
            this.closedConnections++
            resolveExit({ code: 0, stderr: "" })
          },
        }
      },
      ...overrides,
    }
  }

  closeSse() {
    for (const ctrl of this.sseControllers) {
      try {
        ctrl.close()
      } catch {
        // Already closed.
      }
    }
    this.sseControllers.clear()
  }

  async stop() {
    this.closeSse()
    await this.server.stop(true)
  }
}

const servers: FakeOpenCodeServer[] = []
function startFakeServer(options: FakeServerOptions = {}) {
  const fake = new FakeOpenCodeServer(options)
  servers.push(fake)
  return fake
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop()
})

// ── Missing Binary & Helpers ─────────────────────────────────────────────────────────────────

testNotInstalledContract("OpenCodeDriver", () => new OpenCodeDriver({ executable: () => undefined }), "opencode")

describe("OpenCodeDriver helpers", () => {
  test("listNative returns [] when opencode is not installed", async () => {
    const driver = new OpenCodeDriver({ executable: () => undefined })
    expect(await driver.listNative({ limit: 10 })).toEqual([])
  })

  test("parseOpenCodeModel splits provider/model at the first slash", () => {
    expect(parseOpenCodeModel("anthropic/claude-sonnet-4-6")).toEqual({ providerID: "anthropic", id: "claude-sonnet-4-6" })
    expect(parseOpenCodeModel("openrouter/anthropic/claude-sonnet-4")).toEqual({ providerID: "openrouter", id: "anthropic/claude-sonnet-4" })
    expect(parseOpenCodeModel("default")).toBeUndefined()
    expect(parseOpenCodeModel("/bad")).toBeUndefined()
    expect(parseOpenCodeModel("bad/")).toBeUndefined()
  })

  test("buildOpenCodeEnv sets ephemeral password, strips v1 var, and merges MCP servers into OpenCode v2 mcp.servers", () => {
    const env = buildOpenCodeEnv({
      password: "secret-password",
      mcpServers: [
        ...SAMPLE_MCP_SERVERS,
        { type: "remote", name: "mi", url: "http://127.0.0.1:9999/mcp/tok1", headers: {}, toolTimeout: MI_TOOL_TIMEOUT_S, builtInMi: true },
      ],
      baseEnv: {
        PATH: "/usr/bin",
        OPENCODE_SERVER_PASSWORD: "old-v1-password",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "dark", mcp: { existing: { type: "local", command: ["foo"] } } }),
      },
    })
    expect(env.OPENCODE_PASSWORD).toBe("secret-password")
    expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!)
    expect(config.theme).toBe("dark")
    expect(config.mcp.existing).toBeUndefined()
    expect(config.mcp.servers.existing).toEqual({ type: "local", command: ["foo"] })
    expect(config.mcp.servers.fs).toEqual({ type: "local", command: ["npx", "-y", "fs-server"], environment: { ROOT: "/p" } })
    expect(config.mcp.servers.api).toEqual({ type: "remote", url: "https://example.com/mcp", headers: { Authorization: "Bearer t" }, oauth: false })
    expect(config.mcp.servers.mi).toEqual({
      type: "remote",
      url: "http://127.0.0.1:9999/mcp/tok1",
      oauth: false,
      timeout: { execution: MI_TOOL_TIMEOUT_S * 1000 },
    })

    // Fresh config with no existing OPENCODE_CONFIG_CONTENT also emits OpenCode v2 `mcp.servers` with `mi`.
    const freshEnv = buildOpenCodeEnv({
      password: "p1",
      mcpServers: [{ type: "remote", name: "mi", url: "http://127.0.0.1:4321/mcp/tok", headers: {}, toolTimeout: MI_TOOL_TIMEOUT_S, builtInMi: true }],
      baseEnv: {},
    })
    expect(JSON.parse(freshEnv.OPENCODE_CONFIG_CONTENT!)).toEqual({
      mcp: {
        servers: {
          mi: {
            type: "remote",
            url: "http://127.0.0.1:4321/mcp/tok",
            oauth: false,
            timeout: { execution: MI_TOOL_TIMEOUT_S * 1000 },
          },
        },
      },
    })

    // Preserves `mcp.timeout` and merges existing `mcp.servers`.
    const nestedEnv = buildOpenCodeEnv({
      password: "p2",
      mcpServers: [SAMPLE_MCP_SERVERS[0]!],
      baseEnv: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          mcp: { timeout: { startup: 5000 }, servers: { browse: { type: "local", command: ["browse"] } } },
        }),
      },
    })
    const nested = JSON.parse(nestedEnv.OPENCODE_CONFIG_CONTENT!)
    expect(nested.mcp.timeout).toEqual({ startup: 5000 })
    expect(nested.mcp.servers.browse).toBeDefined()
    expect(nested.mcp.servers.fs).toBeDefined()
  })

  test("openCodeToolCall and openCodePermissionToolCall align with Mi subjectFor", () => {
    const shellCall = openCodeToolCall("t1", "shell", { command: "git status" })
    expect(shellCall.name).toBe("bash")
    expect(shellCall.native.name).toBe("shell")

    const editCall = openCodeToolCall("t2", "edit", { filePath: "src/a.ts" })
    expect(editCall.input.path).toBe("src/a.ts")

    const permShell = openCodePermissionToolCall({
      id: "per_1",
      sessionID: "ses_1",
      action: "shell",
      resources: ["rm -rf dist"],
    })
    expect(subjectFor(permShell.native.name, permShell.native.input, "/project")).toMatchObject({
      action: "shell",
      resources: ["rm -rf dist"],
    })

    const permExt = openCodePermissionToolCall({
      id: "per_2",
      sessionID: "ses_1",
      action: "external_directory",
      resources: ["/etc/hosts/*"],
    })
    expect(subjectFor(permExt.native.name, permExt.native.input, "/project").external).toEqual(["/etc/hosts/*"])

    const permApplyPatchExt = openCodePermissionToolCall(
      {
        id: "per_3",
        sessionID: "ses_1",
        action: "external_directory",
        resources: ["/tmp/out/*"],
      },
      { id: "t_patch", name: "apply_patch", input: {} },
    )
    expect(permApplyPatchExt.name).toBe("edit")
    expect(permApplyPatchExt.native.name).toBe("edit")
    expect(subjectFor(permApplyPatchExt.native.name, permApplyPatchExt.native.input, "/project")).toMatchObject({
      action: "edit",
      external: ["/tmp/out/*"],
    })

    const permShellExt = openCodePermissionToolCall(
      {
        id: "per_4",
        sessionID: "ses_1",
        action: "external_directory",
        resources: ["/tmp/*"],
      },
      { id: "t_sh", name: "shell", input: { command: "rm -rf /tmp/scratch" } },
    )
    expect(permShellExt.name).toBe("bash")
    expect(permShellExt.native.name).toBe("shell")
    expect(subjectFor(permShellExt.native.name, permShellExt.native.input, "/project")).toMatchObject({
      action: "shell",
      resources: ["rm -rf /tmp/scratch"],
    })

    // Shared MCP `<server>_<tool>` permission rules preserve underscores intact.
    const permMcp = openCodePermissionToolCall(
      {
        id: "per_mcp",
        sessionID: "ses_1",
        action: "teststdio_echo_ping",
        resources: ["*"],
      },
      { id: "t_mcp", name: "teststdio_echo_ping", input: { text: "hi" } },
    )
    const mcpSubject = subjectFor(permMcp.native.name, permMcp.native.input, "/project")
    expect(mcpSubject).toMatchObject({ action: "teststdio_echo_ping", resources: ["*"] })
    expect(
      judge(policyFor({ mode: "full-access", user: [{ action: "teststdio_echo_ping", resource: "*", effect: "deny" }] }), mcpSubject).effect,
    ).toBe("deny")
    expect(
      judge(policyFor({ mode: "full-access", user: [{ action: "teststdio_*", resource: "*", effect: "deny" }] }), mcpSubject).effect,
    ).toBe("deny")
  })
})

// ── Status Probe ─────────────────────────────────────────────────────────────────────────────

describe("OpenCodeDriver.status", () => {
  test("probes version, cold-start settled models with variants/contextWindow, commands, skills, and limits", async () => {
    const fake = startFakeServer({
      coldModelResponses: [[], DEFAULT_MODELS, DEFAULT_MODELS],
      limits: {
        workspace: { id: "ws1", usageURL: "https://opencode.ai/usage" },
        go: {
          rolling: { percent: 42.4, limited: false, resetsAt: 1_800_000_000_000 },
          weekly: { percent: 15, limited: false, resetsAt: 1_800_500_000_000 },
          monthly: { percent: 100, limited: true, resetsAt: 1_801_000_000_000 },
        },
        budgets: [],
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const status = await driver.status()
    expect(status.installed).toBe(true)
    expect(status.version).toBe("2.5.1")
    expect(status.signedIn).toBe(true)
    expect(status.problem).toBeUndefined()
    expect(status.defaultModel).toBe("anthropic/claude-sonnet-4-6")
    expect(status.models).toEqual([
      {
        id: "anthropic/claude-sonnet-4-6",
        name: "Claude Sonnet 4.6 (Anthropic)",
        variants: ["low", "medium", "high"],
        contextWindow: 200_000,
      },
      {
        id: "openai/gpt-5",
        name: "GPT-5 (OpenAI)",
        variants: ["low", "high"],
        contextWindow: 400_000,
      },
    ])
    expect(status.commands).toEqual([
      { name: "review", description: "Review changes" },
      { name: "debug", description: "Debug skill", skill: true },
    ])
    expect(status.limits).toHaveLength(3)
    expect(status.limits?.[0]).toMatchObject({ id: "go_rolling", usedPercent: 42 })
    expect(fake.closedConnections).toBe(1)
  })

  test("reports sign-in problem when OpenCode has no connected models", async () => {
    const fake = startFakeServer({ models: [], defaultModel: null })
    const driver = new OpenCodeDriver(fake.runtime({ catalogTimeoutMs: 25 }))
    const status = await driver.status()
    expect(status.installed).toBe(true)
    expect(status.signedIn).toBe(false)
    expect(status.models).toEqual([])
    expect(status.problem).toBe(OPENCODE_SIGN_IN)
  })

  test("reports auth problem on 401 without leaking password", async () => {
    const fake = startFakeServer({ rejectAuth: true })
    const driver = new OpenCodeDriver(fake.runtime())
    const status = await driver.status()
    expect(status.installed).toBe(true)
    expect(status.problem).toContain("authentication")
    expect(status.problem).not.toContain(fake.password)
  })

  test("avoids expired default provider when a healthy provider exists and surfaces a clear warning", async () => {
    const fake = startFakeServer({
      defaultModel: DEFAULT_MODELS[1]!, // openai/gpt-5
      providers: [
        { id: "openai", name: "OpenAI", activation: "auto", package: "@ai-sdk/openai", integrationID: "openai" },
        { id: "anthropic", name: "Anthropic", activation: "enabled", package: "@ai-sdk/anthropic", integrationID: "anthropic" },
      ],
      integrations: [
        {
          id: "openai",
          name: "OpenAI",
          methods: [],
          connections: [{ type: "credential", id: "cred_openai", label: "OpenAI", method: "oauth" }],
        } as unknown as IntegrationInfo,
      ],
      credentials: [
        {
          id: "cred_openai",
          integrationID: "openai",
          label: "OpenAI",
          active: true,
          value: { type: "oauth", methodID: "oauth", access: "tok", refresh: "ref", expires: Date.now() - 60_000 },
        },
      ],
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const status = await driver.status()
    expect(status.signedIn).toBe(true)
    expect(status.defaultModel).toBe("anthropic/claude-sonnet-4-6")
    expect(status.warning).toContain("OpenAI")
    expect(status.warning).toContain("opencode auth login")
  })

  test("reports signedIn: false when all connected providers require re-authentication", async () => {
    const fake = startFakeServer({
      models: [DEFAULT_MODELS[1]!],
      defaultModel: DEFAULT_MODELS[1]!,
      providers: [{ id: "openai", name: "OpenAI", activation: "auto", package: "@ai-sdk/openai", integrationID: "openai" }],
      integrations: [
        {
          id: "openai",
          name: "OpenAI",
          methods: [],
          connections: [
            {
              type: "credential",
              id: "cred_openai",
              label: "OpenAI",
              method: "oauth",
              status: { status: "needs_auth", message: "Token expired" },
            },
          ],
        } as unknown as IntegrationInfo,
      ],
      credentials: [
        {
          id: "cred_openai",
          integrationID: "openai",
          label: "OpenAI",
          active: true,
          value: { type: "oauth", methodID: "oauth", access: "tok", refresh: "ref", expires: Date.now() - 60_000 },
        },
      ],
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const status = await driver.status()
    expect(status.signedIn).toBe(false)
    expect(status.models).toEqual([])
    expect(status.problem).toContain("opencode auth login")
  })

  test("treats provider as healthy when an active env connection exists despite expired OAuth credential", async () => {
    const fake = startFakeServer({
      defaultModel: DEFAULT_MODELS[1]!,
      providers: [{ id: "openai", name: "OpenAI", activation: "auto", package: "@ai-sdk/openai", integrationID: "openai" }],
      integrations: [
        {
          id: "openai",
          name: "OpenAI",
          methods: [],
          connections: [
            { type: "env", name: "OPENAI_API_KEY" },
            { type: "credential", id: "cred_openai", label: "OpenAI", method: "oauth" },
          ],
        } as unknown as IntegrationInfo,
      ],
      credentials: [
        {
          id: "cred_openai",
          integrationID: "openai",
          label: "OpenAI",
          active: true,
          value: { type: "oauth", methodID: "oauth", access: "tok", refresh: "", expires: Date.now() - 60_000 },
        },
      ],
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const status = await driver.status()
    expect(status.signedIn).toBe(true)
    expect(status.defaultModel).toBe("openai/gpt-5")
    expect(status.warning).toBeUndefined()
  })
})

// ── Streaming, Tools, Usage, Title, Steering, Attachments ────────────────────────────────────

describe("OpenCodeSession turns & streaming", () => {
  test("streams text, reasoning, tool calls, usage, title, attachments, and checkpoint", async () => {
    const fake = startFakeServer({
      onPrompt: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.execution.started", data: { sessionID: sid } })
        srv.sendEvent({ type: "session.step.started", data: { sessionID: sid, assistantMessageID: "msg_a1", agent: "build", model: { providerID: "anthropic", id: "claude-sonnet-4-6" }, started: Date.now() } })
        srv.sendEvent({ type: "session.reasoning.delta", data: { sessionID: sid, assistantMessageID: "msg_a1", ordinal: 0, delta: "Let me " } })
        srv.sendEvent({ type: "session.reasoning.delta", data: { sessionID: sid, assistantMessageID: "msg_a1", ordinal: 0, delta: "check." } })
        srv.sendEvent({ type: "session.reasoning.ended", data: { sessionID: sid, assistantMessageID: "msg_a1", ordinal: 0, text: "Let me check." } })
        srv.sendEvent({ type: "session.tool.input.started", data: { sessionID: sid, assistantMessageID: "msg_a1", id: "call_1", name: "shell" } })
        srv.sendEvent({ type: "session.tool.called", data: { sessionID: sid, assistantMessageID: "msg_a1", id: "call_1", input: { command: "ls -la" }, executed: true } })
        srv.sendEvent({ type: "session.tool.progress", data: { sessionID: sid, assistantMessageID: "msg_a1", id: "call_1", metadata: { output: "file.txt\n" } } })
        srv.sendEvent({
          type: "session.tool.success",
          data: {
            sessionID: sid,
            assistantMessageID: "msg_a1",
            id: "call_1",
            content: [{ type: "text", text: "file.txt" }],
            metadata: { exit: 0 },
            executed: true,
          },
        })
        srv.sendEvent({ type: "session.text.delta", data: { sessionID: sid, assistantMessageID: "msg_a1", ordinal: 0, delta: "Hello " } })
        srv.sendEvent({ type: "session.text.ended", data: { sessionID: sid, assistantMessageID: "msg_a1", ordinal: 0, text: "Hello world!" } })
        srv.sendEvent({
          type: "session.step.ended",
          data: {
            sessionID: sid,
            assistantMessageID: "msg_a1",
            finish: "stop",
            cost: 0.012,
            tokens: { input: 100, output: 50, reasoning: 20, cache: { read: 10, write: 5 } },
          },
        })
        srv.sendEvent({ type: "session.renamed", data: { sessionID: sid, title: "List files" } })
        srv.sendEvent({ type: "session.execution.succeeded", data: { sessionID: sid } })
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, events } = createTestHost()
    const session = driver.start(
      {
        directory: "/project",
        model: "anthropic/claude-sonnet-4-6",
        variant: "high",
        agent: "build",
        access: "project",
        mcpServers: SAMPLE_MCP_SERVERS,
      },
      host,
    )

    await session.prompt({
      id: "p1",
      text: "Check files",
      files: [{ path: "/project/shot.png", mime: "image/png", name: "shot.png" }],
    })
    await waitFor(() => events.some((event) => event.type === "turn.completed"))

    expect(session.nativeId).toBe("ses_1")
    expect(fake.connects[0]?.mcpServers).toEqual(SAMPLE_MCP_SERVERS)
    const promptReq = fake.requests.find((req) => req.method === "POST" && req.path === "/api/session/ses_1/prompt")
    expect(promptReq?.body).toMatchObject({
      id: "p1",
      text: "Check files",
      files: [{ uri: "file:///project/shot.png", name: "shot.png" }],
    })

    expect(events.find((e) => e.type === "reasoning.done")).toMatchObject({ text: "Let me check." })
    expect(events.find((e) => e.type === "tool.started")).toMatchObject({ call: { id: "call_1", name: "bash" } })
    expect(events.find((e) => e.type === "tool.done")).toMatchObject({ id: "call_1", output: "file.txt", metadata: { exit: 0 } })
    expect(events.find((e) => e.type === "text.done")).toMatchObject({ text: "Hello world!" })
    expect(events.find((e) => e.type === "usage")).toMatchObject({
      cost: 0.012,
      contextWindow: 200_000,
      context: { input: 100, output: 50, reasoning: 20, cache: { read: 10, write: 5 } },
    })
    expect(events.find((e) => e.type === "title")).toEqual({ type: "title", title: "List files" })
    expect(events.find((e) => e.type === "turn.completed")).toEqual({
      type: "turn.completed",
      outcome: "succeeded",
      checkpoint: "msg_a1",
    })

    await session.close()
    expect(fake.closedConnections).toBe(1)
  })

  test("steers running turn and handles inbox delivered/cancelled", async () => {
    const fake = startFakeServer({
      onPrompt: (sid, body, srv) => {
        if (body.id === "p1") {
          srv.sendEvent({ type: "session.execution.started", data: { sessionID: sid } })
        } else if (body.id === "p2") {
          srv.sendEvent({ type: "session.inbox.delivered", data: { sessionID: sid, inboxID: "p2" } })
        } else if (body.id === "p3") {
          srv.sendEvent({ type: "session.inbox.cancelled", data: { sessionID: sid, inboxID: "p3" } })
          srv.sendEvent({ type: "session.execution.succeeded", data: { sessionID: sid } })
        }
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "first", files: [] })
    await session.prompt({ id: "p2", text: "steer ok", files: [] })
    await session.prompt({ id: "p3", text: "steer cancel", files: [] })
    await waitFor(() => events.some((e) => e.type === "turn.completed"))

    const steerReqs = fake.requests.filter((r) => r.path.endsWith("/prompt") && (r.body as { delivery?: string })?.delivery === "steer")
    expect(steerReqs).toHaveLength(2)
    expect(events).toContainEqual({ type: "prompt.delivered", promptId: "p2" })
    expect(events).toContainEqual({ type: "prompt.dropped", promptId: "p3" })
    await session.close()
  })
})

// ── Permissions & Questions ──────────────────────────────────────────────────────────────────

describe("OpenCodeSession permissions & questions", () => {
  test("asks Mi for permissions and replies strictly with once or reject (never always)", async () => {
    let allowNext = true
    const fake = startFakeServer({
      onPrompt: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.execution.started", data: { sessionID: sid } })
        srv.sendEvent({ type: "session.tool.input.started", data: { sessionID: sid, assistantMessageID: "m1", id: "t1", name: "shell" } })
        srv.sendEvent({ type: "session.tool.called", data: { sessionID: sid, assistantMessageID: "m1", id: "t1", input: { command: "echo ok" }, executed: false } })
        srv.sendEvent({
          type: "permission.asked",
          data: { id: "per_allow", sessionID: sid, action: "shell", resources: ["echo ok"], source: { type: "tool", messageID: "m1", id: "t1" } },
        })
        srv.sendEvent({
          type: "permission.asked",
          data: { id: "per_deny", sessionID: sid, action: "edit", resources: ["secret.env"] },
        })
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, permissionCalls } = createTestHost({
      onPermission: async () => {
        if (allowNext) {
          allowNext = false
          return { allow: true }
        }
        return { allow: false, message: "Blocked by rule" }
      },
    })
    const session = driver.start({ directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "run", files: [] })
    await waitFor(() => fake.requests.filter((r) => r.path.includes("/permission/")).length === 2)

    // Session creation enforces ask-all rules so OpenCode never auto-approves.
    const createReq = fake.requests.find((r) => r.method === "POST" && r.path === "/api/session")
    expect((createReq?.body as { permissions?: unknown[] })?.permissions).toContainEqual({ action: "*", resource: "*", effect: "ask" })

    const allowReply = fake.requests.find((r) => r.path.endsWith("/permission/per_allow/reply"))
    const denyReply = fake.requests.find((r) => r.path.endsWith("/permission/per_deny/reply"))
    expect(allowReply?.body).toEqual({ decision: "once" })
    expect(denyReply?.body).toEqual({ decision: "reject", message: "Blocked by rule" })
    expect(permissionCalls[0]).toMatchObject({ id: "t1", name: "bash", input: { command: "echo ok" } })
    expect(permissionCalls[1]).toMatchObject({ name: "edit", input: { path: "secret.env" } })
    await session.close()
  })

  test("handles form.created answers and dismissal via form reply / cancel", async () => {
    let answerForm = true
    const form: FormInfo = {
      id: "frm_1",
      sessionID: "ses_1",
      title: "Choose target",
      fields: [{ type: "string", key: "env", title: "Environment", required: true }],
    }
    const fake = startFakeServer({
      onPrompt: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.execution.started", data: { sessionID: sid } })
        srv.sendEvent({ type: "form.created", data: { form: { ...form, id: "frm_answer", sessionID: sid } } })
        srv.sendEvent({ type: "form.created", data: { form: { ...form, id: "frm_dismiss", sessionID: sid } } })
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, forms } = createTestHost({
      onQuestion: async () => {
        if (answerForm) {
          answerForm = false
          return { env: "staging", tags: ["a", "b"] }
        }
        return undefined
      },
    })
    const session = driver.start({ directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "deploy", files: [] })
    await waitFor(
      () =>
        fake.requests.some((r) => r.path.endsWith("/form/frm_answer/reply")) &&
        fake.requests.some((r) => r.method === "DELETE" && r.path.endsWith("/form/frm_dismiss")),
    )

    expect(forms).toHaveLength(2)
    const replyReq = fake.requests.find((r) => r.path.endsWith("/form/frm_answer/reply"))
    expect(replyReq?.body).toEqual({ answer: { env: "staging", tags: ["a", "b"] } })
    await session.close()
  })

  test("aborts pending permission when interrupted", async () => {
    let permissionAborted = false
    const fake = startFakeServer({
      onPrompt: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.execution.started", data: { sessionID: sid } })
        srv.sendEvent({ type: "permission.asked", data: { id: "per_hang", sessionID: sid, action: "shell", resources: ["sleep 10"] } })
      },
      onInterrupt: (sid, srv) => {
        srv.sendEvent({ type: "session.execution.interrupted", data: { sessionID: sid, reason: "user" } })
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, events } = createTestHost({
      onPermission: (_call, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            permissionAborted = true
            resolve({ allow: false, message: "aborted" })
          })
        }),
    })
    const session = driver.start({ directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "hang", files: [] })
    await waitFor(() => fake.requests.some((r) => r.path.endsWith("/prompt")))
    await Bun.sleep(20)
    await session.interrupt()
    await waitFor(() => events.some((e) => e.type === "turn.completed"))

    expect(permissionAborted).toBe(true)
    expect(events.find((e) => e.type === "turn.completed")).toEqual({ type: "turn.completed", outcome: "interrupted" })
    await session.close()
  })

  test("fails turn on clean SSE EOF mid-turn instead of hanging", async () => {
    const fake = startFakeServer({
      onPrompt: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.execution.started", data: { sessionID: sid } })
        setTimeout(() => srv.closeSse(), 15)
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "stream drop", files: [] })
    await waitFor(() => events.some((e) => e.type === "turn.completed"))

    expect(events.find((e) => e.type === "turn.completed")).toEqual({
      type: "turn.completed",
      outcome: "failed",
      error: { type: "harness", message: "OpenCode event stream closed" },
    })
    await session.close()
  })

  test("emits tool.done with Interrupted for unfinished tools when interrupted", async () => {
    const fake = startFakeServer({
      onPrompt: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.execution.started", data: { sessionID: sid } })
        srv.sendEvent({ type: "session.tool.input.started", data: { sessionID: sid, assistantMessageID: "m1", id: "t_open", name: "shell" } })
        srv.sendEvent({ type: "session.tool.called", data: { sessionID: sid, assistantMessageID: "m1", id: "t_open", input: { command: "sleep 30" }, executed: true } })
      },
      onInterrupt: (sid, srv) => {
        srv.sendEvent({ type: "session.execution.interrupted", data: { sessionID: sid, reason: "user" } })
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "long tool", files: [] })
    await waitFor(() => events.some((e) => e.type === "tool.started" && e.call.id === "t_open"))
    await session.interrupt()
    await waitFor(() => events.some((e) => e.type === "turn.completed"))

    const toolDoneIdx = events.findIndex((e) => e.type === "tool.done" && e.id === "t_open")
    const turnDoneIdx = events.findIndex((e) => e.type === "turn.completed")
    expect(toolDoneIdx).toBeGreaterThan(-1)
    expect(toolDoneIdx).toBeLessThan(turnDoneIdx)
    expect(events[toolDoneIdx]).toEqual({ type: "tool.done", id: "t_open", output: "", error: "Interrupted" })
    await session.close()
  })
})

// ── Agents, Configure, Compact, Rewind, Fork, Native History, Subagents ──────────────────────

describe("OpenCodeSession configuration, lifecycle, and native history", () => {
  test("supports plan/build agent switching, model/variant configuration, and customAgent instructions", async () => {
    const fake = startFakeServer({
      onPrompt: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.execution.succeeded", data: { sessionID: sid } })
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, events } = createTestHost()
    const session = driver.start(
      {
        directory: "/project",
        model: "anthropic/claude-sonnet-4-6",
        agent: "plan",
        access: "project",
        customAgent: SAMPLE_USER_AGENT,
      },
      host,
    )

    await session.prompt({ id: "p1", text: "plan it", files: [] })
    await waitFor(() => events.some((e) => e.type === "turn.completed"))

    const createReq = fake.requests.find((r) => r.method === "POST" && r.path === "/api/session")
    expect((createReq?.body as { agent?: string })?.agent).toBe("plan")
    expect((createReq?.body as { permissions?: unknown[] })?.permissions).toContainEqual({ action: "edit", resource: "*", effect: "deny" })

    const instrReq = fake.requests.find((r) => r.method === "PUT" && r.path === "/api/experimental/session/ses_1/instructions/entries/mi-agent")
    expect(instrReq?.body).toEqual({ value: "Review." })

    await session.configure({ agent: "build", model: "openai/gpt-5", variant: "high" })
    const switchAgentReq = fake.requests.find((r) => r.method === "POST" && r.path === "/api/session/ses_1/agent")
    const patchPermReq = fake.requests.find((r) => r.method === "PATCH" && r.path === "/api/session/ses_1")
    const switchModelReq = fake.requests.find((r) => r.method === "POST" && r.path === "/api/session/ses_1/model")
    expect(switchAgentReq?.body).toEqual({ agent: "build" })
    expect((patchPermReq?.body as { permissions?: Array<{ action: string; effect: string }> })?.permissions).not.toContainEqual({
      action: "edit",
      resource: "*",
      effect: "deny",
    })
    expect(switchModelReq?.body).toEqual({ model: { providerID: "openai", id: "gpt-5", variant: "high" } })
    await session.close()
  })

  test("falls back gracefully with warning when OpenCode plan agent is disabled", async () => {
    const fake = startFakeServer({ disablePlanAgent: true })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "plan", access: "project" }, host)

    await session.prompt({ id: "p1", text: "plan", files: [] })
    expect(events.filter((e) => e.type === "notice" && e.level === "warning" && e.text.includes("plan"))).toHaveLength(1)
    expect(session.planFallback).toBe(true)
    expect(session.nativeId).toBe("ses_1")
    await session.close()
  })

  test("proactively detects disabled plan agent from agent.list and emits fallback notice once", async () => {
    const fake = startFakeServer({
      agents: [{ id: "build" }, { id: "explore" }],
      onPrompt: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.execution.succeeded", data: { sessionID: sid } })
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "plan", access: "project" }, host)

    await session.prompt({ id: "p1", text: "plan 1", files: [] })
    await waitFor(() => events.some((e) => e.type === "turn.completed"))

    const createReq = fake.requests.find((r) => r.method === "POST" && r.path === "/api/session")
    expect((createReq?.body as { agent?: string })?.agent).toBe("build")
    expect(session.planFallback).toBe(true)

    await session.configure({ agent: "build" })
    expect(session.planFallback).toBe(false)
    await session.configure({ agent: "plan" })
    expect(session.planFallback).toBe(true)
    expect(events.filter((e) => e.type === "notice" && e.level === "warning" && e.text.includes("plan"))).toHaveLength(1)
    await session.close()
  })

  test("recovers cleanly when switchAgent('plan') succeeds silently and prompt emits async Agent not found: 'plan'", async () => {
    const fake = startFakeServer({
      asyncPlanNotFound: true,
      onPrompt: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.execution.started", data: { sessionID: sid } })
        srv.sendEvent({ type: "session.text.ended", data: { sessionID: sid, assistantMessageID: "m1", ordinal: 0, text: "Planned safely." } })
        srv.sendEvent({ type: "session.execution.succeeded", data: { sessionID: sid } })
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "start", files: [] })
    await waitFor(() => events.filter((e) => e.type === "turn.completed").length === 1)

    await session.configure({ agent: "plan" })
    await session.prompt({ id: "p2", text: "plan carefully", files: [] })
    await waitFor(() => events.filter((e) => e.type === "turn.completed").length === 2)

    expect(events.filter((e) => e.type === "turn.completed").at(-1)).toMatchObject({ outcome: "succeeded" })
    expect(events.filter((e) => e.type === "notice" && e.level === "warning" && e.text.includes("plan"))).toHaveLength(1)
    expect(session.planFallback).toBe(true)
    const switchReqs = fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/agent")).map((r) => (r.body as { agent?: string })?.agent)
    expect(switchReqs).toEqual(["plan", "build"])
    await session.close()
  })

  test("enforces read-only permissions (denying both edit and mutating shell) in full-access when OpenCode plan agent is disabled", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "mi-oc-plan-"))
    const project = path.join(tmp, "proj")
    const fake = startFakeServer({
      agents: [{ id: "build" }],
      onPrompt: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.execution.started", data: { sessionID: sid } })
        srv.sendEvent({ type: "permission.asked", data: { id: "per_edit", sessionID: sid, action: "edit", resources: ["src/a.ts"] } })
        srv.sendEvent({ type: "permission.asked", data: { id: "per_rm", sessionID: sid, action: "shell", resources: ["rm -rf dist"] } })
        srv.sendEvent({ type: "permission.asked", data: { id: "per_diff", sessionID: sid, action: "shell", resources: ["git diff"] } })
        srv.sendEvent({ type: "permission.asked", data: { id: "per_read", sessionID: sid, action: "read", resources: ["src/a.ts"] } })
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const core = new Core({ dataDir: tmp, configFile: path.join(tmp, "config.json"), log: () => {}, drivers: [driver], flushMs: 0 })
    try {
      const info = core.create({ directory: project, harness: "opencode", model: "anthropic/claude-sonnet-4-6", agent: "plan", mode: "full-access" })
      await core.prompt(info.id, { id: "p1", text: "review", files: [], delivery: "steer" })
      await waitFor(() => fake.requests.filter((r) => r.path.includes("/permission/")).length === 4)

      const replyFor = (id: string) => fake.requests.find((r) => r.path.endsWith(`/permission/${id}/reply`))?.body
      expect(replyFor("per_edit")).toMatchObject({ decision: "reject" })
      expect(replyFor("per_rm")).toMatchObject({ decision: "reject" })
      expect(replyFor("per_diff")).toEqual({ decision: "once" })
      expect(replyFor("per_read")).toEqual({ decision: "once" })
    } finally {
      await core.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("compacts a session and reports compaction lifecycle", async () => {
    const fake = startFakeServer({
      onCompact: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.compaction.started", data: { sessionID: sid, reason: "manual" } })
        srv.sendEvent({ type: "session.compaction.ended", data: { sessionID: sid, reason: "manual", text: "Summary of work" } })
        srv.sendEvent({ type: "session.execution.succeeded", data: { sessionID: sid } })
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "build", access: "project" }, host)

    await session.compact("cmp_1")
    await waitFor(() => events.some((e) => e.type === "turn.completed"))

    const compactions = events.filter((e) => e.type === "compaction")
    expect(compactions).toEqual([
      { type: "compaction", status: "started" },
      { type: "compaction", status: "completed", summary: "Summary of work", auto: false },
    ])
    await session.close()
  })

  test("resumes with resumeAt rewind, forks at boundary, and reads/lists native sessions", async () => {
    const existing = makeSessionInfo("ses_old", "/project", { title: "Existing thread" })
    const history: SessionMessageInfo[] = [
      { id: "m1", type: "user", time: { created: 1000 }, text: "Hi" },
      {
        id: "m2",
        type: "assistant",
        time: { created: 2000 },
        agent: "build",
        model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
        content: [
          { type: "reasoning", text: "Thinking" },
          {
            type: "tool",
            id: "tc1",
            name: "shell",
            state: { status: "completed", input: { command: "pwd" }, content: [{ type: "text", text: "/project" }] },
            time: { created: 2001 },
          },
          { type: "text", text: "Hello!" },
        ],
      },
      { id: "m3", type: "user", time: { created: 3000 }, text: "Second turn" },
    ]
    const fake = startFakeServer({
      sessions: [existing],
      messages: { ses_old: history },
    })
    const driver = new OpenCodeDriver(fake.runtime())

    // listNative
    const listed = await driver.listNative({ directory: "/project", limit: 10 })
    expect(listed).toEqual([
      { id: "ses_old", title: "Existing thread", directory: "/project", updated: 1_700_000_010_000, created: 1_700_000_000_000 },
    ])

    // readNative
    const read = await driver.readNative({ directory: "/project", id: "ses_old" })
    expect(read).toHaveLength(3)
    expect(read[0]).toEqual({ id: "m1", role: "user", time: 1000, text: "Hi" })
    expect(read[1]).toMatchObject({
      id: "m2",
      role: "assistant",
      text: "Hello!",
      reasoning: "Thinking",
      model: "anthropic/claude-sonnet-4-6",
      tools: [{ id: "tc1", name: "bash", input: { command: "pwd" }, output: "/project" }],
    })

    // fork upTo m2 -> passes exclusive `before: "m3"`
    const forkedId = await driver.fork({ directory: "/project", id: "ses_old", upTo: "m2" })
    expect(forkedId).toBe("ses_old_fork")
    const forkReq = fake.requests.find((r) => r.method === "POST" && r.path === "/api/session/ses_old/fork")
    expect(forkReq?.body).toEqual({ before: "m3" })

    // resume with resumeAt m2 -> stages & commits revert at exclusive `messageID: "m3"`
    const { host } = createTestHost()
    const session = driver.start(
      { directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "build", access: "project", resume: "ses_old", resumeAt: "m2" },
      host,
    )
    await session.prompt({ id: "p_after", text: "continue", files: [] })
    const stageReq = fake.requests.find((r) => r.method === "POST" && r.path === "/api/session/ses_old/revert/stage")
    const commitReq = fake.requests.find((r) => r.method === "POST" && r.path === "/api/session/ses_old/revert/commit")
    expect(stageReq?.body).toEqual({ messageID: "m3", files: false })
    expect(commitReq).toBeDefined()
    await session.close()
  })

  test("mirrors native subagent sessions and supports stopSubagent", async () => {
    const fake = startFakeServer({
      onPrompt: (sid, _body, srv) => {
        srv.sendEvent({ type: "session.execution.started", data: { sessionID: sid } })
        srv.sendEvent({ type: "session.tool.input.started", data: { sessionID: sid, assistantMessageID: "m1", id: "sub_call", name: "subagent" } })
        srv.sendEvent({ type: "session.tool.called", data: { sessionID: sid, assistantMessageID: "m1", id: "sub_call", input: { agent: "explore", description: "Search repo" }, executed: true } })
        srv.sendEvent({ type: "session.created", data: { sessionID: "ses_child", parentID: sid, projectID: "p", location: { directory: "/project" }, slug: "c", agent: "explore", title: "Search repo", version: "2.5.1" } })
        srv.sendEvent({ type: "session.created", data: { sessionID: "ses_grandchild", parentID: "ses_child", projectID: "p", location: { directory: "/project" }, slug: "gc", agent: "explore", title: "Nested search", version: "2.5.1" } })
        srv.sendEvent({ type: "session.tool.progress", data: { sessionID: sid, assistantMessageID: "m1", id: "sub_call", metadata: { sessionID: "ses_child" } } })
        srv.sendEvent({ type: "session.text.delta", data: { sessionID: "ses_child", assistantMessageID: "cm1", ordinal: 0, delta: "Found it" } })
        srv.sendEvent({ type: "session.text.delta", data: { sessionID: "ses_grandchild", assistantMessageID: "gcm1", ordinal: 0, delta: "Nested hit" } })
      },
      onInterrupt: (sid, srv) => {
        srv.sendEvent({ type: "session.execution.interrupted", data: { sessionID: sid, reason: "user" } })
      },
    })
    const driver = new OpenCodeDriver(fake.runtime())
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/project", model: "anthropic/claude-sonnet-4-6", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "explore", files: [] })
    await waitFor(() => events.some((e) => e.type === "subagent.event" && e.id === "ses_grandchild"))
    expect(events.some((e) => e.type === "subagent.started" && e.id === "ses_child")).toBe(true)
    expect(events.some((e) => e.type === "subagent.started" && e.id === "ses_grandchild" && e.parentId === "ses_child")).toBe(true)
    expect(events.some((e) => e.type === "subagent.updated" && e.id === "ses_child" && e.toolCallId === "sub_call")).toBe(true)

    await session.stopSubagent?.("ses_child")
    await waitFor(() => events.some((e) => e.type === "subagent.done" && e.id === "ses_child"))
    expect(events.find((e) => e.type === "subagent.done")).toEqual({
      type: "subagent.done",
      id: "ses_child",
      outcome: "interrupted",
    })
    await session.close()
  })
})
