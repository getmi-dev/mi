import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { PiDriver, type PiRpcClient, type PiRpcConnectOptions, type PiRuntime } from "../src/drivers/pi"
import { subjectFor } from "../src/subject"
import { createTestHost, SAMPLE_MCP_SERVERS, SAMPLE_USER_AGENT, testNotInstalledContract } from "./driver-testkit"
import { settle } from "./fake-driver"

interface ScriptedPiOptions {
  readonly state?: Record<string, unknown>
  readonly models?: ReadonlyArray<Record<string, unknown>>
  readonly commands?: ReadonlyArray<Record<string, unknown>>
  readonly entries?: ReadonlyArray<Record<string, unknown>>
  readonly forkFile?: string
  readonly failProbeWithoutNoApprove?: boolean
  readonly onRequest?: (command: Record<string, unknown>, fake: ScriptedPi) => unknown | Promise<unknown>
}

class ScriptedPi implements PiRpcClient {
  running = true
  readonly requests: Array<Record<string, unknown>> = []
  readonly sent: Array<Record<string, unknown>> = []
  closed = false

  constructor(
    readonly connectOptions: PiRpcConnectOptions,
    private readonly options: ScriptedPiOptions = {},
  ) {}

  emit(event: Record<string, unknown>) {
    this.connectOptions.onEvent(event)
  }

  exit(code: number | null = 0, stderr = "") {
    this.running = false
    this.connectOptions.onExit(code, stderr)
  }

  async request<T = unknown>(command: Record<string, unknown>): Promise<T> {
    if (!this.running) throw new Error("Pi is not running")
    this.requests.push(command)
    if (
      this.options.failProbeWithoutNoApprove &&
      command.type === "get_state" &&
      !this.connectOptions.command.includes("--no-approve")
    ) {
      this.exit(1, "startup trust dialog closed")
      throw new Error("Pi exited (code 1)")
    }
    if (this.options.onRequest) {
      const custom = await this.options.onRequest(command, this)
      if (custom !== undefined) return custom as T
    }
    switch (command.type) {
      case "get_state":
        return (this.options.state ?? {
          sessionFile: "/tmp/pi-sessions/session-1.jsonl",
          sessionId: "sess-1",
          thinkingLevel: "medium",
          model: { provider: "anthropic", id: "claude-sonnet-4", contextWindow: 200_000 },
        }) as T
      case "get_available_models":
        return {
          models: this.options.models ?? [
            {
              provider: "anthropic",
              id: "claude-sonnet-4",
              name: "Claude Sonnet 4",
              reasoning: true,
              contextWindow: 200_000,
              thinkingLevelMap: { off: null, low: "low", medium: "medium", high: "high", max: "max" },
            },
            {
              provider: "openai",
              id: "gpt-5",
              name: "GPT-5",
              reasoning: false,
              contextWindow: 128_000,
            },
          ],
        } as T
      case "get_commands":
        return {
          commands: this.options.commands ?? [
            { name: "stats", description: "Show stats", source: "extension" },
            { name: "skill:deploy-prod", description: "Deploy production release", source: "skill" },
          ],
        } as T
      case "get_entries":
        return {
          entries: this.options.entries ?? [],
          leafId: (this.options.entries?.at(-1)?.id as string | undefined) ?? null,
        } as T
      case "fork":
        return { cancelled: false } as T
      case "clear_queue":
        return { steering: [], followUp: [] } as T
      default:
        return {} as T
    }
  }

  send(command: Record<string, unknown>): boolean {
    if (!this.running) return false
    this.sent.push(command)
    return true
  }

  async close() {
    this.running = false
    this.closed = true
  }
}

function makePiRuntime(
  createFake: (options: PiRpcConnectOptions) => ScriptedPi,
  extra: Partial<PiRuntime> = {},
) {
  const connects: PiRpcConnectOptions[] = []
  const fakes: ScriptedPi[] = []
  const runtime: PiRuntime = {
    executable: () => "/usr/bin/pi",
    runCommand: async () => ({ code: 0, stdout: "1.10.0\n", stderr: "" }),
    connect: (options) => {
      connects.push(options)
      const fake = createFake(options)
      fakes.push(fake)
      return fake
    },
    ...extra,
  }
  return { runtime, connects, fakes, lastFake: () => fakes.at(-1)! }
}

const tempDirs: string[] = []
function makeTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mi-pi-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

testNotInstalledContract("PiDriver", () => new PiDriver({ executable: () => undefined }), "pi")

describe("PiDriver status probe", () => {
  test("reports version, models with thinking variants, default model, and commands/skills", async () => {
    const { runtime, connects } = makePiRuntime((opts) => new ScriptedPi(opts))
    const driver = new PiDriver(runtime)
    const status = await driver.status()

    expect(connects[0]?.command).toEqual(["/usr/bin/pi", "--mode", "rpc", "--no-session", "--offline"])
    expect(status).toMatchObject({
      installed: true,
      version: "1.10.0",
      signedIn: true,
      defaultModel: "anthropic/claude-sonnet-4",
      models: [
        {
          id: "anthropic/claude-sonnet-4",
          name: "Claude Sonnet 4",
          variants: ["minimal", "low", "medium", "high", "max"],
          defaultVariant: "medium",
          contextWindow: 200_000,
        },
        {
          id: "openai/gpt-5",
          name: "GPT-5",
          contextWindow: 128_000,
        },
      ],
      commands: [
        { name: "stats", description: "Show stats" },
        { name: "deploy-prod", description: "Deploy production release", skill: true },
      ],
    })
    expect(status.problem).toBeUndefined()
  })

  test("reports signedIn: false and helpful problem when no models are configured", async () => {
    const { runtime } = makePiRuntime((opts) => new ScriptedPi(opts, { models: [], state: { sessionId: "s" } }))
    const driver = new PiDriver(runtime)
    const status = await driver.status()

    expect(status.installed).toBe(true)
    expect(status.signedIn).toBe(false)
    expect(status.models).toEqual([])
    expect(status.problem).toContain("pi auth login")
  })

  test("retries probe with --no-approve if initial startup fails", async () => {
    const { runtime, connects } = makePiRuntime(
      (opts) => new ScriptedPi(opts, { failProbeWithoutNoApprove: true }),
    )
    const driver = new PiDriver(runtime)
    const status = await driver.status()

    expect(status.signedIn).toBe(true)
    expect(connects).toHaveLength(2)
    expect(connects[1]?.command).toContain("--no-approve")
  })
})

describe("PiSession turns, streaming, tools, and attachments", () => {
  test("streams thinking, text, tools (bash/edit/find/mcp), usage, and completes turn", async () => {
    const { runtime, lastFake } = makePiRuntime(
      (opts) =>
        new ScriptedPi(opts, {
          onRequest: (cmd, fake) => {
            if (cmd.type !== "prompt") return undefined
            queueMicrotask(() => {
              fake.emit({ type: "agent_start" })
              fake.emit({ type: "message_start", message: { role: "user" } })
              fake.emit({ type: "message_start", message: { role: "assistant" } })
              fake.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } })
              fake.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Let me check" } })
              fake.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, thinking: "Let me check" } })
              fake.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls -la" } })
              fake.emit({ type: "tool_execution_update", toolCallId: "t1", toolName: "bash", partialResult: { content: [{ type: "text", text: "README.md\n" }] } })
              fake.emit({
                type: "tool_execution_end",
                toolCallId: "t1",
                toolName: "bash",
                isError: false,
                result: { content: [{ type: "text", text: "README.md\n" }], details: { exitCode: 0 } },
              })
              fake.emit({
                type: "tool_execution_start",
                toolCallId: "t2",
                toolName: "edit",
                args: { path: "@src/a.ts", oldText: "old\n", newText: "new\n" },
              })
              fake.emit({
                type: "tool_execution_end",
                toolCallId: "t2",
                toolName: "edit",
                isError: false,
                result: { content: [{ type: "text", text: "Updated src/a.ts" }] },
              })
              fake.emit({ type: "tool_execution_start", toolCallId: "t3", toolName: "find", args: { pattern: "*.ts", path: "src" } })
              fake.emit({
                type: "tool_execution_end",
                toolCallId: "t3",
                toolName: "find",
                isError: false,
                result: { content: [{ type: "text", text: "src/a.ts" }] },
              })
              fake.emit({ type: "tool_execution_start", toolCallId: "t4", toolName: "mcp__fs__list", args: { dir: "." } })
              fake.emit({
                type: "tool_execution_end",
                toolCallId: "t4",
                toolName: "mcp__fs__list",
                isError: false,
                result: { content: [{ type: "text", text: "ok" }] },
              })
              fake.emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 1 } })
              fake.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "All " } })
              fake.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "done." } })
              fake.emit({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "All done." } })
              fake.emit({
                type: "message_end",
                message: {
                  role: "assistant",
                  provider: "anthropic",
                  model: "claude-sonnet-4",
                  stopReason: "stop",
                  usage: { input: 100, output: 40, cacheRead: 20, cacheWrite: 5, reasoning: 10, cost: { total: 0.012 } },
                },
              })
              fake.emit({ type: "agent_end", messages: [] })
            })
            return {}
          },
        }),
    )

    const driver = new PiDriver(runtime)
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/repo", model: "default", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "Check repo", files: [] })
    await Bun.sleep(10)

    expect(session.nativeId).toBe("/tmp/pi-sessions/session-1.jsonl")
    expect(events.find((e) => e.type === "native")).toEqual({ type: "native", id: "/tmp/pi-sessions/session-1.jsonl" })
    expect(events.find((e) => e.type === "reasoning.done")).toMatchObject({ text: "Let me check" })
    expect(events.find((e) => e.type === "text.done")).toMatchObject({ text: "All done." })

    const bashStart = events.find((e) => e.type === "tool.started" && e.call.id === "t1")
    expect(bashStart).toMatchObject({ call: { name: "bash", input: { command: "ls -la" } } })
    const bashUpdate = events.find((e) => e.type === "tool.updated" && e.id === "t1")
    expect(bashUpdate).toMatchObject({ metadata: { output: "README.md\n" } })
    const bashDone = events.find((e) => e.type === "tool.done" && e.id === "t1")
    expect(bashDone).toMatchObject({ output: "README.md\n", metadata: { exit: 0 } })

    const editStart = events.find((e) => e.type === "tool.started" && e.call.id === "t2")
    expect(editStart).toMatchObject({ call: { name: "edit", input: { path: "src/a.ts" } } })
    const editDone = events.find((e) => e.type === "tool.done" && e.id === "t2")
    expect(editDone).toMatchObject({
      metadata: { files: [expect.objectContaining({ filePath: "src/a.ts", additions: 1, deletions: 1 })] },
    })

    const findStart = events.find((e) => e.type === "tool.started" && e.call.id === "t3")
    expect(findStart).toMatchObject({ call: { name: "glob", input: { pattern: "*.ts", path: "src" } } })

    const mcpStart = events.find((e) => e.type === "tool.started" && e.call.id === "t4")
    expect(mcpStart).toMatchObject({ call: { name: "fs_list", native: { name: "mcp__fs__list" } } })

    expect(events.find((e) => e.type === "usage")).toEqual({
      type: "usage",
      context: { input: 100, output: 40, reasoning: 10, cache: { read: 20, write: 5 } },
      contextWindow: 200_000,
      cost: 0.012,
    })
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })
    expect(lastFake().requests.some((r) => r.type === "prompt" && r.message === "Check repo")).toBe(true)

    await session.close()
  })

  test("encodes image attachments as base64 on prompt and appends non-image paths", async () => {
    const dir = makeTempDir()
    const imgPath = path.join(dir, "pic.png")
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const { runtime, lastFake } = makePiRuntime((opts) => new ScriptedPi(opts))
    const driver = new PiDriver(runtime)
    const { host } = createTestHost()
    const session = driver.start({ directory: dir, model: "default", agent: "build", access: "project" }, host)

    await session.prompt({
      id: "p1",
      text: "Look at these",
      files: [
        { path: imgPath, mime: "image/png" },
        { path: "/repo/notes.txt", mime: "text/plain" },
      ],
    })

    const promptReq = lastFake().requests.find((r) => r.type === "prompt")
    expect(promptReq).toEqual({
      type: "prompt",
      message: "Look at these\n\n/repo/notes.txt",
      images: [{ type: "image", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"), mimeType: "image/png" }],
    })
    await session.close()
  })
})

describe("PiSession steering, abort, model/thinking config, and custom agent", () => {
  test("delivers mid-turn steer and drops unread steers on turn completion", async () => {
    const { runtime, lastFake } = makePiRuntime((opts) => new ScriptedPi(opts))
    const driver = new PiDriver(runtime)
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/repo", model: "default", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "Start", files: [] })
    const fake = lastFake()
    fake.emit({ type: "agent_start" })
    fake.emit({ type: "message_start", message: { role: "user" } })

    await session.prompt({ id: "steer-1", text: "Focus on tests", files: [] })
    await session.prompt({ id: "steer-2", text: "Also check docs", files: [] })

    expect(fake.requests.filter((r) => r.type === "steer").map((r) => r.message)).toEqual([
      "Focus on tests",
      "Also check docs",
    ])

    // First steer is read by Pi; second steer is unread when the turn ends.
    fake.emit({ type: "message_start", message: { role: "user" } })
    fake.emit({ type: "agent_end", messages: [] })

    expect(events).toContainEqual({ type: "prompt.delivered", promptId: "steer-1" })
    expect(events).toContainEqual({ type: "prompt.dropped", promptId: "steer-2" })
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })

    await session.close()
  })

  test("interrupt() clears queue, sends abort, cancels pending UI, and finishes interrupted", async () => {
    const { runtime, lastFake } = makePiRuntime(
      (opts) =>
        new ScriptedPi(opts, {
          onRequest: (cmd, fake) => {
            if (cmd.type === "abort") {
              queueMicrotask(() => fake.emit({ type: "agent_end", messages: [] }))
              return {}
            }
            return undefined
          },
        }),
    )
    const driver = new PiDriver(runtime)
    const { host, events } = createTestHost({
      onQuestion: (_form, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(undefined), { once: true })
        }),
    })
    const session = driver.start({ directory: "/repo", model: "default", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "Run", files: [] })
    const fake = lastFake()
    fake.emit({ type: "agent_start" })
    fake.emit({ type: "extension_ui_request", id: "ui-1", method: "input", title: "Need token" })
    await Bun.sleep(5)

    await session.interrupt()
    await Bun.sleep(10)

    expect(fake.requests.map((r) => r.type)).toContain("clear_queue")
    expect(fake.requests.map((r) => r.type)).toContain("abort")
    expect(fake.sent.filter((s) => s.type === "extension_ui_response" && s.id === "ui-1")).toEqual([
      { type: "extension_ui_response", id: "ui-1", cancelled: true },
    ])
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "interrupted" })

    await session.close()
  })

  test("configure() switches model and re-applies thinking level; plan mode passes --tools and customAgent passes --append-system-prompt", async () => {
    const { runtime, connects, lastFake } = makePiRuntime((opts) => new ScriptedPi(opts))
    const driver = new PiDriver(runtime)
    const { host, logs } = createTestHost()
    const session = driver.start(
      {
        directory: "/repo",
        model: "anthropic/claude-sonnet-4",
        variant: "high",
        agent: "plan",
        access: "project",
        customAgent: SAMPLE_USER_AGENT,
        mcpServers: SAMPLE_MCP_SERVERS,
      },
      host,
    )

    await session.prompt({ id: "p1", text: "Plan", files: [] })
    expect(connects[0]?.command).toEqual([
      "/usr/bin/pi",
      "--mode",
      "rpc",
      "-e",
      expect.stringContaining("mi-pi-gate"),
      "--tools",
      "read,grep,find,ls",
      "--append-system-prompt",
      SAMPLE_USER_AGENT.prompt,
    ])
    expect(logs.some((l) => l.message.includes("inline MCP servers"))).toBe(true)

    const fake = lastFake()
    expect(fake.requests).toContainEqual({ type: "set_thinking_level", level: "high" })
    fake.emit({ type: "agent_end", messages: [] })

    // Switching model re-applies thinking level because Pi resets thinking on set_model.
    await session.configure({ model: "openai/gpt-5" })
    expect(fake.requests).toContainEqual({ type: "set_model", provider: "openai", modelId: "gpt-5" })
    expect(fake.requests.filter((r) => r.type === "set_thinking_level")).toHaveLength(2)

    await session.configure({ variant: "low" })
    expect(fake.requests).toContainEqual({ type: "set_thinking_level", level: "low" })

    // Switching from plan -> build restarts Pi on the same --session with explicit build --tools.
    await session.configure({ agent: "build" })
    expect(fake.closed).toBe(true)
    await session.prompt({ id: "p2", text: "Build", files: [] })
    expect(connects[1]?.command).toEqual([
      "/usr/bin/pi",
      "--mode",
      "rpc",
      "--session",
      "/tmp/pi-sessions/session-1.jsonl",
      "-e",
      expect.stringContaining("mi-pi-gate"),
      "--tools",
      "+read,+bash,+edit,+write",
      "--append-system-prompt",
      SAMPLE_USER_AGENT.prompt,
    ])

    await session.close()
  })

  test("toggling plan -> build -> plan always passes explicit --tools so build restores read/bash/edit/write", async () => {
    const { runtime, connects, lastFake } = makePiRuntime((opts) => new ScriptedPi(opts))
    const driver = new PiDriver(runtime)
    const { host } = createTestHost()
    const session = driver.start({ directory: "/repo", model: "default", agent: "plan", access: "project" }, host)

    await session.prompt({ id: "p1", text: "Plan", files: [] })
    expect(connects[0]?.command).toEqual([
      "/usr/bin/pi",
      "--mode",
      "rpc",
      "-e",
      expect.stringContaining("mi-pi-gate"),
      "--tools",
      "read,grep,find,ls",
    ])
    lastFake().emit({ type: "agent_end", messages: [] })

    await session.configure({ agent: "build" })
    await session.prompt({ id: "p2", text: "Build", files: [] })
    expect(connects[1]?.command).toEqual([
      "/usr/bin/pi",
      "--mode",
      "rpc",
      "--session",
      "/tmp/pi-sessions/session-1.jsonl",
      "-e",
      expect.stringContaining("mi-pi-gate"),
      "--tools",
      "+read,+bash,+edit,+write",
    ])
    lastFake().emit({ type: "agent_end", messages: [] })

    await session.configure({ agent: "plan" })
    await session.prompt({ id: "p3", text: "Plan again", files: [] })
    expect(connects[2]?.command).toEqual([
      "/usr/bin/pi",
      "--mode",
      "rpc",
      "--session",
      "/tmp/pi-sessions/session-1.jsonl",
      "-e",
      expect.stringContaining("mi-pi-gate"),
      "--tools",
      "read,grep,find,ls",
    ])

    await session.close()
  })

  test("bridges Mi's builtInMi HTTP MCP server via MI_PI_MCP_URL in the -e extension without logging inline MCP warning", async () => {
    const { runtime, connects } = makePiRuntime((opts) => new ScriptedPi(opts))
    const driver = new PiDriver(runtime)
    const { host, logs } = createTestHost()
    const session = driver.start(
      {
        directory: "/repo",
        model: "default",
        agent: "build",
        access: "project",
        mcpServers: [{ type: "remote", name: "mi", builtInMi: true, url: "http://127.0.0.1:4321/mcp/tok123", headers: {} }],
      },
      host,
    )

    await session.prompt({ id: "p1", text: "Hi", files: [] })
    expect(connects[0]?.env?.MI_PI_MCP_URL).toBe("http://127.0.0.1:4321/mcp/tok123")
    expect(connects[0]?.command).toEqual(["/usr/bin/pi", "--mode", "rpc", "-e", expect.stringContaining("mi-pi-gate"), "--tools", "+read,+bash,+edit,+write"])
    expect(logs.some((l) => l.message.includes("inline MCP servers"))).toBe(false)
    await session.close()
  })

  test("normal build/plan session loads Mi's permission gate (-e) and never injects --system-prompt or --append-system-prompt", async () => {
    const { runtime, connects, lastFake } = makePiRuntime((opts) => new ScriptedPi(opts))
    const driver = new PiDriver(runtime)
    const { host, permissionCalls } = createTestHost({ answer: { allow: false, message: 'Blocked by Mi permission rule shell "rm *"' } })
    const session = driver.start({ directory: "/repo", model: "default", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "Hi", files: [] })
    expect(connects[0]?.command).toEqual(["/usr/bin/pi", "--mode", "rpc", "-e", expect.stringContaining("mi-pi-gate"), "--tools", "+read,+bash,+edit,+write"])
    expect(connects[0]?.command).not.toContain("--system-prompt")
    expect(connects[0]?.command).not.toContain("--append-system-prompt")

    // Built-in gate extension routes tool calls via mi:permission input request and gets the deny reason back.
    const fake = lastFake()
    fake.emit({
      type: "extension_ui_request",
      id: "ui-gate-1",
      method: "input",
      title: "mi:permission",
      placeholder: JSON.stringify({ toolName: "bash", toolCallId: "tc-1", input: { command: "rm -rf /tmp/x" } }),
    })
    await settle()
    expect(permissionCalls).toHaveLength(1)
    expect(permissionCalls[0]).toMatchObject({ name: "bash", input: { command: "rm -rf /tmp/x" } })
    expect(fake.sent).toContainEqual({
      type: "extension_ui_response",
      id: "ui-gate-1",
      value: JSON.stringify({ allow: false, reason: 'Blocked by Mi permission rule shell "rm *"' }),
    })
    await session.close()
  })
})

describe("PiSession compaction & extension UI", () => {
  test("manual compact() runs Pi RPC compact and emits compaction events", async () => {
    const { runtime, lastFake } = makePiRuntime(
      (opts) =>
        new ScriptedPi(opts, {
          onRequest: (cmd, fake) => {
            if (cmd.type !== "compact") return undefined
            fake.emit({ type: "compaction_start", reason: "manual" })
            fake.emit({
              type: "compaction_end",
              reason: "manual",
              result: { summary: "Condensed context", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
              aborted: false,
              willRetry: false,
            })
            return { summary: "Condensed context" }
          },
        }),
    )
    const driver = new PiDriver(runtime)
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/repo", model: "default", agent: "build", access: "project" }, host)

    await session.compact("c1")

    expect(lastFake().requests).toContainEqual({ type: "compact" })
    expect(events.filter((e) => e.type === "compaction")).toEqual([
      { type: "compaction", status: "started" },
      { type: "compaction", status: "completed", summary: "Condensed context" },
    ])
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })
    await session.close()
  })

  test("auto-compaction during a turn emits auto: true and preserves the active turn", async () => {
    const { runtime, lastFake } = makePiRuntime((opts) => new ScriptedPi(opts))
    const driver = new PiDriver(runtime)
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/repo", model: "default", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "Big task", files: [] })
    const fake = lastFake()
    fake.emit({ type: "agent_start" })
    fake.emit({ type: "compaction_start", reason: "overflow" })
    fake.emit({ type: "compaction_end", reason: "overflow", result: { summary: "Auto compacted" }, willRetry: true })
    fake.emit({ type: "agent_end", messages: [] })

    expect(events.filter((e) => e.type === "compaction")).toEqual([
      { type: "compaction", status: "started", auto: true },
      { type: "compaction", status: "completed", summary: "Auto compacted", auto: true },
    ])
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })
    await session.close()
  })

  test("handles confirm (question & tool-gate permission), select, input, notify, and setTitle", async () => {
    const { runtime, lastFake } = makePiRuntime((opts) => new ScriptedPi(opts))
    const driver = new PiDriver(runtime)
    const { host, events, permissions, forms } = createTestHost({
      onPermission: async (call) => ({ allow: call.name === "bash", message: "Denied" }),
      onQuestion: async (form) => {
        const title = (form as { title?: string }).title
        if (title === "Continue?") return { confirmed: true }
        if (title === "Pick branch") return { value: "main" }
        if (title === "Enter tag") return { value: "v1.0.0" }
        return undefined
      },
    })
    const session = driver.start({ directory: "/repo", model: "default", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "Go", files: [] })
    const fake = lastFake()

    fake.emit({ type: "extension_ui_request", id: "u1", method: "confirm", title: "Continue?", message: "Proceed?" })
    fake.emit({ type: "extension_ui_request", id: "u2", method: "confirm", title: "Allow bash?", message: "rm -rf /tmp/x" })
    fake.emit({ type: "extension_ui_request", id: "u3", method: "select", title: "Pick branch", options: ["main", "dev"] })
    fake.emit({ type: "extension_ui_request", id: "u4", method: "input", title: "Enter tag", placeholder: "v0.0.0" })
    fake.emit({ type: "extension_ui_request", id: "u5", method: "editor", title: "Dismissed editor" })
    fake.emit({ type: "extension_ui_request", method: "notify", message: "Heads up", notifyType: "warning" })
    fake.emit({ type: "extension_ui_request", method: "setTitle", title: "Refactor auth" })

    await Bun.sleep(20)

    expect(permissions).toEqual(['bash:{"command":"rm -rf /tmp/x"}'])
    expect(forms).toHaveLength(4)
    expect(fake.sent).toEqual(
      expect.arrayContaining([
        { type: "extension_ui_response", id: "u1", confirmed: true },
        { type: "extension_ui_response", id: "u2", confirmed: true },
        { type: "extension_ui_response", id: "u3", value: "main" },
        { type: "extension_ui_response", id: "u4", value: "v1.0.0" },
        { type: "extension_ui_response", id: "u5", cancelled: true },
      ]),
    )
    expect(events).toContainEqual({ type: "notice", text: "Heads up", level: "warning" })
    expect(events).toContainEqual({ type: "title", title: "Refactor auth" })

    await session.close()
  })

  test("aligns @path, powershell, and find tool-gate permissions with subjectFor and interrupts on deny+interrupt", async () => {
    const { runtime, lastFake } = makePiRuntime((opts) => new ScriptedPi(opts))
    const driver = new PiDriver(runtime)
    const { host, permissionCalls } = createTestHost({
      onPermission: async (call) =>
        call.name === "bash" ? { allow: false, interrupt: true, message: "Stop" } : { allow: true },
    })
    const session = driver.start({ directory: "/repo", model: "default", agent: "build", access: "project" }, host)

    await session.prompt({ id: "p1", text: "Go", files: [] })
    const fake = lastFake()
    fake.emit({ type: "agent_start" })

    fake.emit({
      type: "extension_ui_request",
      id: "g1",
      method: "confirm",
      title: "Allow read?",
      args: { path: "@/etc/hosts" },
    })
    fake.emit({
      type: "extension_ui_request",
      id: "g2",
      method: "confirm",
      title: "Allow find?",
      message: "*.ts",
    })
    fake.emit({
      type: "extension_ui_request",
      id: "g3",
      method: "confirm",
      title: "Allow powershell?",
      message: "rm -rf /tmp/x",
    })
    await Bun.sleep(20)

    expect(permissionCalls).toHaveLength(3)
    expect(subjectFor(permissionCalls[0]!.native.name, permissionCalls[0]!.native.input, "/repo")).toMatchObject({
      action: "read",
      resources: ["/etc/hosts"],
      external: ["/etc/*"],
    })
    expect(subjectFor(permissionCalls[1]!.native.name, permissionCalls[1]!.native.input, "/repo")).toMatchObject({
      action: "glob",
      resources: ["*.ts"],
    })
    expect(subjectFor(permissionCalls[2]!.native.name, permissionCalls[2]!.native.input, "/repo")).toMatchObject({
      action: "shell",
      resources: ["rm -rf /tmp/x"],
    })
    expect(fake.sent).toContainEqual({ type: "extension_ui_response", id: "g3", confirmed: false })
    expect(fake.requests.some((r) => r.type === "abort")).toBe(true)

    await session.close()
  })
})

describe("PiDriver session resume, fork, listNative, and readNative", () => {
  test("resumes an existing session with --session", async () => {
    const resumeFile = "/tmp/pi-sessions/existing.jsonl"
    const { runtime, connects } = makePiRuntime(
      (opts) => new ScriptedPi(opts, { state: { sessionFile: resumeFile, sessionId: "existing" } }),
    )
    const driver = new PiDriver(runtime)
    const { host } = createTestHost()
    const session = driver.start(
      { directory: "/repo", model: "default", agent: "build", access: "project", resume: resumeFile },
      host,
    )

    await session.prompt({ id: "p1", text: "Continue", files: [] })
    expect(connects[0]?.command).toEqual(["/usr/bin/pi", "--mode", "rpc", "--session", resumeFile, "-e", expect.stringContaining("mi-pi-gate"), "--tools", "+read,+bash,+edit,+write"])
    expect(session.nativeId).toBe(resumeFile)
    await session.close()
  })

  test("fork() clones whole session via --fork and point-in-time via RPC fork", async () => {
    let forkedFile = "/tmp/pi-sessions/fork-whole.jsonl"
    const { runtime, connects, lastFake } = makePiRuntime((opts) => {
      if (opts.command.includes("--fork")) {
        return new ScriptedPi(opts, { state: { sessionFile: forkedFile } })
      }
      let currentFile = "/tmp/pi-sessions/base.jsonl"
      return new ScriptedPi(opts, {
        entries: [
          { type: "message", id: "u1", parentId: null, message: { role: "user", content: [{ type: "text", text: "First" }] } },
          { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "Reply 1" }] } },
          { type: "message", id: "u2", parentId: "a1", message: { role: "user", content: [{ type: "text", text: "Second" }] } },
          { type: "message", id: "a2", parentId: "u2", message: { role: "assistant", content: [{ type: "text", text: "Reply 2" }] } },
        ],
        onRequest: (cmd) => {
          if (cmd.type === "fork") {
            currentFile = "/tmp/pi-sessions/fork-at-a1.jsonl"
            return { cancelled: false }
          }
          if (cmd.type === "get_state") return { sessionFile: currentFile }
          return undefined
        },
      })
    })
    const driver = new PiDriver(runtime)

    const whole = await driver.fork({ directory: "/repo", id: "/tmp/pi-sessions/base.jsonl" })
    expect(whole).toBe(forkedFile)
    expect(connects[0]?.command).toContain("--fork")

    const partial = await driver.fork({ directory: "/repo", id: "/tmp/pi-sessions/base.jsonl", upTo: "a1" })
    expect(partial).toBe("/tmp/pi-sessions/fork-at-a1.jsonl")
    expect(lastFake().requests).toContainEqual({ type: "fork", entryId: "u2" })

    // Forking at the leaf entry closes the inspection process before launching --fork.
    const openAtForkStart: boolean[] = []
    const leafRuntime = makePiRuntime((opts) => {
      if (opts.command.includes("--fork")) {
        openAtForkStart.push(leafRuntime.fakes.some((f) => !f.closed))
        return new ScriptedPi(opts, { state: { sessionFile: "/tmp/pi-sessions/fork-leaf.jsonl" } })
      }
      return new ScriptedPi(opts, {
        entries: [
          { type: "message", id: "u1", parentId: null, message: { role: "user", content: [{ type: "text", text: "Only" }] } },
          { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "Reply" }] } },
        ],
      })
    })
    const leafDriver = new PiDriver(leafRuntime.runtime)
    const leaf = await leafDriver.fork({ directory: "/repo", id: "/tmp/pi-sessions/base.jsonl", upTo: "a1" })
    expect(leaf).toBe("/tmp/pi-sessions/fork-leaf.jsonl")
    expect(openAtForkStart).toEqual([false])
  })

  test("listNative() and readNative() parse Pi JSONL session files", async () => {
    const sessionDir = makeTempDir()
    const fileA = path.join(sessionDir, "2026-12-01_a.jsonl")
    const fileB = path.join(sessionDir, "2026-12-02_b.jsonl")

    writeFileSync(
      fileA,
      [
        JSON.stringify({ type: "session", version: 3, id: "a", timestamp: "2026-12-01T10:00:00.000Z", cwd: "/repo-a" }),
        JSON.stringify({
          type: "message",
          id: "u1",
          parentId: null,
          timestamp: "2026-12-01T10:00:01.000Z",
          message: { role: "user", content: [{ type: "text", text: "Inspect main.ts" }] },
        }),
        JSON.stringify({
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-12-01T10:00:02.000Z",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-sonnet-4",
            content: [
              { type: "thinking", thinking: "Reading file" },
              { type: "toolCall", id: "tc1", name: "read", arguments: { path: "main.ts" } },
              { type: "text", text: "Looks clean." },
            ],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "tr1",
          parentId: "a1",
          timestamp: "2026-12-01T10:00:03.000Z",
          message: {
            role: "toolResult",
            toolCallId: "tc1",
            toolName: "read",
            content: [{ type: "text", text: "export const x = 1" }],
            isError: false,
          },
        }),
      ].join("\n") + "\n",
    )
    writeFileSync(
      fileB,
      [
        JSON.stringify({ type: "session", version: 3, id: "b", timestamp: "2026-12-02T10:00:00.000Z", cwd: "/repo-b" }),
        JSON.stringify({ type: "session_info", id: "si1", parentId: null, name: "Custom title" }),
      ].join("\n") + "\n",
    )

    const driver = new PiDriver({ executable: () => "/usr/bin/pi", sessionDir })
    const all = await driver.listNative({ limit: 10 })
    expect(all).toHaveLength(2)
    expect(all.find((s) => s.id === fileA)).toMatchObject({ title: "Inspect main.ts", directory: "/repo-a" })
    expect(all.find((s) => s.id === fileB)).toMatchObject({ title: "Custom title", directory: "/repo-b" })

    const filtered = await driver.listNative({ directory: "/repo-a", limit: 10 })
    expect(filtered.map((s) => s.id)).toEqual([fileA])

    const messages = await driver.readNative({ directory: "/repo-a", id: fileA })
    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({ id: "u1", role: "user", text: "Inspect main.ts" })
    expect(messages[1]).toMatchObject({
      id: "a1",
      role: "assistant",
      model: "anthropic/claude-sonnet-4",
      reasoning: "Reading file",
      text: "Looks clean.",
      tools: [
        expect.objectContaining({
          id: "tc1",
          name: "read",
          input: { path: "main.ts" },
          output: "export const x = 1",
        }),
      ],
    })
  })
})
