import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Core } from "../src/core"
import { serveMcp, type Delegation } from "../src/delegation"
import { MI_MCP_PROXY_URL_ENV } from "../src/mcp"
import {
  MI_MCP_URL_ENV,
  callMcpTool,
  formatMcpToolResult,
  listMcpTools,
  resolveMcpServers,
} from "../src/mcp-client"
import { FakeDriver } from "./fake-driver"
import { writeFakeMcpServer } from "./fixture"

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

  test("HTTP SSE client ignores server->client requests with colliding id and resolves on matching reply even when stream stays open", async () => {
    const encoder = new TextEncoder()
    const http = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 })
        const reply =
          body.method === "initialize"
            ? { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } }
            : { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "streamed", description: "Fast SSE reply" }] } }
        // Emit a server->client request with the same id first, then the actual reply, keeping the stream open.
        const serverRequest = { jsonrpc: "2.0", id: body.id, method: "sampling/createMessage", params: {} }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: message\ndata: ${JSON.stringify(serverRequest)}\n\n` +
                  `event: message\ndata: ${JSON.stringify(reply)}\n\n`,
              ),
            )
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      },
    })
    servers.push(http)

    const remote = { type: "remote" as const, name: "open-sse", url: `http://127.0.0.1:${http.port}/`, headers: {} }
    const tools = await listMcpTools(remote, 2_000)
    expect(tools.map((t) => t.name)).toEqual(["streamed"])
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

  test("local stdio server with cwd spawns in that directory and sets PWD", async () => {
    const root = makeTemp("mi-mcp-cwd-")
    const homeDir = path.join(root, "home")
    const workDir = path.join(homeDir, "work")
    mkdirSync(workDir, { recursive: true })
    const script = writeFakeMcpServer(root, "pwd-server.ts")

    const expectedDir = realpathSync(workDir)
    const tildeRes = await callMcpTool(
      { type: "local", name: "pwd-tilde", command: process.execPath, args: [script], env: {}, cwd: "~/work" },
      "env",
      {},
      undefined,
      { ...process.env, HOME: homeDir, PWD: "/unrelated" },
    )
    expect(JSON.parse(formatMcpToolResult(tildeRes))).toMatchObject({ cwd: expectedDir, pwd: expectedDir })
  })

  test("callMcpTool honors server.timeout and explicit timeout override", async () => {
    const http = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { id?: number; method: string }
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } })
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 })
        if (body.method === "tools/call") {
          await Bun.sleep(100)
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "done" }] } })
        }
        return new Response("bad", { status: 400 })
      },
    })
    servers.push(http)

    const remote = {
      type: "remote" as const,
      name: "slow-srv",
      url: `http://127.0.0.1:${http.port}/`,
      headers: {},
      timeout: 40,
    }

    await expect(callMcpTool(remote, "slow", {})).rejects.toThrow(/timed out after 40ms/)
    expect(formatMcpToolResult(await callMcpTool(remote, "slow", {}, 500))).toBe("done")
  })

  test("MI_MCP_PROXY_URL routes non-mi local and remote servers over HTTP with timeout header while keeping mi direct", async () => {
    const proxyRequests: Array<{ path: string; method: string; timeoutHeader: string | null }> = []
    const proxyServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { id?: number; method: string; params?: Record<string, unknown> }
        const pathname = new URL(request.url).pathname
        proxyRequests.push({ path: pathname, method: body.method, timeoutHeader: request.headers.get("x-mi-mcp-timeout-ms") })
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } })
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 })
        if (body.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "proxied" }] } })
        }
        if (body.method === "tools/call") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: `via-proxy:${pathname}:${String(body.params?.name)}` }] },
          })
        }
        return new Response("bad", { status: 400 })
      },
    })
    servers.push(proxyServer)

    let directRemoteHits = 0
    const directRemoteServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        directRemoteHits++
        return new Response("should not be called directly", { status: 500 })
      },
    })
    servers.push(directRemoteServer)

    let directMiHits = 0
    const miServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        directMiHits++
        return serveMcp(request, {
          harness: "copilot",
          harnesses: [],
          readSession: () => "direct-mi",
        })
      },
    })
    servers.push(miServer)

    const env = {
      [MI_MCP_PROXY_URL_ENV]: `http://127.0.0.1:${proxyServer.port}/mcp-proxy/tok/`,
    }

    // Local server should go through the proxy without ever spawning its command.
    const local = {
      type: "local" as const,
      name: "browse",
      command: "command-that-does-not-exist-when-proxied",
      args: [],
      env: {},
      timeout: 45_000,
    }
    const localTools = await listMcpTools(local, undefined, env)
    expect(localTools.map((t) => t.name)).toEqual(["proxied"])
    expect(proxyRequests.some((r) => r.path === "/mcp-proxy/tok/browse" && r.method === "tools/list" && r.timeoutHeader === "45000")).toBe(true)

    const localCall = await callMcpTool(local, "run", {}, undefined, env)
    expect(formatMcpToolResult(localCall)).toBe("via-proxy:/mcp-proxy/tok/browse:run")
    expect(proxyRequests.some((r) => r.path === "/mcp-proxy/tok/browse" && r.method === "tools/call" && r.timeoutHeader === "45000")).toBe(true)

    // Remote non-mi server should also route through the proxy with explicit timeout override.
    const remote = {
      type: "remote" as const,
      name: "docs",
      url: `http://127.0.0.1:${directRemoteServer.port}/mcp`,
      headers: {},
    }
    const remoteCall = await callMcpTool(remote, "search", {}, 12_345, env)
    expect(formatMcpToolResult(remoteCall)).toBe("via-proxy:/mcp-proxy/tok/docs:search")
    expect(proxyRequests.some((r) => r.path === "/mcp-proxy/tok/docs" && r.method === "tools/call" && r.timeoutHeader === "12345")).toBe(true)
    expect(directRemoteHits).toBe(0)

    // Built-in `mi` server must bypass the proxy and hit MI_MCP_URL directly.
    const mi = {
      type: "remote" as const,
      name: "mi",
      url: `http://127.0.0.1:${miServer.port}/mcp/tok`,
      headers: {},
      builtInMi: true as const,
    }
    const miCall = await callMcpTool(mi, "session_read", {}, undefined, env)
    expect(formatMcpToolResult(miCall)).toBe("direct-mi")
    expect(directMiHits).toBeGreaterThan(0)
    expect(proxyRequests.some((r) => r.path.endsWith("/mi"))).toBe(false)
  })

  test("Core passes MI_MCP_URL to top-level sessions and omits it when builtinTools is false", async () => {
    const root = makeTemp("mi-core-mcp-env-")
    const project = path.join(root, "project")
    mkdirSync(project, { recursive: true })
    const configFile = path.join(root, "config.json")
    writeFileSync(configFile, JSON.stringify({}))

    const fake = new FakeDriver("fake", "Fake")
    const core = new Core({
      dataDir: path.join(root, "data"),
      configFile,
      log: () => {},
      drivers: [fake],
      flushMs: 0,
    })
    core.mcpEndpoint = "http://127.0.0.1:45678/mcp"

    try {
      const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      await core.prompt(id, { id: "msg_1", text: "hello", files: [], delivery: "steer" })
      expect(fake.last.input.env?.[MI_MCP_URL_ENV]).toMatch(/^http:\/\/127\.0\.0\.1:45678\/mcp\/[\w-]+$/)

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
