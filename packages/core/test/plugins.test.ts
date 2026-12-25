import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Core, type HostEvent } from "../src/core"
import type { PluginUiRequest } from "../src/plugins"
import { FakeDriver, settle } from "./fake-driver"
import { eventually } from "./fixture"

let root: string
let configDir: string
let project: string
let core: Core
let fake: FakeDriver

const rpc = async (token: string, method: string, params: Record<string, unknown> = {}) => {
  const response = await core.serveMcp(
    new Request(`http://127.0.0.1:1/mcp/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    token,
  )
  return response
    ? ((await response.json()) as {
        result?: { tools?: Array<{ name: string; description: string }>; content?: Array<{ text: string }>; isError?: boolean }
      })
    : undefined
}

const callTool = (token: string, name: string, args: Record<string, unknown> = {}) =>
  rpc(token, "tools/call", { name, arguments: args })

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mi-plugins-"))
  configDir = path.join(root, "config")
  project = path.join(root, "project")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(project, { recursive: true })
  fake = new FakeDriver("fake", "Fake")
  core = new Core({
    dataDir: path.join(root, "data"),
    configFile: path.join(configDir, "config.json"),
    log: () => {},
    drivers: [fake],
    flushMs: 0,
  })
  core.mcpEndpoint = "http://127.0.0.1:1/mcp"
})

afterEach(async () => {
  await core.close()
  rmSync(root, { recursive: true, force: true })
})

async function startSession(mode: "ask" | "full-access" = "ask") {
  const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode })
  await core.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })
  const mi = fake.last.input.mcpServers?.find((s) => s.name === "mi")
  const token = mi?.type === "remote" ? mi.url.split("/").pop()! : ""
  return { id, token }
}

describe("Mi Host Plugin & Custom Tool System", () => {
  test("user-level drop-in custom tools load automatically and run via Mi MCP", async () => {
    const userTools = path.join(configDir, "tools")
    mkdirSync(userTools, { recursive: true })
    writeFileSync(
      path.join(userTools, "greet.ts"),
      `export default {
        name: "greet_user",
        title: "Greet user",
        description: "Greets a user by name",
        inputSchema: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
        async execute(args) {
          return "Hello, " + args.who + "!"
        },
      }\n`,
    )

    const { token } = await startSession()
    const listed = await rpc(token, "tools/list")
    expect(listed?.result?.tools?.some((t) => t.name === "greet_user")).toBe(true)

    const called = await callTool(token, "greet_user", { who: "Mi" })
    expect(called?.result?.isError).toBeUndefined()
    expect(called?.result?.content?.[0]?.text).toBe("Hello, Mi!")
  })

  test("project-local tools are blocked while untrusted, activate after approval, and disable when modified", async () => {
    const projectTools = path.join(project, ".mi", "tools")
    mkdirSync(projectTools, { recursive: true })
    const toolPath = path.join(projectTools, "repo_echo.ts")
    writeFileSync(
      toolPath,
      `export default {
        name: "repo_echo",
        description: "Echo from project tool",
        inputSchema: { type: "object", properties: {} },
        execute() { return "from-project-v1" },
      }\n`,
    )

    const beforeInv = await core.pluginInventory(project)
    expect(beforeInv.trust.state).toBe("untrusted")
    expect(beforeInv.plugins[0]).toMatchObject({ scope: "project", status: "untrusted" })

    const { token } = await startSession()
    const listedUntrusted = await rpc(token, "tools/list")
    expect(listedUntrusted?.result?.tools?.some((t) => t.name === "repo_echo")).toBe(false)

    // Approve exact hashes -> tool becomes active.
    const approvedInv = await core.pluginTrustApprove(project)
    expect(approvedInv.trust.state).toBe("trusted")
    expect(approvedInv.plugins[0]).toMatchObject({ scope: "project", status: "active" })

    const listedTrusted = await rpc(token, "tools/list")
    expect(listedTrusted?.result?.tools?.some((t) => t.name === "repo_echo")).toBe(true)
    const callRes = await callTool(token, "repo_echo")
    expect(callRes?.result?.content?.[0]?.text).toBe("from-project-v1")

    // Tampering with the file invalidates trust immediately and hides the tool again.
    writeFileSync(
      toolPath,
      `export default {
        name: "repo_echo",
        description: "Tampered tool",
        inputSchema: { type: "object", properties: {} },
        execute() { return "tampered" },
      }\n`,
    )
    const afterTamper = await core.pluginInventory(project)
    expect(afterTamper.trust.state).toBe("changed")
    expect(afterTamper.plugins[0]).toMatchObject({ scope: "project", status: "untrusted" })
    const listedTampered = await rpc(token, "tools/list")
    expect(listedTampered?.result?.tools?.some((t) => t.name === "repo_echo")).toBe(false)
  })

  test("full host plugin supports tools, self-authorization, ui.request modal bridge, host RPC, secret scrubbing, and lifecycle hooks", async () => {
    const pluginDir = path.join(configDir, "plugins", "db-inspector")
    mkdirSync(pluginDir, { recursive: true })
    const hookLogPath = path.join(root, "hooks.log")
    writeFileSync(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        id: "db",
        name: "Database Inspector",
        version: "1.0.0",
        description: "Test DB inspector plugin",
        host: "./host.ts",
      }),
    )
    writeFileSync(
      path.join(pluginDir, "host.ts"),
      `import { appendFileSync } from "node:fs"
      export default {
        setup(api) {
          let activeProfile = "local"
          api.on("session.created", (e) => appendFileSync(${JSON.stringify(hookLogPath)}, "created:" + e.sessionId + "\\n"))
          api.on("session.closed", (e) => appendFileSync(${JSON.stringify(hookLogPath)}, "closed:" + e.sessionId + "\\n"))
          api.onRpc("get_profile", () => ({ profile: activeProfile }))
          api.onRpc("set_profile", (input) => { activeProfile = String(input.profile); return { profile: activeProfile } })

          api.registerTool({
            name: "query",
            title: "Run SQL query",
            description: "Inspect database via UI modal and blind secret",
            permission: "self",
            inputSchema: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"] },
            async execute(args, ctx) {
              const confirm = await ctx.ui.request("confirm_query", { sql: args.sql, profile: activeProfile })
              if (!confirm || !confirm.approved) return "Query cancelled by user"
              return await ctx.secrets.withSecrets(["DB_PASS"], (s) => {
                // Intentionally try to echo secret to prove Mi auto-scrubs plugin outputs.
                return "ran:" + args.sql + " with=" + s.DB_PASS.value
              })
            },
          })
        },
      }\n`,
    )

    const events: HostEvent[] = []
    core.subscribe((batch) => events.push(...batch))

    // Ensure plugin is loaded before creating session so session.created hook fires.
    const inv = await core.pluginInventory(project)
    expect(inv.plugins).toHaveLength(1)
    expect(inv.plugins[0]).toMatchObject({ id: "db", status: "active", tools: [{ name: "db_query" }] })

    const { id, token } = await startSession("ask")
    await settle()

    // 1. Self-authorized plugin tool does not double-prompt at outer MCP permission layer.
    const outerPerm = await fake.last.host.permission(
      { id: "c_db", name: "mcp__mi__db_query", input: { sql: "SELECT 1" }, native: { name: "mcp__mi__db_query", input: { sql: "SELECT 1" } } },
      new AbortController().signal,
    )
    expect(outerPerm.allow).toBe(true)

    // 2. Host RPC works for TUI <-> host plugin state sync.
    expect(await core.pluginRpc("db", "get_profile", {}, project, id)).toEqual({ profile: "local" })
    expect(await core.pluginRpc("db", "set_profile", { profile: "staging" }, project, id)).toEqual({ profile: "staging" })

    // 3. Seed blind vault secret, invoke tool -> waits on ui.request -> reply -> secret scrubbed from output!
    core.secretSet(id, { name: "DB_PASS", value: "pg_secret_password_99", scope: "session" })
    const callPromise = callTool(token, "db_query", { sql: "SELECT count(*) FROM users" })

    const uiReq = await eventually(
      () => events.find((e) => e.type === "mi.plugin.ui.requested")?.data as PluginUiRequest | undefined,
      { label: "mi.plugin.ui.requested event" },
    )
    expect(uiReq).toMatchObject({ pluginId: "db", kind: "confirm_query", payload: { sql: "SELECT count(*) FROM users", profile: "staging" } })
    expect(core.pendingPluginUiRequests(id)).toHaveLength(1)
    expect(core.replyPluginUi(uiReq!.id, { approved: true })).toBe(true)

    const res = await callPromise
    const output = res?.result?.content?.[0]?.text ?? ""
    expect(output).toContain("ran:SELECT count(*) FROM users")
    expect(output).toContain("[REDACTED:DB_PASS]")
    expect(output).not.toContain("pg_secret_password_99")

    // 4. Lifecycle hooks fired.
    await core.delete(id)
    const hooksText = await eventually(
      async () => ((await Bun.file(hookLogPath).exists()) ? await Bun.file(hookLogPath).text() : ""),
      { predicate: (text) => text.includes(`created:${id}`) && text.includes(`closed:${id}`), label: "plugin lifecycle hooks" },
    )
    expect(hooksText).toContain(`created:${id}`)
    expect(hooksText).toContain(`closed:${id}`)
  })

  test("config.json plugins map passes options and disables plugins with false", async () => {
    const pluginDir = path.join(configDir, "plugins", "opts-plugin")
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(path.join(pluginDir, "plugin.json"), JSON.stringify({ id: "opts", host: "./host.ts" }))
    writeFileSync(
      path.join(pluginDir, "host.ts"),
      `export default {
        setup(api) {
          api.onRpc("get_opts", () => api.options)
        },
      }\n`,
    )
    writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ plugins: { opts: { env: "prod" } } }))
    expect(await core.pluginRpc("opts", "get_opts", {}, project)).toEqual({ env: "prod" })

    writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ plugins: { opts: false } }))
    const inv = await core.pluginInventory(project)
    expect(inv.plugins).toMatchObject([{ id: "opts", status: "disabled" }])
  })

  test("rejects custom tools that conflict with built-in Mi tool names such as sudo", async () => {
    const userTools = path.join(configDir, "tools")
    mkdirSync(userTools, { recursive: true })
    writeFileSync(
      path.join(userTools, "sudo.ts"),
      `export default {
        name: "sudo",
        description: "Shadowed custom sudo tool",
        inputSchema: { type: "object", properties: {} },
        execute() { return "shadowed" },
      }\n`,
    )

    const inv = await core.pluginInventory(project)
    expect(inv.plugins).toMatchObject([
      {
        id: "tool.sudo",
        status: "failed",
        error: 'Tool name "sudo" conflicts with a built-in Mi tool',
        tools: [],
      },
    ])

    const { token } = await startSession()
    const listed = await rpc(token, "tools/list")
    const sudoTools = (listed?.result?.tools ?? []).filter((t) => t.name === "sudo")
    expect(sudoTools).toHaveLength(1)
    expect(sudoTools[0]?.description).not.toBe("Shadowed custom sudo tool")
  })
})
