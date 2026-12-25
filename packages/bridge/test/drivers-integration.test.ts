// Cross-layer integration tests: Bridge (HTTP + SSE) -> Core -> LiveSession -> real harness drivers
// across all three transport families (ACP over real stdio pipes, Codex JSON-RPC over real stdio pipes,
// and OpenCode over a real loopback HTTP/SSE server).
import { describe, expect, test } from "bun:test"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { HostError, type CoreEvent, type HostConnection, type HostEvent } from "@mi-code/core"
import { Core, NotFound } from "../../core/src/core"
import type { Driver } from "../../core/src/driver"
import { CodexDriver } from "../../core/src/drivers/codex"
import { CustomAcpDriver } from "../../core/src/drivers/custom-acp"
import { OpenCodeDriver } from "../../core/src/drivers/opencode"
import { StdioRpc } from "../../core/src/drivers/stdio-rpc"
import { methods } from "../../core/src/methods"
import { tmpdir, waitUntil } from "../../core/test/fixture"
import { Bridge } from "../src/bridge"

function connectHost(core: Core): HostConnection {
  const table = methods(core, { stop: () => {}, pid: process.pid, build: "test", clients: () => 1 }) as Record<
    string,
    (params: unknown) => unknown
  >
  const call = async (method: string, params?: unknown) => {
    try {
      return (await table[method]!(params ?? {})) ?? null
    } catch (error) {
      if (error instanceof NotFound) throw new HostError(error.message, 404, error.tag)
      throw new HostError(error instanceof Error ? error.message : String(error), 400)
    }
  }
  return {
    call: call as HostConnection["call"],
    onEvents: (listener: (events: ReadonlyArray<HostEvent>) => void) => core.subscribe(listener),
    onReconnect: () => () => true,
  }
}

async function withStack(drivers: ReadonlyArray<Driver>, run: (ctx: {
  readonly project: string
  readonly core: Core
  readonly bridge: Bridge
  readonly events: CoreEvent[]
  call(method: string, pathname: string, body?: unknown): Promise<{ status: number; body: any }>
}) => Promise<void>) {
  await using root = tmpdir("mi-int-root-")
  await using project = tmpdir("mi-int-proj-")
  const core = new Core({
    dataDir: root.path,
    configFile: path.join(root.path, "config.json"),
    log: () => {},
    drivers,
    flushMs: 0,
  })
  const bridge = new Bridge({ host: connectHost(core), directory: project.path, dataDir: root.path, mode: "ask" })
  const events: CoreEvent[] = []
  const origEmit = bridge.events.emit.bind(bridge.events)
  bridge.events.emit = (event) => {
    events.push(event)
    origEmit(event)
  }
  const call = async (method: string, pathname: string, body?: unknown) => {
    const response = await bridge.fetch(`http://mi.localhost${pathname}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : undefined }
  }
  try {
    await run({ project: project.path, core, bridge, events, call })
  } finally {
    bridge.close()
    await core.close()
  }
}

describe("Bridge -> Core -> real harness drivers", () => {
  test("ACP driver over real stdio pipes: session -> prompt -> permission reply -> completed tool & reply", async () => {
    const acpChild = `
      process.stdout.write("ACP banner line\\n");
      let buf = "";
      let promptId = null;
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "acp-int", version: "1.0" } } });
          } else if (msg.method === "session/new") {
            send({ id: msg.id, result: { sessionId: "acp-1", configOptions: [] } });
          } else if (msg.method === "session/prompt") {
            promptId = msg.id;
            send({
              method: "session/update",
              params: {
                sessionId: "acp-1",
                update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "ls", kind: "execute", status: "in_progress", rawInput: { command: "ls" } },
              },
            });
            send({
              id: "perm-acp",
              method: "session/request_permission",
              params: {
                sessionId: "acp-1",
                toolCall: { toolCallId: "tc-1", title: "ls", kind: "execute", status: "pending", rawInput: { command: "ls" } },
                options: [
                  { optionId: "once", name: "Allow once", kind: "allow_once" },
                  { optionId: "no", name: "Reject", kind: "reject_once" },
                ],
              },
            });
          } else if (msg.id === "perm-acp" && promptId !== null) {
            send({
              method: "session/update",
              params: {
                sessionId: "acp-1",
                update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", content: [{ type: "content", content: { type: "text", text: "README.md" } }] },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId: "acp-1",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Listed README.md." } },
              },
            });
            send({ id: promptId, result: { stopReason: "end_turn" } });
            promptId = null;
          }
        }
      });
    `

    const driver = new CustomAcpDriver(
      {
        id: "acp-int",
        name: "ACP Integration",
        binary: process.execPath,
        args: ["-e", acpChild],
        env: {},
        signIn: "n/a",
        buildMode: "default",
        reopen: "load",
        steers: false,
        alwaysSetModel: false,
        httpMcpOnly: false,
      },
      { executable: () => process.execPath, killTimeoutMs: 50 },
    )

    await withStack([driver], async ({ call, events }) => {
      const created = await call("POST", "/api/session", { model: { providerID: "acp-int", id: "default" } })
      expect(created.status).toBe(200)
      const sid = created.body.data.id as string

      expect((await call("POST", `/api/session/${sid}/prompt`, { id: "msg_1", text: "list files" })).status).toBe(200)
      await waitUntil(() => events.some((e) => e.type === "permission.asked"))
      const perms = (await call("GET", `/api/session/${sid}/permission`)).body.data as Array<{ id: string; action: string }>
      expect(perms).toMatchObject([{ action: "shell" }])

      expect((await call("POST", `/api/session/${sid}/permission/${perms[0]!.id}/reply`, { decision: "once" })).status).toBe(204)
      await waitUntil(() => events.some((e) => e.type === "session.execution.succeeded"))

      const messages = (await call("GET", `/api/session/${sid}/message`)).body.data
      expect(messages).toHaveLength(2)
      expect(messages[0]).toMatchObject({
        type: "assistant",
        finish: "stop",
        content: [
          { type: "tool", name: "bash", state: { status: "completed", content: [{ type: "text", text: "README.md" }] } },
          { type: "text", text: "Listed README.md." },
        ],
      })
    })
  })

  test("Codex driver over real StdioRpc pipes: approval -> streaming tool output -> assistant reply", async () => {
    const codexChild = `
      let buf = "";
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            send({ id: msg.id, result: { userAgent: "codex-test" } });
          } else if (msg.method === "thread/start") {
            send({ id: msg.id, result: { thread: { id: "th-int" } } });
          } else if (msg.method === "skills/list") {
            send({ id: msg.id, result: { data: [] } });
          } else if (msg.method === "turn/start") {
            send({ id: msg.id, result: { turn: { id: "turn-1" } } });
            send({ method: "turn/started", params: { threadId: "th-int", turn: { id: "turn-1" } } });
            send({
              method: "item/started",
              params: {
                threadId: "th-int",
                turnId: "turn-1",
                item: { type: "commandExecution", id: "cmd-1", command: "/bin/bash -lc 'echo ok'", cwd: "/p", status: "inProgress", aggregatedOutput: null, exitCode: null, commandActions: [] },
              },
            });
            send({
              id: 77,
              method: "item/commandExecution/requestApproval",
              params: { threadId: "th-int", turnId: "turn-1", itemId: "cmd-1", command: "echo ok", cwd: "/p" },
            });
          } else if (msg.id === 77) {
            send({ method: "item/commandExecution/outputDelta", params: { threadId: "th-int", turnId: "turn-1", itemId: "cmd-1", delta: "ok\\n" } });
            send({
              method: "item/completed",
              params: {
                threadId: "th-int",
                turnId: "turn-1",
                item: { type: "commandExecution", id: "cmd-1", command: "/bin/bash -lc 'echo ok'", cwd: "/p", status: "completed", aggregatedOutput: "ok\\n", exitCode: 0, commandActions: [] },
              },
            });
            send({ method: "item/agentMessage/delta", params: { threadId: "th-int", turnId: "turn-1", itemId: "msg-1", delta: "Codex done." } });
            send({ method: "turn/completed", params: { threadId: "th-int", turn: { id: "turn-1", status: "completed", error: null } } });
          }
        }
      });
    `

    const driver = new CodexDriver({
      executable: () => process.execPath,
      connect: (options) =>
        new StdioRpc({
          label: "Codex",
          command: [process.execPath, "-e", codexChild],
          cwd: options.cwd,
          killTimeoutMs: 50,
          onNotification: options.onNotification,
          onRequest: options.onRequest,
          onExit: options.onExit,
        }),
    })

    await withStack([driver], async ({ call, events }) => {
      const created = await call("POST", "/api/session", { model: { providerID: "codex", id: "gpt-5.4" } })
      expect(created.status).toBe(200)
      const sid = created.body.data.id as string

      expect((await call("POST", `/api/session/${sid}/prompt`, { id: "msg_1", text: "run echo" })).status).toBe(200)
      await waitUntil(() => events.some((e) => e.type === "permission.asked"))
      const perms = (await call("GET", `/api/session/${sid}/permission`)).body.data as Array<{ id: string; action: string }>
      expect(perms).toMatchObject([{ action: "shell" }])

      expect((await call("POST", `/api/session/${sid}/permission/${perms[0]!.id}/reply`, { decision: "once" })).status).toBe(204)
      await waitUntil(() => events.some((e) => e.type === "session.execution.succeeded"))

      const messages = (await call("GET", `/api/session/${sid}/message`)).body.data
      expect(messages[0]).toMatchObject({
        type: "assistant",
        finish: "stop",
        content: [
          { type: "tool", name: "bash", state: { status: "completed", content: [{ type: "text", text: "ok\n" }] } },
          { type: "text", text: "Codex done." },
        ],
      })
    })
  })

  test("OpenCode driver over real loopback HTTP + SSE: prompt -> permission reply -> streamed text", async () => {
    const enc = new TextEncoder()
    const sse = new Set<ReadableStreamDefaultController<Uint8Array>>()
    const emit = (type: string, data: Record<string, unknown>) => {
      const frame = enc.encode(`data: ${JSON.stringify({ id: crypto.randomUUID(), created: Date.now(), type, data })}\n\n`)
      for (const ctrl of sse) ctrl.enqueue(frame)
    }

    const server: ReturnType<typeof Bun.serve> = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req): Promise<Response> => {
        const url = new URL(req.url)
        if (req.method === "GET" && url.pathname === "/api/info") {
          return Response.json({ version: "2.5.1", pid: process.pid, urls: [`http://127.0.0.1:${server.port}`], paths: { tmp: "/tmp" } })
        }
        if (req.method === "GET" && url.pathname === "/api/event") {
          let ctrl!: ReadableStreamDefaultController<Uint8Array>
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              ctrl = controller
              sse.add(controller)
              controller.enqueue(enc.encode(`data: ${JSON.stringify({ id: "c", created: Date.now(), type: "server.connected", data: {} })}\n\n`))
            },
            cancel() {
              sse.delete(ctrl)
            },
          })
          return new Response(stream, { headers: { "content-type": "text/event-stream" } })
        }
        if (req.method === "POST" && url.pathname === "/api/session") {
          return Response.json({
            data: {
              id: "oc-ses-1",
              projectID: "p1",
              agent: "build",
              model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: Date.now(), updated: Date.now() },
              location: { directory: "/p" },
            },
          })
        }
        if (req.method === "POST" && url.pathname === "/api/session/oc-ses-1/prompt") {
          const payload = (await req.json()) as { id?: string; text?: string }
          queueMicrotask(() => {
            emit("session.execution.started", { sessionID: "oc-ses-1" })
            emit("permission.asked", {
              id: "oc-perm-1",
              sessionID: "oc-ses-1",
              action: "bash",
              resources: ["ls"],
              always: ["ls"],
              metadata: { command: "ls" },
            })
          })
          return Response.json({
            data: { id: payload.id ?? "inb_1", type: "user", time: { created: Date.now() }, delivery: "steer", payload: { text: payload.text ?? "" } },
          })
        }
        if (req.method === "POST" && url.pathname === "/api/session/oc-ses-1/permission/oc-perm-1/reply") {
          const body = (await req.json()) as { decision?: string }
          queueMicrotask(() => {
            emit("session.text.started", { sessionID: "oc-ses-1", assistantMessageID: "a1", ordinal: 0 })
            emit("session.text.delta", { sessionID: "oc-ses-1", assistantMessageID: "a1", ordinal: 0, delta: `oc:${body.decision}` })
            emit("session.text.ended", { sessionID: "oc-ses-1", assistantMessageID: "a1", ordinal: 0, text: `oc:${body.decision}` })
            emit("session.execution.succeeded", { sessionID: "oc-ses-1" })
          })
          return new Response(null, { status: 204 })
        }
        if (req.method === "POST" && /^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
        if (req.method === "PATCH" && /^\/api\/session\/[^/]+$/.test(url.pathname)) return new Response(null, { status: 204 })
        if (req.method === "GET" && url.pathname === "/api/command") return Response.json({ data: [] })
        if (req.method === "GET" && url.pathname === "/api/skill") return Response.json({ data: [] })
        return Response.json({ data: [] })
      },
    })

    try {
      const baseUrl = `http://127.0.0.1:${server.port}`
      const driver = new OpenCodeDriver({
        executable: () => "/usr/bin/opencode",
        catalogPollMs: 5,
        catalogTimeoutMs: 200,
        sseReadyMs: 500,
        connect: async () => {
          let running = true
          let resolveExit!: (v: { code: number | null; stderr: string }) => void
          const exited = new Promise<{ code: number | null; stderr: string }>((r) => (resolveExit = r))
          return {
            url: baseUrl,
            password: "test",
            client: OpenCode.make({ baseUrl }),
            get running() {
              return running
            },
            exited,
            close: async () => {
              if (!running) return
              running = false
              resolveExit({ code: 0, stderr: "" })
            },
          }
        },
      })

      await withStack([driver], async ({ call, events }) => {
        const created = await call("POST", "/api/session", { model: { providerID: "opencode", id: "anthropic/claude-sonnet-4-6" } })
        expect(created.status).toBe(200)
        const sid = created.body.data.id as string

        expect((await call("POST", `/api/session/${sid}/prompt`, { id: "msg_1", text: "check" })).status).toBe(200)
        await waitUntil(() => events.some((e) => e.type === "permission.asked"))
        const perms = (await call("GET", `/api/session/${sid}/permission`)).body.data as Array<{ id: string; action: string }>
        expect(perms).toHaveLength(1)

        expect((await call("POST", `/api/session/${sid}/permission/${perms[0]!.id}/reply`, { decision: "once" })).status).toBe(204)
        await waitUntil(() => events.some((e) => e.type === "session.execution.succeeded"))

        const messages = (await call("GET", `/api/session/${sid}/message`)).body.data
        expect(messages[0]).toMatchObject({
          type: "assistant",
          finish: "stop",
          content: [{ type: "text", text: "oc:once" }],
        })
      })
    } finally {
      for (const ctrl of sse) {
        try {
          ctrl.close()
        } catch {}
      }
      await server.stop()
    }
  })
})
