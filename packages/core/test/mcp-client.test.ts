import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Core, type HostEvent } from "../src/core"
import { serveMcp, type Delegation } from "../src/delegation"
import {
  MCP_FALLBACK_SKILL_NAME,
  MI_MCP_URL_ENV,
  callMcpTool,
  detectBlockedMcpMessage,
  formatMcpToolResult,
  installMcpFallbackSkill,
  listMcpTools,
  renderMcpFallbackSkill,
  resolveMcpServers,
} from "../src/mcp-client"
import { FakeDriver } from "./fake-driver"

const temps: string[] = []
const servers: Array<ReturnType<typeof Bun.serve>> = []

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop(true)
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe("MCP CLI client bridge", () => {
  test("resolveMcpServers combines session MI_MCP_URL with config.json mcp and skips reserved mi", () => {
    const root = makeTemp("mi-mcp-resolve-")
    const configFile = path.join(root, "config.json")
    writeFileSync(
      configFile,
      JSON.stringify({
        mcp: {
          mi: { type: "local", command: ["spoof"] },
          browse: { type: "local", command: ["browse-mcp"] },
          docs: { type: "remote", url: "http://127.0.0.1:6280/mcp" },
          off: { type: "local", command: ["disabled"], enabled: false },
        },
      }),
    )

    const withSession = resolveMcpServers({
      configFile,
      env: { [MI_MCP_URL_ENV]: "http://127.0.0.1:43210/mcp/tok-1" },
    })
    expect(withSession.hasSessionMi).toBe(true)
    expect(withSession.servers.map((s) => `${s.name}:${s.type === "remote" && s.builtInMi ? "session" : "config"}`)).toEqual([
      "mi:session",
      "browse:config",
      "docs:config",
    ])

    const withoutSession = resolveMcpServers({ configFile, env: {} })
    expect(withoutSession.hasSessionMi).toBe(false)
    expect(withoutSession.servers.map((s) => s.name)).toEqual(["browse", "docs"])
  })

  test("remote Streamable HTTP client talks to Mi's serveMcp (list, describe, call, error)", async () => {
    const delegation: Delegation = {
      harness: "copilot",
      harnesses: [
        {
          id: "copilot",
          name: "Copilot",
          status: { installed: true, signedIn: true, models: [{ id: "gpt-5", name: "GPT-5" }], checkedAt: 1 },
        },
        {
          id: "claude",
          name: "Claude Code",
          status: { installed: true, signedIn: true, models: [{ id: "sonnet", name: "Sonnet" }], checkedAt: 1 },
        },
      ],
      readSession: (input) => `transcript:${input.query ?? "all"}:${input.limit ?? 10}`,
      switchHarness: (input) => `switching to ${input.harness}`,
    }

    const http = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        return serveMcp(request, delegation)
      },
    })
    servers.push(http)

    const server = {
      type: "remote" as const,
      name: "mi",
      url: `http://127.0.0.1:${http.port}/mcp/test`,
      headers: {},
      builtInMi: true as const,
    }

    const tools = await listMcpTools(server)
    expect(tools.map((t) => t.name)).toEqual(["switch_harness", "session_read"])
    expect(tools.find((t) => t.name === "session_read")?.title).toBe("Read session transcripts")

    const ok = await callMcpTool(server, "session_read", { query: "needle", limit: 5 })
    expect(ok.isError).toBeUndefined()
    expect(formatMcpToolResult(ok)).toBe("transcript:needle:5")

    const err = await callMcpTool(server, "switch_harness", { harness: "copilot" })
    expect(err.isError).toBe(true)
    expect(formatMcpToolResult(err)).toContain("already runs on Copilot")
  })

  test("remote HTTP client supports SSE responses, Mcp-Session-Id propagation, and tools/list pagination", async () => {
    const seenSessionIds: Array<string | null> = []
    const http = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { id?: number; method: string; params?: Record<string, unknown> }
        if (body.method === "initialize") {
          return new Response(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } })}\n\n`,
            {
              headers: {
                "content-type": "text/event-stream",
                "mcp-session-id": "sess-42",
              },
            },
          )
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 })
        }
        seenSessionIds.push(request.headers.get("mcp-session-id"))
        if (body.method === "tools/list") {
          if (!body.params?.cursor) {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { tools: [{ name: "first", description: "First tool" }], nextCursor: "page-2" },
            })
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "second", description: "Second tool" }] },
          })
        }
        if (body.method === "tools/call") {
          return new Response(
            `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `called:${String(body.params?.name)}` }] } })}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          )
        }
        return new Response("unknown", { status: 400 })
      },
    })
    servers.push(http)

    const remote = { type: "remote" as const, name: "sse-srv", url: `http://127.0.0.1:${http.port}/`, headers: {} }
    const tools = await listMcpTools(remote)
    expect(tools.map((t) => t.name)).toEqual(["first", "second"])
    expect(seenSessionIds).toContain("sess-42")

    const callRes = await callMcpTool(remote, "second", {})
    expect(formatMcpToolResult(callRes)).toBe("called:second")
  })

  test("local stdio client spawns server, passes env, ignores noise lines, and cleans up", async () => {
    const dir = makeTemp("mi-mcp-stdio-")
    const script = path.join(dir, "server.ts")
    writeFileSync(
      script,
      `
console.log("server booting (non-json log)");
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } }));
      } else if (msg.method === "tools/list") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "Echo input", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } }));
      } else if (msg.method === "tools/call") {
        const text = (msg.params?.arguments?.text ?? "") + ":" + (process.env.TEST_TAG ?? "");
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } }));
      }
    }
    idx = buf.indexOf("\\n");
  }
}
`,
    )

    const local = {
      type: "local" as const,
      name: "echo-srv",
      command: process.execPath,
      args: [script],
      env: { TEST_TAG: "ok" },
    }

    const tools = await listMcpTools(local)
    expect(tools.map((t) => t.name)).toEqual(["echo"])

    const callRes = await callMcpTool(local, "echo", { text: "hello" })
    expect(formatMcpToolResult(callRes)).toBe("hello:ok")
  })

  test("detectBlockedMcpMessage parses Copilot and policy warning formats", () => {
    const copilotConcat = detectBlockedMcpMessage(
      "Warning: 3 MCP servers were blocked by policy: 'browse', 'grounded-docs', 'mi'Yes — and it’s a very common pattern",
    )
    expect(copilotConcat).toEqual({
      servers: ["browse", "grounded-docs", "mi"],
      reason: "3 MCP servers blocked by policy",
    })

    const singular = detectBlockedMcpMessage("1 MCP server was blocked by organization policy: mi.")
    expect(singular?.servers).toEqual(["mi"])

    expect(detectBlockedMcpMessage("All systems nominal.")).toBeUndefined()
  })

  test("renderMcpFallbackSkill and installMcpFallbackSkill write SKILL.md and sync to harnesses", () => {
    const root = makeTemp("mi-mcp-skill-")
    const home = path.join(root, "home")
    const configDir = path.join(home, ".config", "mi")
    const dataDir = path.join(home, ".local", "share", "mi")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    const configFile = path.join(configDir, "config.json")
    writeFileSync(
      configFile,
      JSON.stringify({
        mcp: {
          browse: { type: "local", command: ["browse-mcp"] },
        },
      }),
    )

    // Pre-create a disabled copy to ensure install re-enables cleanly.
    const disabledDir = path.join(home, ".agents", "skills", ".disabled", MCP_FALLBACK_SKILL_NAME)
    mkdirSync(disabledDir, { recursive: true })
    writeFileSync(path.join(disabledDir, "SKILL.md"), "old")

    const preview = renderMcpFallbackSkill({ blockedServers: ["grounded-docs", "mi"] })
    expect(preview).toContain("name: mi-mcp")
    expect(preview).toContain("mi mcp call")
    expect(preview).toContain("`grounded-docs`")

    const installed = installMcpFallbackSkill({
      configDir,
      dataDir,
      configFile,
      home,
      env: { HOME: home },
      blockedServers: ["grounded-docs"],
      which: (bin) => (bin === "claude" || bin === "codex" ? `/usr/bin/${bin}` : null),
    })

    expect(installed.name).toBe(MCP_FALLBACK_SKILL_NAME)
    expect(existsSync(installed.path)).toBe(true)
    expect(existsSync(disabledDir)).toBe(false)
    const saved = readFileSync(installed.path, "utf8")
    expect(saved).toContain("`browse`")
    expect(saved).toContain("`grounded-docs`")
    expect(lstatSync(path.join(home, ".claude", "skills", MCP_FALLBACK_SKILL_NAME)).isSymbolicLink()).toBe(true)
    expect(installed.syncedHarnesses).toContain("claude")
    expect(installed.syncedHarnesses).toContain("codex")
  })

  test("Core passes MI_MCP_URL to top-level sessions, omits for builtinTools:false, and forwards mcp.blocked", async () => {
    const root = makeTemp("mi-core-mcp-env-")
    const project = path.join(root, "project")
    mkdirSync(project, { recursive: true })
    const configFile = path.join(root, "config.json")
    writeFileSync(configFile, JSON.stringify({}))

    const fake = new FakeDriver("fake", "Fake")
    const events: HostEvent[] = []
    const core = new Core({
      dataDir: path.join(root, "data"),
      configFile,
      log: () => {},
      drivers: [fake],
      flushMs: 0,
    })
    core.subscribe((batch) => events.push(...batch))
    core.mcpEndpoint = "http://127.0.0.1:45678/mcp"

    try {
      const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      await core.prompt(id, { id: "msg_1", text: "hello", files: [], delivery: "steer" })
      expect(fake.last.input.env?.[MI_MCP_URL_ENV]).toMatch(/^http:\/\/127\.0\.0\.1:45678\/mcp\/[\w-]+$/)

      // Driver emitting mcp.blocked emits a host event for TUI handling.
      fake.last.host.emit({
        type: "mcp.blocked",
        servers: ["browse", "mi"],
        reason: "2 MCP servers blocked by policy",
      })
      const blockedEvt = events.find((e) => e.type === "mcp.blocked")
      expect(blockedEvt).toMatchObject({
        type: "mcp.blocked",
        data: {
          sessionID: id,
          harness: "fake",
          servers: ["browse", "mi"],
          reason: "2 MCP servers blocked by policy",
        },
        location: { directory: project },
      })

      // When builtinTools is false, MI_MCP_URL is not passed.
      writeFileSync(configFile, JSON.stringify({ builtinTools: false }))
      const { id: s2 } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      await core.prompt(s2, { id: "msg_2", text: "hi", files: [], delivery: "steer" })
      expect(fake.last.input.env).toBeUndefined()
    } finally {
      await core.close()
    }
  })
})
