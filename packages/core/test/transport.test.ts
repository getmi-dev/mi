// Real subprocess stdio transport tests: LineProcess framing/stderr/SIGKILL, StdioRpc JSON-RPC 2.0
// round-trips/errors/timeouts/crashes, and ACP jsonLines + spawnLink over real stdio pipes.
import { describe, expect, test } from "bun:test"
import { jsonLines } from "../src/drivers/acp"
import { CustomAcpDriver } from "../src/drivers/custom-acp"
import { LineProcess, StdioRpc, StdioRpcError } from "../src/drivers/stdio-rpc"
import { createTestHost } from "./driver-testkit"
import { tmpdir, waitUntil } from "./fixture"

const enc = new TextEncoder()
const dec = new TextDecoder()

async function collectJsonLines(chunks: ReadonlyArray<Uint8Array>, maxLineBytes?: number): Promise<string[]> {
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  const out: string[] = []
  for await (const chunk of jsonLines(input, maxLineBytes)) out.push(dec.decode(chunk))
  return out
}

describe("LineProcess (real stdio subprocess)", () => {
  test("frames chunked UTF-8, CRLF, and trailing EOF lines, and bounds stderr tail to 4 KB", async () => {
    using dir = tmpdir("mi-lineproc-")
    const lines: string[] = []
    let exit: { code: number | null; stderr: string } | undefined
    const script = `
      const euro = Buffer.from("café 🚀", "utf8");
      process.stdout.write(euro.subarray(0, 4));
      await Bun.sleep(5);
      process.stdout.write(euro.subarray(4));
      process.stdout.write("\\r\\nsecond\\n");
      process.stderr.write("a".repeat(5000) + "TAIL_END");
      process.stdout.write("trailing-without-newline");
    `
    const proc = new LineProcess({
      label: "test",
      command: [process.execPath, "-e", script],
      cwd: dir.path,
      onLine: (line) => lines.push(line),
      onExit: (code, stderr) => {
        exit = { code, stderr }
      },
    })

    await waitUntil(() => exit !== undefined)
    expect(lines).toEqual(["café 🚀", "second", "trailing-without-newline"])
    expect(exit?.code).toBe(0)
    expect(exit?.stderr.length).toBe(4_000)
    expect(exit?.stderr.endsWith("TAIL_END")).toBe(true)
    expect(proc.running).toBe(false)
  })

  test("drops lines exceeding maxLineBytes without corrupting subsequent lines", async () => {
    using dir = tmpdir("mi-lineproc-max-")
    const lines: string[] = []
    const logs: string[] = []
    let done = false
    const script = `
      process.stdout.write("before\\n");
      process.stdout.write("x".repeat(200) + "\\n");
      process.stdout.write("y".repeat(50));
      await Bun.sleep(5);
      process.stdout.write("y".repeat(50) + "\\n");
      process.stdout.write("after\\n");
    `
    new LineProcess({
      label: "big",
      command: [process.execPath, "-e", script],
      cwd: dir.path,
      maxLineBytes: 64,
      onLine: (line) => lines.push(line),
      onExit: () => {
        done = true
      },
      log: (message) => logs.push(message),
    })

    await waitUntil(() => done)
    expect(lines).toEqual(["before", "after"])
    expect(logs.some((msg) => msg.includes("exceeded size limit"))).toBe(true)
  })

  test("close() escalates SIGTERM to SIGKILL when a child ignores SIGTERM", async () => {
    using dir = tmpdir("mi-lineproc-kill-")
    let ready = false
    let exited = false
    const script = `
      process.on("SIGTERM", () => {});
      process.stdout.write("ready\\n");
      setInterval(() => {}, 1000);
    `
    const proc = new LineProcess({
      label: "stubborn",
      command: [process.execPath, "-e", script],
      cwd: dir.path,
      killTimeoutMs: 50,
      onLine: (line) => {
        if (line === "ready") ready = true
      },
      onExit: () => {
        exited = true
      },
    })

    await waitUntil(() => ready)
    await proc.close()
    await waitUntil(() => exited)
    expect(proc.running).toBe(false)
  })
})

describe("StdioRpc (real JSON-RPC 2.0 over stdio)", () => {
  const peerScript = `
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\\n")) >= 0) {
        const raw = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!raw) continue;
        const msg = JSON.parse(raw);
        if (msg.method === "echo") {
          process.stdout.write("not json noise\\n");
          process.stdout.write("[]\\n");
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { got: msg.params, version: msg.jsonrpc ?? null } }) + "\\n");
        } else if (msg.method === "fail") {
          process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: "method missing" } }) + "\\n");
        } else if (msg.method === "pingClient") {
          process.stdout.write(JSON.stringify({ id: "srv-1", method: "client/ask", params: msg.params }) + "\\n");
          process.stdout.write(JSON.stringify({ id: msg.id, result: { asked: true } }) + "\\n");
        } else if (msg.method === "hang") {
          // intentionally never replies
        } else if (msg.method === "crash") {
          process.stderr.write("fatal boom");
          process.exit(7);
        } else if (msg.method === "notifyMe") {
          process.stdout.write(JSON.stringify({ method: "peer/event", params: msg.params }) + "\\n");
        } else if (msg.id === "srv-1") {
          process.stdout.write(JSON.stringify({ method: "client/reply-seen", params: { result: msg.result, error: msg.error } }) + "\\n");
        }
      }
    });
  `

  test("round-trips requests, server->client requests (ok + error), notifications, timeouts, and child crash", async () => {
    using dir = tmpdir("mi-stdiorpc-")
    const notifications: Array<{ method: string; params: unknown }> = []
    let exit: { code: number | null; stderr: string } | undefined

    const rpc = new StdioRpc({
      label: "Peer",
      jsonrpcVersion: true,
      command: [process.execPath, "-e", peerScript],
      cwd: dir.path,
      onNotification: (method, params) => notifications.push({ method, params }),
      onRequest: async (method, params) => {
        if (method === "client/ask" && (params as { fail?: boolean })?.fail) throw new Error("declined")
        return { ok: true, echo: params }
      },
      onExit: (code, stderr) => {
        exit = { code, stderr }
      },
    })

    try {
      expect(await rpc.request("echo", { hello: "world" })).toEqual({ got: { hello: "world" }, version: "2.0" })
      await expect(rpc.request("fail", {})).rejects.toThrow(StdioRpcError)

      // Bidirectional server -> client request (success + thrown error).
      await rpc.request("pingClient", { value: 42 })
      await waitUntil(() => notifications.some((n) => n.method === "client/reply-seen"))
      expect(notifications.find((n) => n.method === "client/reply-seen")?.params).toEqual({
        result: { ok: true, echo: { value: 42 } },
      })

      notifications.length = 0
      await rpc.request("pingClient", { fail: true })
      await waitUntil(() => notifications.some((n) => n.method === "client/reply-seen"))
      expect(notifications.find((n) => n.method === "client/reply-seen")?.params).toMatchObject({
        error: { code: -32000, message: "declined" },
      })

      // One-way notification -> peer notification back.
      rpc.notify("notifyMe", { ping: 1 })
      await waitUntil(() => notifications.some((n) => n.method === "peer/event"))
      expect(notifications.find((n) => n.method === "peer/event")?.params).toEqual({ ping: 1 })

      // Per-request timeout and AbortSignal cancellation.
      await expect(rpc.request("hang", {}, 40)).rejects.toThrow(/timed out: hang \(40ms\)/)
      const ac = new AbortController()
      const abortedReq = rpc.request("hang", {}, undefined, ac.signal)
      ac.abort()
      await expect(abortedReq).rejects.toThrow(/request aborted: hang/)
      await expect(rpc.request("hang", {}, undefined, AbortSignal.abort())).rejects.toThrow(/request aborted: hang/)

      // Mid-flight crash rejects pending requests and reports exit code + stderr.
      const inFlight = rpc.request("hang", {})
      rpc.notify("crash")
      await expect(inFlight).rejects.toThrow(/Peer exited \(code 7\): fatal boom/)
      await waitUntil(() => exit !== undefined)
      expect(exit).toEqual({ code: 7, stderr: "fatal boom" })
      await expect(rpc.request("echo", {})).rejects.toThrow(/not running/)
    } finally {
      await rpc.close()
    }
  })

  test("Content-Length framing handles split UTF-8, coalesced/LF frames, noise, oversized drops, and bidirectional RPC", async () => {
    using dir = tmpdir("mi-stdio-cl-")
    const notifications: Array<{ method: string; params: unknown }> = []
    const logs: string[] = []
    let exited = false

    const framedHelper = `
      const encode = (obj, extra = "", sep = "\\r\\n\\r\\n", name = "Content-Length") => {
        const body = Buffer.from(JSON.stringify(obj), "utf8");
        return Buffer.concat([Buffer.from(extra + name + ": " + body.length + sep, "utf8"), body]);
      };
      const send = (obj, extra, sep, name) => process.stdout.write(encode(obj, extra, sep, name));
    `
    const streamScript = `
      ${framedHelper}
      const m1 = Buffer.concat([
        Buffer.from("Banner noise\\n", "utf8"),
        encode({ jsonrpc: "2.0", method: "utf8", params: { text: "café 🚀 日本語" } }, "Content-Type: application/json\\r\\n", "\\r\\n\\r\\n", "content-length"),
      ]);
      const cut = m1.indexOf(Buffer.from("🚀", "utf8")) + 2;
      process.stdout.write(m1.subarray(0, cut));
      await Bun.sleep(10);
      const m2 = encode({ jsonrpc: "2.0", method: "coalesced", params: { i: 1 } });
      const m3 = encode({ jsonrpc: "2.0", method: "lf", params: { i: 2 } }, "", "\\n\\n");
      const huge = encode({ jsonrpc: "2.0", method: "huge", params: { pad: "x".repeat(200) } });
      process.stdout.write(Buffer.concat([m1.subarray(cut), m2, m3, huge.subarray(0, 70)]));
      await Bun.sleep(10);
      process.stdout.write(Buffer.concat([huge.subarray(70), encode({ jsonrpc: "2.0", method: "after", params: { ok: true } })]));
    `

    new StdioRpc({
      label: "Framed",
      framing: "content-length",
      jsonrpcVersion: true,
      maxLineBytes: 120,
      command: [process.execPath, "-e", streamScript],
      cwd: dir.path,
      onNotification: (method, params) => notifications.push({ method, params }),
      onRequest: async () => ({}),
      onExit: () => {
        exited = true
      },
      log: (message) => logs.push(message),
    })

    await waitUntil(() => exited)
    expect(notifications).toEqual([
      { method: "utf8", params: { text: "café 🚀 日本語" } },
      { method: "coalesced", params: { i: 1 } },
      { method: "lf", params: { i: 2 } },
      { method: "after", params: { ok: true } },
    ])
    expect(logs.some((msg) => msg.includes("exceeded size limit"))).toBe(true)

    const peerScript = `
      ${framedHelper}
      let buf = Buffer.alloc(0);
      process.stdin.on("data", (chunk) => {
        buf = Buffer.concat([buf, Buffer.from(chunk)]);
        for (;;) {
          const sep = buf.indexOf("\\r\\n\\r\\n");
          if (sep < 0) break;
          const m = /content-length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("utf8"));
          if (!m) { buf = buf.subarray(sep + 4); continue; }
          const len = Number.parseInt(m[1], 10), start = sep + 4;
          if (buf.length < start + len) break;
          const msg = JSON.parse(buf.subarray(start, start + len).toString("utf8"));
          buf = buf.subarray(start + len);
          if (msg.method === "echo") send({ jsonrpc: "2.0", id: msg.id, result: { got: msg.params, v: msg.jsonrpc } });
          else if (msg.method === "fail") send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "missing" } });
        }
      });
    `
    const rpc = new StdioRpc({
      label: "Framed",
      framing: "content-length",
      jsonrpcVersion: true,
      command: [process.execPath, "-e", peerScript],
      cwd: dir.path,
      onNotification: () => {},
      onRequest: async () => ({}),
      onExit: () => {},
    })
    try {
      expect(await rpc.request("echo", { hello: "café 🚀" })).toEqual({ got: { hello: "café 🚀" }, v: "2.0" })
      await expect(rpc.request("fail")).rejects.toBeInstanceOf(StdioRpcError)
    } finally {
      await Promise.all([rpc.close(), rpc.close()])
    }
  })
})

describe("ACP stdio transport (jsonLines + real spawnLink)", () => {
  test("jsonLines strips non-JSON banners, reassembles chunks, flushes EOF, and drops oversized lines", async () => {
    const out = await collectJsonLines(
      [
        enc.encode("Sign in at https://example.com/auth\n"),
        enc.encode('  {"id":1'),
        enc.encode(',"ok":true}\r\n'),
        enc.encode(`{"huge":"${"x".repeat(120)}"}\n`),
        enc.encode(`{"split":"${"y".repeat(45)}`),
        enc.encode(`${"y".repeat(45)}"}\n`),
        enc.encode("plain warning\n"),
        enc.encode('{"id":2,"tail":true}'),
      ],
      64,
    )
    expect(out).toEqual(['  {"id":1,"ok":true}\r\n', '{"id":2,"tail":true}'])
  })

  test("CustomAcpDriver runs a full initialize -> session/new -> permission -> prompt turn over real stdio pipes", async () => {
    using dir = tmpdir("mi-acp-stdio-")
    const acpChild = `
      // Non-JSON banner on stdout must be stripped by jsonLines before ACP ndjson framing.
      process.stdout.write("Starting ACP harness v1.0...\\n");
      let buf = "";
      let pendingPromptId = null;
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
            send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "stdio-acp", version: "1.0" } } });
          } else if (msg.method === "session/new") {
            send({ id: msg.id, result: { sessionId: "acp-stdio-1", configOptions: [] } });
          } else if (msg.method === "session/prompt") {
            pendingPromptId = msg.id;
            send({
              method: "session/update",
              params: {
                sessionId: "acp-stdio-1",
                update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run echo", kind: "execute", status: "in_progress", rawInput: { command: "echo hi" } },
              },
            });
            send({
              id: "perm-1",
              method: "session/request_permission",
              params: {
                sessionId: "acp-stdio-1",
                toolCall: { toolCallId: "t1", title: "Run echo", kind: "execute", status: "pending", rawInput: { command: "echo hi" } },
                options: [
                  { optionId: "once", name: "Allow once", kind: "allow_once" },
                  { optionId: "no", name: "Reject", kind: "reject_once" },
                ],
              },
            });
          } else if (msg.id === "perm-1" && pendingPromptId !== null) {
            const outcome = msg.result?.outcome?.optionId ?? "none";
            send({
              method: "session/update",
              params: {
                sessionId: "acp-stdio-1",
                update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "hi" } }] },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId: "acp-stdio-1",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "permitted:" + outcome } },
              },
            });
            send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
            pendingPromptId = null;
          }
        }
      });
    `

    const driver = new CustomAcpDriver(
      {
        id: "stdio-acp",
        name: "Stdio ACP",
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
    const { host, events, permissions } = createTestHost({ answer: { allow: true } })
    const session = driver.start({ directory: dir.path, model: "default", agent: "build", access: "project" }, host)
    try {
      await session.prompt({ id: "msg_1", text: "say hi", files: [] })
      await waitUntil(() => events.some((event) => event.type === "turn.completed"))

      expect(session.nativeId).toBe("acp-stdio-1")
      expect(permissions).toEqual(['bash:{"command":"echo hi"}'])
      expect(events.find((event) => event.type === "text.delta")).toMatchObject({ type: "text.delta", delta: "permitted:once" })
      expect(events.find((event) => event.type === "turn.completed")).toMatchObject({ outcome: "succeeded" })
    } finally {
      await session.close()
    }
  })
})
