// Cross-layer integration tests: Core -> LiveSession -> real harness drivers
// across ACP over real stdio pipes (CustomAcpDriver + OpenCodeDriver) and Codex JSON-RPC over real stdio pipes.
import { describe, expect, test } from "bun:test"
import path from "node:path"
import { Core } from "../src/core"
import type { CoreEvent } from "../src/diff"
import type { Driver } from "../src/driver"
import { CodexDriver } from "../src/drivers/codex"
import { CustomAcpDriver } from "../src/drivers/custom-acp"
import { OpenCodeDriver } from "../src/drivers/opencode"
import { StdioRpc } from "../src/drivers/stdio-rpc"
import { tmpdir, waitUntil } from "./fixture"

async function withStack(
  drivers: ReadonlyArray<Driver>,
  run: (ctx: {
    readonly project: string
    readonly core: Core
    readonly events: CoreEvent[]
  }) => Promise<void>,
) {
  await using root = tmpdir("mi-int-root-")
  await using project = tmpdir("mi-int-proj-")
  const core = new Core({
    dataDir: root.path,
    configFile: path.join(root.path, "config.json"),
    log: () => {},
    drivers,
    flushMs: 0,
  })
  const events: CoreEvent[] = []
  const unsub = core.subscribe((batch) => {
    for (const event of batch) events.push(event)
  })
  try {
    await run({ project: project.path, core, events })
  } finally {
    unsub()
    await core.close()
  }
}

describe("Core -> real harness drivers", () => {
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

    await withStack([driver], async ({ project, core, events }) => {
      const created = core.create({ directory: project, harness: "acp-int", model: "default", mode: "ask" })
      const sid = created.id

      await core.prompt(sid, { id: "msg_1", text: "list files", files: [], delivery: "steer" })
      await waitUntil(() => events.some((e) => e.type === "permission.asked"))
      const perms = core.permissions(sid)
      expect(perms).toMatchObject([{ action: "shell" }])

      expect(core.session(sid).reply(perms[0]!.id, { decision: "once" })).toBe(true)
      await waitUntil(() => events.some((e) => e.type === "session.execution.succeeded"))

      const messages = core.messages(sid)
      expect(messages).toHaveLength(2)
      expect(messages[1]).toMatchObject({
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

    await withStack([driver], async ({ project, core, events }) => {
      const created = core.create({ directory: project, harness: "codex", model: "gpt-5.4", mode: "ask" })
      const sid = created.id

      await core.prompt(sid, { id: "msg_1", text: "run echo", files: [], delivery: "steer" })
      await waitUntil(() => events.some((e) => e.type === "permission.asked"))
      const perms = core.permissions(sid)
      expect(perms).toMatchObject([{ action: "shell" }])

      expect(core.session(sid).reply(perms[0]!.id, { decision: "once" })).toBe(true)
      await waitUntil(() => events.some((e) => e.type === "session.execution.succeeded"))

      const messages = core.messages(sid)
      expect(messages[1]).toMatchObject({
        type: "assistant",
        finish: "stop",
        content: [
          { type: "tool", name: "bash", state: { status: "completed", content: [{ type: "text", text: "ok\n" }] } },
          { type: "text", text: "Codex done." },
        ],
      })
    })
  })

  test("OpenCode ACP driver over real stdio pipes: permission gate -> reply -> assistant response", async () => {
    const openCodeChild = `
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
            send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } }, _meta: { steering: { supported: true } }, agentInfo: { name: "OpenCode", version: "2.6.7" } } });
          } else if (msg.method === "session/new") {
            send({ id: msg.id, result: { sessionId: "oc-ses-1", configOptions: [] } });
          } else if (msg.method === "session/prompt") {
            promptId = msg.id;
            send({
              method: "session/update",
              params: { sessionId: "oc-ses-1", update: { sessionUpdate: "tool_call", toolCallId: "oc-t1", name: "shell", title: "ls", kind: "execute", status: "in_progress", rawInput: { command: "ls" } } },
            });
            send({
              id: "oc-perm-1",
              method: "session/request_permission",
              params: {
                sessionId: "oc-ses-1",
                toolCall: { toolCallId: "oc-t1", name: "shell", title: "ls", kind: "execute", status: "pending", rawInput: { command: "ls" } },
                options: [
                  { optionId: "once", name: "Allow once", kind: "allow_once" },
                  { optionId: "reject", name: "Reject", kind: "reject_once" },
                ],
              },
            });
          } else if (msg.id === "oc-perm-1" && promptId !== null) {
            const picked = msg.result?.outcome?.optionId ?? "unknown";
            send({
              method: "session/update",
              params: { sessionId: "oc-ses-1", update: { sessionUpdate: "tool_call_update", toolCallId: "oc-t1", status: "completed", rawOutput: { metadata: { exit: 0 } } } },
            });
            send({
              method: "session/update",
              params: { sessionId: "oc-ses-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "oc:" + picked } } },
            });
            send({ id: promptId, result: { stopReason: "end_turn" } });
            promptId = null;
          }
        }
      });
    `

    class TestOpenCodeDriver extends OpenCodeDriver {
      override args() {
        return ["-e", openCodeChild]
      }
    }
    const driver = new TestOpenCodeDriver({ executable: () => process.execPath, killTimeoutMs: 50 })

    await withStack([driver], async ({ project, core, events }) => {
      const created = core.create({ directory: project, harness: "opencode", model: "anthropic/claude-sonnet-4-6", mode: "ask" })
      const sid = created.id

      await core.prompt(sid, { id: "msg_1", text: "check", files: [], delivery: "steer" })
      await waitUntil(() => events.some((e) => e.type === "permission.asked"))
      const perms = core.permissions(sid)
      expect(perms).toHaveLength(1)

      expect(core.session(sid).reply(perms[0]!.id, { decision: "once" })).toBe(true)
      await waitUntil(() => events.some((e) => e.type === "session.execution.succeeded"))

      const messages = core.messages(sid)
      expect(messages[1]).toMatchObject({
        type: "assistant",
        finish: "stop",
        content: expect.arrayContaining([{ type: "text", text: "oc:once" }]),
      })
    })
  })
})
