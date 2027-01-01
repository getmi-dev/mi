import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { MI_MCP_URL_ENV } from "@mi-code/core"
import { serveMcp, type Delegation } from "../../core/src/delegation"
import { runMcp } from "../src/mcp"

const temps: string[] = []
const servers: Array<ReturnType<typeof Bun.serve>> = []

function makeEnv() {
  const root = mkdtempSync(path.join(os.tmpdir(), "mi-cli-mcp-"))
  temps.push(root)
  const home = path.join(root, "home")
  const configDir = path.join(home, ".config", "mi")
  mkdirSync(configDir, { recursive: true })
  return { root, home, configDir, configFile: path.join(configDir, "config.json") }
}

function startMiServer(delegation: Delegation): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      return serveMcp(request, delegation)
    },
  })
  servers.push(server)
  return `http://127.0.0.1:${server.port}/mcp/test-tok`
}

afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop(true)
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe("mi mcp CLI", () => {
  test("lists servers, lists tools, describes tools, and calls tools", async () => {
    const envDir = makeEnv()
    const seenCalls: Array<Record<string, unknown>> = []
    const miUrl = startMiServer({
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
      readSession: (input) => {
        seenCalls.push(input as Record<string, unknown>)
        return `entries:${input.query ?? "none"}`
      },
      switchHarness: (input) => `switch:${input.harness}`,
    })

    const externalServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { id?: number; method: string; params?: Record<string, unknown> }
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } })
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 })
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "search",
                  description: "Search docs",
                  inputSchema: {
                    type: "object",
                    properties: { q: { type: "string", description: "Query text" } },
                    required: ["q"],
                  },
                },
              ],
            },
          })
        }
        if (body.method === "tools/call") {
          const q = (body.params?.arguments as { q?: string } | undefined)?.q ?? ""
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: `found:${q}` }] },
          })
        }
        return new Response("bad", { status: 400 })
      },
    })
    servers.push(externalServer)

    writeFileSync(
      envDir.configFile,
      JSON.stringify({
        mcp: {
          docs: { type: "remote", url: `http://127.0.0.1:${externalServer.port}/mcp` },
        },
      }),
    )

    const run = async (argv: string[], extraEnv: NodeJS.ProcessEnv = { [MI_MCP_URL_ENV]: miUrl }, stdin?: string) => {
      const out: string[] = []
      const err: string[] = []
      const code = await runMcp(argv, {
        configDir: envDir.configDir,
        configFile: envDir.configFile,
        home: envDir.home,
        env: { HOME: envDir.home, ...extraEnv },
        ...(stdin !== undefined ? { stdinText: async () => stdin } : {}),
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      })
      return { code, stdout: out.join("\n"), stderr: err.join("\n") }
    }

    // List servers (token URL is redacted as `session (MI_MCP_URL)`).
    const listed = await run(["list"])
    expect(listed.code).toBe(0)
    expect(listed.stdout).toContain("mi")
    expect(listed.stdout).toContain("session (MI_MCP_URL)")
    expect(listed.stdout).not.toContain("test-tok")
    expect(listed.stdout).toContain("docs")

    // List tools on docs
    const docsTools = await run(["list", "docs"])
    expect(docsTools.code).toBe(0)
    expect(docsTools.stdout).toContain("search")

    // Describe tool
    const described = await run(["describe", "docs", "search"])
    expect(described.code).toBe(0)
    expect(described.stdout).toContain("docs / search")
    expect(described.stdout).toContain("q (string, required)")

    // Call tool with inline JSON and --stdin
    const call1 = await run(["call", "docs", "search", '{"q":"hello"}'])
    expect(call1.code).toBe(0)
    expect(call1.stdout).toBe("found:hello")

    const call2 = await run(["call", "mi", "session_read", '{"query":"abc"}'])
    expect(call2.code).toBe(0)
    expect(call2.stdout).toBe("entries:abc")
    expect(seenCalls).toEqual([{ query: "abc" }])

    const call3 = await run(["call", "docs", "search", "--stdin"], { [MI_MCP_URL_ENV]: miUrl }, '{"q":"from-stdin"}')
    expect(call3.code).toBe(0)
    expect(call3.stdout).toBe("found:from-stdin")

    // Outside Mi session, `mi` reports a clear session-required message
    const noSession = await run(["list", "mi"], {})
    expect(noSession.code).toBe(1)
    expect(noSession.stderr).toContain("MI_MCP_URL is not set")

    // Flags placed before the subcommand work cleanly
    const jsonBeforeSubcmd = await run(["--json", "list"])
    expect(jsonBeforeSubcmd.code).toBe(0)
    expect(JSON.parse(jsonBeforeSubcmd.stdout).map((s: { name: string }) => s.name)).toEqual(["mi", "docs"])

    // Bad usage returns exit code 2
    expect((await run(["bogus"])).code).toBe(2)
    expect((await run(["skill", "install"])).code).toBe(2)
    expect((await run(["call", "docs", "search", "not-json"])).code).toBe(2)
    expect((await run(["call", "docs", "search", "[]"])).code).toBe(2)
    expect((await run(["call", "docs", "search", "{}", "--timeout", "0.5"])).code).toBe(2)
    expect((await run(["--help"])).code).toBe(0)
  })

  test("timeout error includes --timeout <ms> hint", async () => {
    const envDir = makeEnv()
    const slowServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { id?: number; method: string }
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } })
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 })
        await Bun.sleep(300)
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "late" }] } })
      },
    })
    servers.push(slowServer)

    writeFileSync(
      envDir.configFile,
      JSON.stringify({
        mcp: {
          slow: { type: "remote", url: `http://127.0.0.1:${slowServer.port}/mcp`, timeout: 50 },
        },
      }),
    )

    const out: string[] = []
    const err: string[] = []
    const code = await runMcp(["call", "slow", "hang", "{}"], {
      configDir: envDir.configDir,
      configFile: envDir.configFile,
      home: envDir.home,
      env: { HOME: envDir.home },
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    })

    expect(code).toBe(1)
    const stderr = err.join("\n")
    expect(stderr).toMatch(/timed out/i)
    expect(stderr).toContain("(pass --timeout <ms> to wait longer)")
  })
})
