import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { McpServer } from "../src/mcp"
import { SessionMcpPool } from "../src/mcp-pool"
import { isProcessAlive, waitUntil, writeFakeMcpServer } from "./fixture"

const temps: string[] = []
const pools: SessionMcpPool[] = []
const servers: Array<ReturnType<typeof Bun.serve>> = []

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  temps.push(dir)
  return dir
}

function makePool(): SessionMcpPool {
  const pool = new SessionMcpPool()
  pools.push(pool)
  return pool
}

function rpcRequest(body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Request {
  return new Request("http://127.0.0.1/mcp-proxy/tok/srv", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  })
}

afterEach(async () => {
  while (pools.length > 0) await pools.pop()!.closeAll()
  while (servers.length > 0) servers.pop()!.stop(true)
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe("SessionMcpPool", () => {
  test("persists local stdio process and in-memory state across separate serveProxy requests (including concurrent startup)", async () => {
    const dir = makeTemp("mi-pool-state-")
    const script = writeFakeMcpServer(dir)
    const pool = makePool()
    const server: McpServer = { type: "local", name: "browse", command: process.execPath, args: [script], env: { TAG: "v1" } }
    const opts = { sessionId: "ses_1", server, directory: dir }

    // Concurrent calls on cold start serialize startup and share one child process.
    const [r1, r2] = await Promise.all([
      pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set", arguments: { key: "tab", value: "t-1" } } }), opts),
      pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }), opts),
    ])
    const body1 = (await r1.json()) as { result: { content: Array<{ text: string }> } }
    const body2 = (await r2.json()) as { result: { tools: Array<{ name: string }> } }
    const first = JSON.parse(body1.result.content[0]!.text) as { pid: number; calls: number; tag: string }
    expect(first.pid).toBeGreaterThan(0)
    expect(first.calls).toBe(1)
    expect(first.tag).toBe("v1")
    expect(body2.result.tools.map((t) => t.name)).toContain("get")

    // A later request reads state created by the first call from the exact same child PID.
    const r3 = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get", arguments: { key: "tab" } } }),
      opts,
    )
    const body3 = (await r3.json()) as { result: { content: Array<{ text: string }> } }
    const second = JSON.parse(body3.result.content[0]!.text) as { pid: number; calls: number; value: string | null }
    expect(second.pid).toBe(first.pid)
    expect(second.calls).toBe(2)
    expect(second.value).toBe("t-1")
  })

  test("isolates child processes and state across different sessions", async () => {
    const dir = makeTemp("mi-pool-iso-")
    const script = writeFakeMcpServer(dir)
    const pool = makePool()
    const server: McpServer = { type: "local", name: "browse", command: process.execPath, args: [script], env: {} }

    const s1Set = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set", arguments: { key: "owner", value: "session-1" } } }),
      { sessionId: "ses_1", server, directory: dir },
    )
    const s2Set = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set", arguments: { key: "owner", value: "session-2" } } }),
      { sessionId: "ses_2", server, directory: dir },
    )
    const pid1 = (JSON.parse(((await s1Set.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { pid: number }).pid
    const pid2 = (JSON.parse(((await s2Set.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { pid: number }).pid
    expect(pid1).not.toBe(pid2)

    const s1Get = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get", arguments: { key: "owner" } } }),
      { sessionId: "ses_1", server, directory: dir },
    )
    const s2Get = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get", arguments: { key: "owner" } } }),
      { sessionId: "ses_2", server, directory: dir },
    )
    const v1 = JSON.parse(((await s1Get.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { pid: number; value: string }
    const v2 = JSON.parse(((await s2Get.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { pid: number; value: string }
    expect(v1).toMatchObject({ pid: pid1, value: "session-1" })
    expect(v2).toMatchObject({ pid: pid2, value: "session-2" })
  })

  test("premature child crash surfaces exit code and stderr as JSON-RPC error, and next call respawns cleanly", async () => {
    const dir = makeTemp("mi-pool-crash-")
    const script = writeFakeMcpServer(dir)
    const pool = makePool()
    const server: McpServer = { type: "local", name: "flaky", command: process.execPath, args: [script], env: {} }
    const opts = { sessionId: "ses_crash", server, directory: dir }

    const initCall = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set", arguments: { key: "k", value: "v" } } }),
      opts,
    )
    const oldPid = (JSON.parse(((await initCall.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { pid: number }).pid

    const crashRes = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "crash", arguments: {} } }),
      opts,
    )
    expect(crashRes.status).toBe(200)
    const crashBody = (await crashRes.json()) as { jsonrpc: string; id: number; error: { code: number; message: string } }
    expect(crashBody.id).toBe(2)
    expect(crashBody.error.code).toBe(-32000)
    expect(crashBody.error.message).toMatch(/code 42/)
    expect(crashBody.error.message).toContain("fatal boom from child")

    // Next call spawns a fresh child cleanly.
    const nextRes = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get", arguments: { key: "k" } } }),
      opts,
    )
    const nextData = JSON.parse(((await nextRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as {
      pid: number
      calls: number
      value: string | null
    }
    expect(nextData.pid).not.toBe(oldPid)
    expect(nextData.calls).toBe(1)
    expect(nextData.value).toBeNull()
  })

  test("honors server.cwd (including ~) and builds sanitized env with matching PWD", async () => {
    const root = makeTemp("mi-pool-cwd-")
    const sessionDir = path.join(root, "session")
    const homeDir = path.join(root, "home")
    const workDir = path.join(homeDir, "workspace")
    mkdirSync(sessionDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    const script = writeFakeMcpServer(root)
    const pool = makePool()

    const server: McpServer = {
      type: "local",
      name: "env-srv",
      command: process.execPath,
      args: [script],
      cwd: "~/workspace",
      env: { SERVER_ONLY: "yes" },
    }
    const res = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "env", arguments: {} } }),
      {
        sessionId: "ses_cwd",
        server,
        directory: sessionDir,
        baseEnv: {
          HOME: homeDir,
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          PWD: "/stale/pwd",
          OLDPWD: "/stale/oldpwd",
          MI_MCP_URL: "http://127.0.0.1:1/mcp/leaked",
          MI_MCP_PROXY_URL: "http://127.0.0.1:1/mcp-proxy/leaked",
          CUSTOM_VAR: "kept",
        },
      },
    )
    const info = JSON.parse(((await res.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as Record<string, unknown>
    const expectedDir = realpathSync(workDir)
    expect(info).toMatchObject({
      cwd: expectedDir,
      pwd: expectedDir,
      oldpwd: null,
      miMcpUrl: null,
      miProxyUrl: null,
      custom: "kept",
      serverEnv: "yes",
    })
  })

  test("config signature change recycles the pooled child, while changing timeout keeps the same PID", async () => {
    const dir = makeTemp("mi-pool-cfg-")
    const script = writeFakeMcpServer(dir)
    const pool = makePool()

    const v1: McpServer = { type: "local", name: "browse", command: process.execPath, args: [script], env: { TAG: "v1" }, timeout: 10_000 }
    const v1NewTimeout: McpServer = { ...v1, timeout: 90_000 }
    const v2: McpServer = { type: "local", name: "browse", command: process.execPath, args: [script], env: { TAG: "v2" } }

    const r1 = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set", arguments: { key: "k", value: "from-v1" } } }),
      { sessionId: "ses_cfg", server: v1, directory: dir },
    )
    const first = JSON.parse(((await r1.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { pid: number; tag: string }
    expect(first.tag).toBe("v1")
    expect(isProcessAlive(first.pid)).toBe(true)

    // Updating only server.timeout must NOT recycle the running stateful child.
    const rTimeout = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get", arguments: { key: "k" } } }),
      { sessionId: "ses_cfg", server: v1NewTimeout, directory: dir },
    )
    const sameChild = JSON.parse(((await rTimeout.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as {
      pid: number
      value: string | null
    }
    expect(sameChild.pid).toBe(first.pid)
    expect(sameChild.value).toBe("from-v1")

    const r2 = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get", arguments: { key: "k" } } }),
      { sessionId: "ses_cfg", server: v2, directory: dir },
    )
    const second = JSON.parse(((await r2.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as {
      pid: number
      tag: string
      value: string | null
    }
    expect(second.pid).not.toBe(first.pid)
    expect(second.tag).toBe("v2")
    expect(second.value).toBeNull()
    await waitUntil(() => !isProcessAlive(first.pid))
    expect(isProcessAlive(first.pid)).toBe(false)
  })

  test("sync spawn failure does not poison the pool entry and recovers once the binary exists", async () => {
    const dir = makeTemp("mi-pool-enoent-")
    const script = writeFakeMcpServer(dir)
    const binPath = path.join(dir, "mcp-bin")
    const pool = makePool()
    const server: McpServer = { type: "local", name: "late-bin", command: binPath, args: [], env: {} }
    const opts = { sessionId: "ses_enoent", server, directory: dir }

    const failRes = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      opts,
    )
    const failBody = (await failRes.json()) as { error?: { code: number; message: string } }
    expect(failBody.error?.code).toBe(-32000)

    // Now install the executable at the exact same path (identical config signature) and retry.
    writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`)
    chmodSync(binPath, 0o755)

    const okRes = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      opts,
    )
    const okBody = (await okRes.json()) as { result?: { tools: Array<{ name: string }> } }
    expect(okBody.result?.tools.map((t) => t.name)).toContain("get")
  })

  test("closeSession terminates only that session's child process", async () => {
    const dir = makeTemp("mi-pool-close-")
    const script = writeFakeMcpServer(dir)
    const pool = makePool()
    const server: McpServer = { type: "local", name: "browse", command: process.execPath, args: [script], env: {} }

    const r1 = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set", arguments: { key: "a", value: "1" } } }),
      { sessionId: "ses_a", server, directory: dir },
    )
    const r2 = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set", arguments: { key: "b", value: "2" } } }),
      { sessionId: "ses_b", server, directory: dir },
    )
    const pidA = (JSON.parse(((await r1.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { pid: number }).pid
    const pidB = (JSON.parse(((await r2.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { pid: number }).pid
    expect(isProcessAlive(pidA)).toBe(true)
    expect(isProcessAlive(pidB)).toBe(true)

    await pool.closeSession("ses_a")
    await waitUntil(() => !isProcessAlive(pidA))
    expect(isProcessAlive(pidA)).toBe(false)
    expect(isProcessAlive(pidB)).toBe(true)

    await pool.closeAll()
    await waitUntil(() => !isProcessAlive(pidB))
    expect(isProcessAlive(pidB)).toBe(false)
  })

  test("remote HTTP pool retains mcp-session-id, supports SSE, and retries once on HTTP 404 session expiry", async () => {
    let initCount = 0
    let activeSession = ""
    let expiredOnce = false
    const encoder = new TextEncoder()

    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { id?: number; method: string; params?: Record<string, unknown> }
        if (body.method === "initialize") {
          initCount++
          activeSession = `remote-ses-${initCount}`
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } },
            { headers: { "mcp-session-id": activeSession } },
          )
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 })
        }
        const sentSession = request.headers.get("mcp-session-id")
        if (body.method === "tools/call" && body.params?.name === "expire-once" && !expiredOnce) {
          expiredOnce = true
          return new Response("Session expired", { status: 404 })
        }
        if (sentSession !== activeSession) {
          return new Response("Unknown session", { status: 404 })
        }
        if (body.method === "tools/call" && body.params?.name === "sse") {
          const reply = {
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: `sse:${sentSession}` }] },
          }
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(reply)}\n\n`))
            },
          })
          return new Response(stream, { headers: { "content-type": "text/event-stream" } })
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `ok:${sentSession}` }] },
        })
      },
    })
    servers.push(upstream)

    const pool = makePool()
    const server: McpServer = { type: "remote", name: "docs", url: `http://127.0.0.1:${upstream.port}/mcp`, headers: {} }
    const opts = { sessionId: "ses_remote", server, directory: os.tmpdir() }

    // First call initializes upstream once; second call reuses the same mcp-session-id over SSE.
    const r1 = await pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ping", arguments: {} } }), opts)
    const r2 = await pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sse", arguments: {} } }), opts)
    expect(((await r1.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text).toBe("ok:remote-ses-1")
    expect(((await r2.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text).toBe("sse:remote-ses-1")
    expect(initCount).toBe(1)

    // Simulated 404 session expiry triggers a single fresh initialize + retry automatically.
    const r3 = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "expire-once", arguments: {} } }),
      opts,
    )
    expect(((await r3.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text).toBe("ok:remote-ses-2")
    expect(initCount).toBe(2)
  })

  test("remote HTTP 404 without prior mcp-session-id does not double-initialize", async () => {
    let initCount = 0
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { id?: number; method: string }
        if (body.method === "initialize") {
          initCount++
          // Stateless server: returns no mcp-session-id header.
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } })
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 })
        return new Response("Route not found", { status: 404 })
      },
    })
    servers.push(upstream)

    const pool = makePool()
    const server: McpServer = { type: "remote", name: "stateless-404", url: `http://127.0.0.1:${upstream.port}/mcp`, headers: {} }
    const res = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      { sessionId: "ses_404", server, directory: os.tmpdir() },
    )
    const body = (await res.json()) as { error?: { code: number; message: string } }
    expect(body.error?.code).toBe(-32000)
    expect(body.error?.message).toContain("HTTP 404")
    expect(initCount).toBe(1)
  })

  test("handles HTTP protocol rules, local initialize/ping without spawning, and x-mi-mcp-timeout-ms header", async () => {
    const dir = makeTemp("mi-pool-proto-")
    const script = writeFakeMcpServer(dir)
    const pool = makePool()
    const unspawnable: McpServer = { type: "local", name: "noop", command: "definitely-not-a-real-binary-xyz", args: [], env: {} }
    const opts = { sessionId: "ses_proto", server: unspawnable, directory: dir }

    // Non-POST -> 405
    const getRes = await pool.serveProxy(new Request("http://127.0.0.1/mcp-proxy/tok/noop", { method: "GET" }), opts)
    expect(getRes.status).toBe(405)

    // Invalid JSON -> 400
    const badJson = await pool.serveProxy(
      new Request("http://127.0.0.1/mcp-proxy/tok/noop", { method: "POST", body: "{broken" }),
      opts,
    )
    expect(badJson.status).toBe(400)

    // initialize, notifications/initialized, ping, and unknown method do not spawn upstream.
    const initRes = await pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }), opts)
    expect(await initRes.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "noop" } },
    })

    const notifRes = await pool.serveProxy(rpcRequest({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }), opts)
    expect(notifRes.status).toBe(202)

    const pingRes = await pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 2, method: "ping" }), opts)
    expect(await pingRes.json()).toEqual({ jsonrpc: "2.0", id: 2, result: {} })

    const unknownRes = await pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 3, method: "resources/list" }), opts)
    expect(await unknownRes.json()).toMatchObject({ jsonrpc: "2.0", id: 3, error: { code: -32601 } })

    // Request with id but missing method returns -32600 Invalid Request (not 202).
    const missingMethodRes = await pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 5 }), opts)
    expect(missingMethodRes.status).toBe(200)
    expect(await missingMethodRes.json()).toMatchObject({ jsonrpc: "2.0", id: 5, error: { code: -32600 } })

    // x-mi-mcp-timeout-ms header overrides timeout for tools/call and notifies child via notifications/cancelled.
    const slowServer: McpServer = { type: "local", name: "slow", command: process.execPath, args: [script], env: {} }
    await pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 39, method: "tools/list", params: {} }), {
      sessionId: "ses_proto",
      server: slowServer,
      directory: dir,
    })
    const timeoutRes = await pool.serveProxy(
      rpcRequest(
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "slow", arguments: { delayMs: 250 } } },
        { "x-mi-mcp-timeout-ms": "50" },
      ),
      { sessionId: "ses_proto", server: slowServer, directory: dir },
    )
    expect(timeoutRes.status).toBe(200)
    const timeoutBody = (await timeoutRes.json()) as { error: { code: number; message: string } }
    expect(timeoutBody.error.code).toBe(-32000)
    expect(timeoutBody.error.message).toMatch(/timed out.*50ms/i)

    const cancelCheck = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get", arguments: { key: "x" } } }),
      { sessionId: "ses_proto", server: slowServer, directory: dir },
    )
    const cancelData = JSON.parse(((await cancelCheck.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as {
      cancelled: Array<{ requestId: number; reason: string }>
    }
    expect(cancelData.cancelled.some((c) => c.reason === "timeout")).toBe(true)
  })

  test("cold-start initialize honors per-caller timeout and abort without poisoning shared init", async () => {
    const dir = makeTemp("mi-pool-init-")
    const script = writeFakeMcpServer(dir)
    const pool = makePool()
    const server: McpServer = {
      type: "local",
      name: "slow-init",
      command: process.execPath,
      args: [script],
      env: { INIT_DELAY_MS: "100" },
      timeout: 5_000,
    }
    const opts = { sessionId: "ses_init", server, directory: dir }
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 15)

    // Caller A has a 25ms timeout, Caller B aborts at 15ms, Caller C waits normally.
    // A times out and B aborts promptly, while neither poisons the shared initialization for C.
    const [resA, resB, resC] = await Promise.all([
      pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { "x-mi-mcp-timeout-ms": "25" }), opts),
      pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, {}, ac.signal), opts),
      pool.serveProxy(rpcRequest({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }), opts),
    ])
    expect(((await resA.json()) as { error?: { message: string } }).error?.message).toMatch(/timed out.*25ms/i)
    expect(((await resB.json()) as { error?: { message: string } }).error?.message).toMatch(/aborted/i)
    expect(((await resC.json()) as { result?: { tools: Array<{ name: string }> } }).result?.tools.map((t) => t.name)).toContain("get")
  })

  test("remote HTTP pool surfaces caller abort cleanly and aborts in-flight calls on closeSession", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { id?: number; method: string }
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } })
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 })
        await Bun.sleep(5_000)
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "late" }] } })
      },
    })
    servers.push(upstream)

    const pool = makePool()
    const server: McpServer = { type: "remote", name: "slow-remote", url: `http://127.0.0.1:${upstream.port}/mcp`, headers: {} }
    const opts = { sessionId: "ses_abort_remote", server, directory: os.tmpdir() }

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 25)
    const abortRes = await pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hang", arguments: {} } }, {}, ac.signal),
      opts,
    )
    const abortMsg = ((await abortRes.json()) as { error?: { message: string } }).error?.message ?? ""
    expect(abortMsg).toMatch(/aborted/i)
    expect(abortMsg).not.toMatch(/could not connect/i)

    const closePending = pool.serveProxy(
      rpcRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hang", arguments: {} } }),
      opts,
    )
    setTimeout(() => void pool.closeSession("ses_abort_remote"), 25)
    const closeMsg = ((await (await closePending).json()) as { error?: { message: string } }).error?.message ?? ""
    expect(closeMsg).toMatch(/aborted|closed/i)
  })
})
