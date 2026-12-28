// The Antigravity driver against a scripted ACP agent (the SDK's in-process agent): sign-in, a turn with a command
// that asks first, questions, the checklist, steering, interrupts, resuming, harness-started turns and titles.
import { afterEach, describe, expect, test } from "bun:test"
import { waitUntil } from "./fixture"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { agent, RequestError, type ClientApp } from "@agentclientprotocol/sdk"
import type { DriverEvent, PermissionAnswer } from "../src/driver"
import type { StartAgent } from "../src/agents"
import { acpToolResult } from "../src/drivers/acp-tools"
import { AntigravityDriver } from "../src/drivers/antigravity"
import {
  isSubagentsRestartNotice,
  JsonlTail,
  parseCreatedSubagent,
  parseSubagentError,
  parseSystemMessage,
  promptsMatch,
  transcriptPath,
} from "../src/drivers/antigravity-brain"
import { agyTool, parseSubagentToolId } from "../src/drivers/antigravity-tools"
import type { McpServer } from "../src/mcp"
import { subjectFor } from "../src/subject"
import {
  ACP_PERMISSION_OPTIONS,
  createTestHost,
  makeAcpRuntime,
  SAMPLE_MCP_SERVERS,
  SAMPLE_USER_AGENT,
  ScriptedAcpAgent,
  settle,
  testNotInstalledContract,
} from "./driver-testkit"

function sessionResponse(sessionId?: string) {
  return {
    ...(sessionId ? { sessionId } : {}),
    modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] },
    configOptions: [
      { id: "model", name: "Model", type: "select", currentValue: "gemini-pro", options: [{ value: "gemini-pro", name: "Gemini Pro" }, { value: "gemini-flash", name: "Gemini Flash" }] },
      { id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
    ],
  }
}

function start(options: {
  signedIn?: boolean
  resume?: string
  sessionId?: string
  brainDir?: string
  brainPollMs?: number
  wakeSettleMs?: number
  model?: string
  agent?: "build" | "plan"
  answer?: PermissionAnswer
  answers?: Record<string, unknown>
  onQuestion?: (form: unknown, signal: AbortSignal) => Promise<Record<string, unknown> | undefined>
  mcpServers?: McpServer[]
  customAgent?: StartAgent
} = {}) {
  const { runtime, connects, lastAgent } = makeAcpRuntime(
    () =>
      new ScriptedAcpAgent({
        name: "agy",
        version: "1.5.27",
        sessionId: options.sessionId ?? options.resume ?? "s1",
        capabilities: { promptCapabilities: { image: true } },
        sessionState: () => sessionResponse(),
        ...(options.signedIn === undefined ? {} : { signedIn: options.signedIn }),
      }),
    "/bin/agy",
  )
  const driver = new AntigravityDriver({
    ...runtime,
    ...(options.brainDir ? { brainDir: () => options.brainDir } : {}),
    ...(options.brainPollMs !== undefined ? { brainPollMs: options.brainPollMs } : {}),
    ...(options.wakeSettleMs !== undefined ? { wakeSettleMs: options.wakeSettleMs } : {}),
  })
  const { host, events, kinds, permissions, forms } = createTestHost({
    ...(options.answer ? { answer: options.answer } : {}),
    ...(options.answers ? { answers: options.answers } : {}),
    ...(options.onQuestion ? { onQuestion: options.onQuestion } : {}),
    formatPermission: (call) => `${call.name}:${JSON.stringify(call.native.input)}`,
  })
  const session = driver.start(
    {
      directory: "/p",
      model: options.model ?? "gemini-flash",
      variant: "low",
      agent: options.agent ?? "build",
      access: "project",
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
      ...(options.customAgent ? { customAgent: options.customAgent } : {}),
    },
    host,
  )
  // The first agy checks the sign-in; the session's is the last.
  return { driver, session, events, kinds, permissions, forms, connects, agy: lastAgent }
}

describe("Antigravity driver", () => {
  testNotInstalledContract("Antigravity", () => new AntigravityDriver({ executable: () => undefined }), "agy")

  test("subagent preset instructions are prepended to the first prompt for both user and project scopes", async () => {
    expect(new AntigravityDriver().args()).toEqual(["acp", "--disable-telemetry"])
    for (const scope of ["user", "project"] as const) {
      const started = start({ customAgent: { ...SAMPLE_USER_AGENT, scope } })
      await started.session.prompt({ id: "msg_1", text: "hi", files: [] })
      await settle()
      const promptReq = started.agy().requests.find((request) => request.method === "session/prompt")!
      expect(promptReq.params.prompt).toEqual([
        { type: "text", text: "Review." },
        { type: "text", text: "hi" },
      ])
      expect(started.events.some((event) => event.type === "notice")).toBe(false)
    }
    // Resuming an existing native session does not re-prepend agent instructions.
    const resumed = start({ resume: "ses-1", customAgent: SAMPLE_USER_AGENT })
    await resumed.session.prompt({ id: "msg_2", text: "follow-up", files: [] })
    await settle()
    const resumedReq = resumed.agy().requests.find((request) => request.method === "session/prompt")!
    expect(resumedReq.params.prompt).toEqual([{ type: "text", text: "follow-up" }])
  })

  test("a turn: sign-in checked, settings applied, a command that asks first, text, usage, the end", async () => {
    const { session, events, kinds, permissions, agy } = start()
    await session.prompt({ id: "msg_1", text: "hi", files: [] })
    await settle()
    const scripted = agy()
    expect(scripted.methods()).toEqual(["initialize", "authenticate", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt"])
    expect(scripted.requests[3]!.params).toMatchObject({ configId: "model", value: "gemini-flash" })
    expect(scripted.requests[4]!.params).toMatchObject({ configId: "thinking", value: "low" })
    await scripted.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Let me look" } })
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run ls -la", kind: "execute", status: "pending", rawInput: { CommandLine: "ls -la" } })
    expect(await scripted.ask({ toolCall: { toolCallId: "t1", title: "Run ls -la?" }, options: ACP_PERMISSION_OPTIONS })).toEqual({ outcome: { outcome: "selected", optionId: "once" } })
    await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { combinedOutput: "a.txt\n", exitCode: 0 } })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } })
    await scripted.update({ sessionUpdate: "usage_update", used: 1200, size: 1000000 })
    scripted.finish()
    await settle()
    expect(kinds()).toEqual(["turn.started", "reasoning.delta", "reasoning.done", "tool.started", "tool.done", "text.delta", "text.done", "usage", "turn.completed"])
    expect(permissions).toEqual(['bash:{"command":"ls -la"}'])
    expect(events.find((event) => event.type === "tool.done")).toMatchObject({ output: "a.txt\n", metadata: { exit: 0 } })
    expect(events.find((event) => event.type === "usage")).toMatchObject({ context: { input: 1200 }, contextWindow: 1000000 })
    expect(events.at(-1)).toEqual({ type: "turn.completed", outcome: "succeeded" })
  })

  test("without a sign-in the prompt fails with how to sign in, and no session opens", async () => {
    const { session, agy } = start({ signedIn: false })
    await expect(session.prompt({ id: "msg_1", text: "hi", files: [] })).rejects.toThrow("Run `agy` and sign in")
    expect(agy().methods()).toEqual(["initialize", "authenticate"])
  })

  test("a command that exits non-zero fails, though agy reports it completed; a declined call is rejected", async () => {
    const { session, events, agy } = start({ answer: { allow: false, message: "no" } })
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    const scripted = agy()
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run make", kind: "execute", status: "pending", rawInput: { CommandLine: "make" } })
    expect(await scripted.ask({ toolCall: { toolCallId: "t1" }, options: ACP_PERMISSION_OPTIONS })).toEqual({ outcome: { outcome: "selected", optionId: "no" } })
    await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { combinedOutput: "boom", exitCode: 2 } })
    await settle()
    expect(events.find((event) => event.type === "tool.done")).toMatchObject({ error: "Exit code 2" })
  })

  test("agy's questions are asked as a form and answered with the chosen option", async () => {
    const { session, agy } = start({ answers: { choice: "b" } })
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    const reply = await agy().ask({
      toolCall: { toolCallId: "interaction_1", title: "Which one?" },
      options: [{ optionId: "a", name: "First", kind: "allow_once" }, { optionId: "b", name: "Second", kind: "allow_once" }],
    })
    expect(reply).toEqual({ outcome: { outcome: "selected", optionId: "b" } })
  })

  test("ask_question advertises elicitation, folds qN_other into custom fields, and records readable answers", async () => {
    const { session, events, forms, agy } = start({ answers: { q1: "Magenta", q2: ["1", "3", "CustomGreen"] } })
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    const scripted = agy()
    expect(scripted.requests[0]!.params.clientCapabilities.elicitation).toEqual({ form: {}, url: {} })
    const rawInput = {
      questions: [
        { question: "Pick a color", options: ["Red", "Blue"], is_multi_select: false },
        { question: "Pick toppings", options: ["Cheese", "Olives", "Peppers"], is_multi_select: true },
      ],
    }
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "call_q", title: "Run ask_question", kind: "other", status: "in_progress", rawInput })
    const reply = await scripted.elicit({
      toolCallId: "call_q",
      mode: "form",
      message: "The agent has 2 questions.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "string", title: "Pick a color", oneOf: [{ const: "1", title: "Red" }, { const: "2", title: "Blue" }] },
          q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Pick a color" },
          q2: {
            type: "array",
            title: "Pick toppings",
            items: { anyOf: [{ const: "1", title: "Cheese" }, { const: "2", title: "Olives" }, { const: "3", title: "Peppers" }] },
          },
          q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Pick toppings" },
        },
      },
    })
    expect(forms).toEqual([
      {
        title: "Antigravity asks",
        fields: [
          {
            type: "string",
            key: "q1",
            title: "Question 1",
            description: "Pick a color",
            options: [{ value: "1", label: "Red" }, { value: "2", label: "Blue" }],
            custom: true,
            required: true,
          },
          {
            type: "multiselect",
            key: "q2",
            title: "Question 2",
            description: "Pick toppings",
            options: [{ value: "1", label: "Cheese" }, { value: "2", label: "Olives" }, { value: "3", label: "Peppers" }],
            custom: true,
            required: true,
          },
        ],
      },
    ])
    expect(reply).toEqual({ action: "accept", content: { q1_other: "Magenta", q2: ["1", "3"], q2_other: "CustomGreen" } })
    await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "call_q", status: "completed" })
    scripted.finish()
    await settle()
    expect(events.find((event) => event.type === "tool.started")).toMatchObject({
      call: { name: "question", input: { questions: [{ question: "Pick a color", multiple: false }, { question: "Pick toppings", multiple: true }] } },
    })
    expect(events.find((event) => event.type === "tool.done")).toMatchObject({
      id: "call_q",
      metadata: { answers: [["Magenta"], ["Cheese", "Peppers", "CustomGreen"]] },
    })
  })

  test("ask_question left open at end_turn does not report Interrupted; interrupting aborts an open elicitation", async () => {
    const fallback = start()
    await fallback.session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    await fallback.agy().update({ sessionUpdate: "tool_call", toolCallId: "call_q", title: "Run ask_question", kind: "other", status: "pending", rawInput: { questions: [{ question: "Which?" }] } })
    fallback.agy().finish("end_turn")
    await settle()
    const done = fallback.events.find((event) => event.type === "tool.done")
    expect(done).toMatchObject({ id: "call_q", output: "" })
    expect(done && "error" in done ? done.error : undefined).toBeUndefined()

    let aborted = false
    const live = start({
      onQuestion: (_form, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => ((aborted = true), resolve(undefined)), { once: true })
        }),
    })
    await live.session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    const pending = live.agy().elicit({
      toolCallId: "call_q2",
      mode: "form",
      message: "Confirm?",
      requestedSchema: { type: "object", properties: { ok: { type: "boolean", title: "Continue" } } },
    })
    await settle()
    await live.session.interrupt()
    expect(aborted).toBe(true)
    expect(await pending).toEqual({ action: "decline" })
  })

  test("update_steps calls are the todo list, finished with the turn", async () => {
    const { session, events, agy } = start()
    await session.prompt({ id: "msg_1", text: "plan", files: [] })
    await settle()
    const scripted = agy()
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "u1", title: "Run update_steps", kind: "other", rawInput: { steps: [{ title: "Read", status: "in_progress" }] } })
    await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "u1", rawInput: { steps: [{ title: "Read", status: "done" }] }, status: "completed" })
    scripted.finish()
    await settle()
    expect(events.filter((event) => event.type.startsWith("tool")).map((event) => event.type)).toEqual(["tool.started", "tool.updated", "tool.done"])
    expect(events.find((event) => event.type === "tool.updated")).toMatchObject({ input: { todos: [{ content: "Read", status: "completed" }] } })
  })

  test("a steer is sent as a prompt and delivered where agy's next reply starts; the turn ends once", async () => {
    const { session, kinds, agy } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    await settle()
    const scripted = agy()
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } })
    await session.prompt({ id: "msg_2", text: "also", files: [] })
    await settle()
    expect(scripted.methods().filter((method) => method === "session/prompt")).toHaveLength(2)
    await scripted.update({ sessionUpdate: "usage_update", used: 10, size: 100 })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Also done" } })
    scripted.finish()
    await settle()
    expect(kinds().filter((kind) => kind.startsWith("turn") || kind.startsWith("prompt"))).toEqual(["turn.started", "prompt.delivered", "turn.completed"])
  })

  test("interrupting cancels the turn, withdraws open approvals and restarts agy for the next prompt", async () => {
    const { session, events, agy } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    await settle()
    const first = agy()
    await session.interrupt()
    expect(first.cancelled).toBe(1)
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", outcome: "interrupted" })
    await session.prompt({ id: "msg_2", text: "again", files: [] })
    await settle()
    expect(agy()).not.toBe(first)
    expect(agy().methods()).toContain("session/resume")
  })

  test("Mi's MCP servers go to the new or resumed agy session in ACP's shape", async () => {
    const acp = [
      { name: "fs", command: "npx", args: ["-y", "fs-server"], env: [{ name: "ROOT", value: "/p" }] },
      { type: "http", name: "api", url: "https://example.com/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ]
    const fresh = start({ mcpServers: SAMPLE_MCP_SERVERS })
    await fresh.session.prompt({ id: "msg_1", text: "hi", files: [] })
    expect(fresh.agy().requests.find((request) => request.method === "session/new")!.params.mcpServers).toEqual(acp)
    const resumed = start({ resume: "s1", mcpServers: SAMPLE_MCP_SERVERS })
    await resumed.session.prompt({ id: "msg_1", text: "hi", files: [] })
    expect(resumed.agy().requests.find((request) => request.method === "session/resume")!.params.mcpServers).toEqual(acp)
  })

  test("a resumed session reopens with session/resume; plan mode is set", async () => {
    const { session, agy } = start({ resume: "s1", agent: "plan" })
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    expect(agy().methods()).toEqual(["initialize", "authenticate", "session/resume", "session/set_config_option", "session/set_config_option", "session/set_mode", "session/prompt"])
    expect(agy().requests.find((request) => request.method === "session/set_mode")!.params).toMatchObject({ modeId: "plan" })
  })

  test("a turn agy starts on its own ends after its reply; its title becomes the session's", async () => {
    const { session, events, kinds, agy } = start({ wakeSettleMs: 15 })
    await session.prompt({ id: "msg_1", text: "start a build", files: [] })
    await settle()
    const scripted = agy()
    scripted.finish()
    await settle()
    await scripted.update({ sessionUpdate: "session_info_update", title: "Build the app" })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The build finished" } })
    await scripted.update({ sessionUpdate: "usage_update", used: 10, size: 100 })
    await waitUntil(() => kinds().filter((kind) => kind.startsWith("turn")).length === 4)
    expect(events.find((event) => event.type === "title")).toEqual({ type: "title", title: "Build the app" })
    expect(kinds().filter((kind) => kind.startsWith("turn"))).toEqual(["turn.started", "turn.completed", "turn.started", "turn.completed"])
  })

  test("ACP subagent_update streams child session updates, links SessionReference, and cancels child", async () => {
    const { session, events, agy } = start()
    await session.prompt({ id: "msg_1", text: "delegate", files: [] })
    await settle()
    const scripted = agy()
    expect(scripted.requests.find((request) => request.method === "initialize")!.params.clientCapabilities.subagents).toEqual({})

    await scripted.update({
      sessionUpdate: "subagent_update",
      sessionId: "sub-1",
      title: "Codebase Researcher",
      description: "Inspect auth flow",
      capabilities: { cancel: {} },
      state: { state: "running" },
    })
    await scripted.update({
      sessionUpdate: "tool_call",
      toolCallId: "tc-sub",
      title: "Running invoke_subagent",
      kind: "other",
      status: "in_progress",
      content: [{ type: "session", sessionId: "sub-1" }],
      rawInput: { Role: "Codebase Researcher", Prompt: "Inspect auth flow" },
    })
    await scripted.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found middleware" } }, "sub-1")
    await settle()

    expect(events.find((event) => event.type === "subagent.started")).toMatchObject({
      id: "sub-1",
      title: "Inspect auth flow",
      agent: "Codebase Researcher",
    })
    expect(events.find((event) => event.type === "subagent.updated")).toMatchObject({ id: "sub-1", toolCallId: "tc-sub" })
    expect(events.find((event) => event.type === "subagent.event")).toMatchObject({
      id: "sub-1",
      event: { type: "text.delta", delta: "Found middleware" },
    })

    await session.stopSubagent!("sub-1")
    await settle()
    expect(scripted.cancelledSessions).toContain("sub-1")

    await scripted.update({ sessionUpdate: "subagent_update", sessionId: "sub-1", state: { state: "idle", stopReason: "cancelled" } })
    scripted.finish()
    await settle()
    expect(events.find((event) => event.type === "subagent.done")).toMatchObject({ id: "sub-1", outcome: "interrupted" })
  })

  test("invoke_subagent stays running after returning and fails immediately only when spawn fails", async () => {
    const { session, events, agy } = start()
    await session.prompt({ id: "msg_1", text: "delegate", files: [] })
    await settle()
    const scripted = agy()
    await scripted.update({
      sessionUpdate: "tool_call",
      toolCallId: "tc-inv",
      title: "Running invoke_subagent",
      kind: "other",
      status: "in_progress",
      rawInput: { TypeName: "research", Role: "Repo Scout", Prompt: "Map packages" },
    })
    await scripted.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-inv",
      status: "completed",
    })
    await settle()
    expect(events.find((event) => event.type === "subagent.started")).toMatchObject({
      id: "tc-inv",
      toolCallId: "tc-inv",
      title: "Repo Scout",
      agent: "research",
      prompt: "Map packages",
    })
    // Completing invoke_subagent only launches the background subagent; it must stay running.
    expect(events.filter((event) => event.type === "subagent.done")).toHaveLength(0)

    // A spawn failure finishes that subagent with outcome "failed".
    await scripted.update({
      sessionUpdate: "tool_call",
      toolCallId: "tc-bad",
      title: "Running invoke_subagent",
      kind: "other",
      status: "in_progress",
      rawInput: { TypeName: "unknown", Role: "Broken", Prompt: "Oops" },
    })
    await scripted.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-bad",
      status: "failed",
      rawOutput: "Unknown subagent type",
    })
    await settle()
    expect(events.find((event) => event.type === "subagent.done" && event.id === "tc-bad")).toMatchObject({
      id: "tc-bad",
      outcome: "failed",
      error: "Unknown subagent type",
    })
    await session.close()
    // Closing the session interrupts any still-running background subagent.
    expect(events.find((event) => event.type === "subagent.done" && event.id === "tc-inv")).toMatchObject({
      id: "tc-inv",
      outcome: "interrupted",
    })
  })

  describe("brain transcript subagent tracking", () => {
    const temps: string[] = []
    afterEach(() => {
      for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    const makeBrain = () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "mi-agy-brain-"))
      temps.push(dir)
      return dir
    }

    const writeStep = (brainDir: string, convId: string, step: Record<string, unknown>) => {
      const file = transcriptPath(brainDir, convId)
      mkdirSync(path.dirname(file), { recursive: true })
      appendFileSync(file, `${JSON.stringify(step)}\n`)
      return file
    }

    const sysMsg = (sender: string, body: string) =>
      `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-12T00:00:00Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${body}\n</SYSTEM_MESSAGE>`

    const createdStep = (convId: string, logPath: string, index: number) => ({
      step_index: index,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: `Created At: 2026-12-12T00:00:00Z\nCompleted At: 2026-12-12T00:00:01Z\nCreated the following subagent:\n{\n  "conversationId": "${convId}",\n  "logAbsoluteUri": "${Bun.pathToFileURL(logPath).href}"\n}\nThe subagent will send you a message when it has completed its task.`,
    })

    test("links parallel subagents via brain transcripts, routes prefixed tool calls and permissions, streams text/thinking/usage, and finishes on reply or error", async () => {
      const brainDir = makeBrain()
      const parentId = "55eb461b-cac2-4d6c-ba1e-560c468c50b9"
      const convA = "abf47184-c8b6-4cc3-8b86-a059f7617774"
      const convB = "7cad2f1d-102a-47c3-af22-34b1d963eefd"
      const { session, events, permissions, agy } = start({ sessionId: parentId, brainDir, brainPollMs: 25 })
      try {
        await session.prompt({ id: "msg_1", text: "audit both", files: [] })
        await settle()
        const scripted = agy()

        // Spawn two parallel subagents.
        await scripted.update({
          sessionUpdate: "tool_call",
          toolCallId: "tc-a",
          title: "Running invoke_subagent",
          kind: "other",
          status: "in_progress",
          rawInput: { TypeName: "research", Role: "Core Auditor", Prompt: "Audit core engine files in packages/core" },
        })
        await scripted.update({
          sessionUpdate: "tool_call",
          toolCallId: "tc-b",
          title: "Running invoke_subagent",
          kind: "other",
          status: "in_progress",
          rawInput: { TypeName: "research", Role: "TUI Auditor", Prompt: "Audit TUI components in packages/tui" },
        })

        // Brain writes convB first (out of order relative to tool_call) and child step-0 prompts disambiguate them.
        const logB = writeStep(brainDir, convB, {
          step_index: 0,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: sysMsg(parentId, "Audit TUI components in packages/tui"),
        })
        const logA = writeStep(brainDir, convA, {
          step_index: 0,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: sysMsg(parentId, "Audit core engine files in packages/core"),
        })
        writeStep(brainDir, parentId, createdStep(convB, logB, 2))
        writeStep(brainDir, parentId, createdStep(convA, logA, 3))

        await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "tc-a", status: "completed" })
        await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "tc-b", status: "completed" })
        await settle()

        // Neither subagent is finished yet.
        expect(events.filter((e) => e.type === "subagent.done")).toHaveLength(0)

        // Prefixed tool call + permission request on the parent session route to tc-b, never to the parent transcript.
        await scripted.update({
          sessionUpdate: "tool_call",
          toolCallId: `${convB}:call_99`,
          title: "Run rg TODO packages/tui",
          kind: "execute",
          status: "pending",
          rawInput: { CommandLine: "rg TODO packages/tui" },
        })
        expect(await scripted.ask({ toolCall: { toolCallId: `${convB}:call_99` }, options: ACP_PERMISSION_OPTIONS })).toEqual({
          outcome: { outcome: "selected", optionId: "once" },
        })
        await scripted.update({
          sessionUpdate: "tool_call_update",
          toolCallId: `${convB}:call_99`,
          status: "completed",
          rawOutput: { combinedOutput: "0 hits\n", exitCode: 0 },
        })
        await settle()

        expect(permissions).toEqual(['bash:{"command":"rg TODO packages/tui"}'])
        // Parent never received a tool.started for the prefixed call.
        expect(events.filter((e) => e.type === "tool.started").map((e) => (e.type === "tool.started" ? e.call.id : ""))).toEqual(["tc-a", "tc-b"])
        // Child tc-b received the stripped tool call.
        expect(events).toContainEqual({
          type: "subagent.event",
          id: "tc-b",
          event: {
            type: "tool.started",
            call: { id: "call_99", name: "bash", input: { command: "rg TODO packages/tui" }, native: { name: "bash", input: { command: "rg TODO packages/tui" } } },
          },
        })
        expect(events.some((e) => e.type === "subagent.event" && e.id === "tc-b" && e.event.type === "tool.done" && e.event.id === "call_99")).toBe(true)

        // Child A writes thinking, text, and token usage to its brain transcript.
        writeStep(brainDir, convA, {
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          thinking: "Checking core engine",
          content: "Scanning core files.",
          input_tokens: 1500,
          cache_read_tokens: 4000,
          output_tokens: 120,
        })
        await waitUntil(() => events.some((e) => e.type === "subagent.event" && e.id === "tc-a" && e.event.type === "usage"))
        expect(events.some((e) => e.type === "subagent.event" && e.id === "tc-a" && e.event.type === "reasoning.done" && e.event.text === "Checking core engine")).toBe(true)
        expect(events.some((e) => e.type === "subagent.event" && e.id === "tc-a" && e.event.type === "text.done" && e.event.text === "Scanning core files.")).toBe(true)
        expect(events.some((e) => e.type === "subagent.event" && e.id === "tc-a" && e.event.type === "usage" && e.event.context?.input === 1500 && e.event.context?.cache.read === 4000)).toBe(true)

        // Child A reports back to parent; Child B hits a system error.
        writeStep(brainDir, parentId, {
          step_index: 4,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: sysMsg(convA, "Core audit complete: 2 bugs found"),
        })
        writeStep(brainDir, parentId, {
          step_index: 5,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: sysMsg("system", `The subagent TUI Auditor (research) with id "${convB}" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429)`),
        })
        await waitUntil(() => events.some((e) => e.type === "subagent.done" && e.id === "tc-a") && events.some((e) => e.type === "subagent.done" && e.id === "tc-b"))

        expect(events.find((e) => e.type === "subagent.done" && e.id === "tc-a")).toMatchObject({
          id: "tc-a",
          outcome: "succeeded",
          summary: "Core audit complete: 2 bugs found",
        })
        // Final report from send_message was also emitted to child A's transcript since it differed from its earlier intermediate text.
        expect(events.some((e) => e.type === "subagent.event" && e.id === "tc-a" && e.event.type === "text.done" && e.event.text === "Core audit complete: 2 bugs found")).toBe(true)
        expect(events.find((e) => e.type === "subagent.done" && e.id === "tc-b")).toMatchObject({
          id: "tc-b",
          outcome: "failed",
          error: "RESOURCE_EXHAUSTED (code 429)",
        })

        // Follow-up send_message revives tc-a, then manage_subagents kill stops it.
        await scripted.update({
          sessionUpdate: "tool_call",
          toolCallId: "tc-msg",
          title: "Running send_message",
          kind: "other",
          status: "in_progress",
          rawInput: { Recipient: convA, Message: "Check one more file" },
        })
        await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "tc-msg", status: "completed" })
        await settle()
        expect(events.some((e) => e.type === "subagent.updated" && e.id === "tc-a" && e.status === "running")).toBe(true)

        await scripted.update({
          sessionUpdate: "tool_call",
          toolCallId: "tc-kill",
          title: "Running manage_subagents",
          kind: "other",
          status: "in_progress",
          rawInput: { Action: "kill", ConversationIds: [convA] },
        })
        await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "tc-kill", status: "completed" })
        await settle()
        expect(events.filter((e) => e.type === "subagent.done" && e.id === "tc-a").at(-1)).toMatchObject({
          id: "tc-a",
          outcome: "interrupted",
        })
      } finally {
        await session.close()
      }
    })

    test("resumed session skips historical brain entries and adopts unannounced/nested prefixed tool calls", async () => {
      const brainDir = makeBrain()
      const parentId = "11111111-1111-1111-1111-111111111111"
      const oldConv = "22222222-2222-2222-2222-222222222222"
      const nestedParent = "33333333-3333-3333-3333-333333333333"
      const nestedChild = "44444444-4444-4444-4444-444444444444"

      // Pre-existing history written before the session was resumed.
      const oldLog = writeStep(brainDir, oldConv, { step_index: 0, type: "SYSTEM_MESSAGE", content: sysMsg(parentId, "Old task") })
      writeStep(brainDir, parentId, createdStep(oldConv, oldLog, 1))
      writeStep(brainDir, parentId, { step_index: 2, type: "SYSTEM_MESSAGE", content: sysMsg(oldConv, "Old reply") })

      const { session, events, agy } = start({ resume: parentId, brainDir, brainPollMs: 25 })
      try {
        await session.prompt({ id: "msg_1", text: "continue", files: [] })
        await settle(80)
        // Old subagent from prior run is not replayed.
        expect(events.filter((e) => e.type.startsWith("subagent."))).toHaveLength(0)

        const scripted = agy()
        // An unannounced subagent and a nested sub-subagent send prefixed tool calls.
        writeStep(brainDir, nestedParent, { step_index: 0, type: "SYSTEM_MESSAGE", content: sysMsg(parentId, "Outer job") })
        writeStep(brainDir, nestedChild, { step_index: 0, type: "SYSTEM_MESSAGE", content: sysMsg(nestedParent, "Inner job") })

        await scripted.update({
          sessionUpdate: "tool_call",
          toolCallId: `${nestedParent}:call_1`,
          title: "Run ls",
          kind: "execute",
          status: "completed",
          rawInput: { CommandLine: "ls" },
          rawOutput: { combinedOutput: "ok\n", exitCode: 0 },
        })
        await scripted.update({
          sessionUpdate: "tool_call",
          toolCallId: `${nestedChild}:call_2`,
          title: "Run pwd",
          kind: "execute",
          status: "completed",
          rawInput: { CommandLine: "pwd" },
          rawOutput: { combinedOutput: "/p\n", exitCode: 0 },
        })
        await settle()

        expect(events.find((e) => e.type === "subagent.started" && e.id === nestedParent)).toMatchObject({ id: nestedParent, prompt: "Outer job" })
        expect(events.find((e) => e.type === "subagent.started" && e.id === nestedChild)).toMatchObject({ id: nestedChild, parentId: nestedParent, prompt: "Inner job" })
        // Neither leaked onto the parent transcript.
        expect(events.filter((e) => e.type === "tool.started")).toHaveLength(0)

        // Nested child reports back to nestedParent; restart notice stops remaining running subagents.
        writeStep(brainDir, nestedParent, { step_index: 1, type: "SYSTEM_MESSAGE", content: sysMsg(nestedChild, "Inner done") })
        await waitUntil(() => events.some((e) => e.type === "subagent.done" && e.id === nestedChild))
        expect(events.find((e) => e.type === "subagent.done" && e.id === nestedChild)).toMatchObject({ id: nestedChild, outcome: "succeeded", summary: "Inner done" })

        writeStep(brainDir, parentId, {
          step_index: 3,
          type: "SYSTEM_MESSAGE",
          content: sysMsg("system", "[Notice] All your subagents and background tasks have been stopped due to server restart."),
        })
        await waitUntil(() => events.some((e) => e.type === "subagent.done" && e.id === nestedParent))
        expect(events.find((e) => e.type === "subagent.done" && e.id === nestedParent)).toMatchObject({ id: nestedParent, outcome: "interrupted" })
      } finally {
        await session.close()
      }
    })

    test("brain parsers and JsonlTail handle partial writes, truncation, and UUID prefixes", () => {
      const dir = makeBrain()
      const file = path.join(dir, "tail.jsonl")
      const tail = new JsonlTail(file, 0)
      expect(tail.read()).toEqual([])

      // Partial line without newline does not advance offset.
      writeFileSync(file, '{"step_index":0,"type":"PLANNER_RESPONSE"')
      expect(tail.read()).toEqual([])
      appendFileSync(file, ',"content":"hello"}\n')
      expect(tail.read()).toEqual([{ step_index: 0, type: "PLANNER_RESPONSE", content: "hello" }])
      expect(tail.read()).toEqual([])

      expect(parseSubagentToolId("ABF47184-C8B6-4CC3-8B86-A059F7617774:call_123")).toEqual({
        convId: "abf47184-c8b6-4cc3-8b86-a059f7617774",
        callId: "call_123",
      })
      expect(parseSubagentToolId("not-a-uuid:call_123")).toBeUndefined()
      expect(parseCreatedSubagent('Created the following subagent:\n{"conversationId":"abf47184-c8b6-4cc3-8b86-a059f7617774","logAbsoluteUri":"file:///tmp/t.jsonl"}')).toEqual({
        convId: "abf47184-c8b6-4cc3-8b86-a059f7617774",
        logPath: "/tmp/t.jsonl",
      })
      expect(parseSystemMessage(sysMsg("3adc661d-c67c-4902-b13e-c41851b868c9", "line1\nline2"))).toEqual({
        sender: "3adc661d-c67c-4902-b13e-c41851b868c9",
        content: "line1\nline2",
      })
      expect(parseSubagentError('The subagent Foo with id "3adc661d-c67c-4902-b13e-c41851b868c9" encountered an error: boom')).toEqual({
        convId: "3adc661d-c67c-4902-b13e-c41851b868c9",
        error: "boom",
      })
      expect(isSubagentsRestartNotice("[Notice] All your subagents and background tasks have been stopped due to server restart.")).toBe(true)
      expect(promptsMatch("A".repeat(250) + "tail1", "A".repeat(250) + "...[truncated]...tail2")).toBe(true)
    })

    test("JsonlTail skips oversized (>2 MB) lines without wedging and waits until terminated by newline", () => {
      const dir = makeBrain()
      const file = path.join(dir, "oversized.jsonl")
      const tail = new JsonlTail(file, 0)
      const huge = `{"step_index":1,"type":"PLANNER_RESPONSE","content":"${"x".repeat(2.5 * 1024 * 1024)}"}`

      // Write a normal line followed by an unterminated >2 MB line: reads step 0 and waits on the huge line.
      writeFileSync(file, '{"step_index":0,"type":"PLANNER_RESPONSE","content":"before"}\n' + huge)
      expect(tail.read()).toEqual([{ step_index: 0, type: "PLANNER_RESPONSE", content: "before" }])
      expect(tail.read()).toEqual([])

      // Terminate the >2 MB line and append another valid step: skips the oversized line and reads step 2.
      appendFileSync(file, '\n{"step_index":2,"type":"PLANNER_RESPONSE","content":"after"}\n')
      expect(tail.read()).toEqual([{ step_index: 2, type: "PLANNER_RESPONSE", content: "after" }])
      expect(tail.read()).toEqual([])

      // A complete >2 MB line already on disk followed by a valid step is skipped in one read.
      appendFileSync(file, `${huge}\n{"step_index":3,"type":"PLANNER_RESPONSE","content":"recovered"}\n`)
      expect(tail.read()).toEqual([{ step_index: 3, type: "PLANNER_RESPONSE", content: "recovered" }])
    })
  })

  test("mid-turn configure is deferred and applied once the turn ends", async () => {
    const { session, agy } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    await settle()
    const scripted = agy()
    const before = scripted.requests.filter((r) => r.method === "session/set_mode").length
    await session.configure({ agent: "plan" })
    // Not applied while turn is running.
    expect(scripted.requests.filter((r) => r.method === "session/set_mode")).toHaveLength(before)
    scripted.finish()
    await settle()
    expect(scripted.requests.filter((r) => r.method === "session/set_mode").at(-1)?.params).toMatchObject({ modeId: "plan" })
  })

  test("usage_update emits cost deltas instead of quadratically over-counting cumulative USD", async () => {
    const { session, events, agy } = start()
    await session.prompt({ id: "msg_1", text: "work", files: [] })
    await settle()
    const scripted = agy()
    await scripted.update({ sessionUpdate: "usage_update", used: 100, size: 1000, cost: { amount: 0.1, currency: "USD" } })
    await scripted.update({ sessionUpdate: "usage_update", used: 200, size: 1000, cost: { amount: 0.25, currency: "USD" } })
    await scripted.update({ sessionUpdate: "usage_update", used: 250, size: 1000, cost: { amount: 0.25, currency: "USD" } })
    scripted.finish()
    await settle()
    const costs = events.filter((e): e is Extract<DriverEvent, { type: "usage" }> => e.type === "usage").map((e) => e.cost)
    expect(costs[0]).toBeCloseTo(0.1, 6)
    expect(costs[1]).toBeCloseTo(0.15, 6)
    expect(costs[2]).toBeUndefined()
  })

  test("permission never falls back to allow_always or reject_always", async () => {
    const alwaysOnly = [
      { optionId: "always_yes", name: "Allow always", kind: "allow_always" },
      { optionId: "always_no", name: "Reject always", kind: "reject_always" },
    ]
    const allow = start({ answer: { allow: true } })
    await allow.session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    expect(await allow.agy().ask({ toolCall: { toolCallId: "t1", kind: "execute", rawInput: { CommandLine: "ls" } }, options: alwaysOnly })).toEqual({
      outcome: { outcome: "cancelled" },
    })

    const deny = start({ answer: { allow: false, message: "no" } })
    await deny.session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    expect(await deny.agy().ask({ toolCall: { toolCallId: "t1", kind: "execute", rawInput: { CommandLine: "ls" } }, options: alwaysOnly })).toEqual({
      outcome: { outcome: "cancelled" },
    })
  })

  test("late tool_call_update does not resurrect a finished tool call", async () => {
    const { session, events, agy } = start()
    await session.prompt({ id: "msg_1", text: "go", files: [] })
    await settle()
    const scripted = agy()
    await scripted.update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Run ls", kind: "execute", status: "pending", rawInput: { CommandLine: "ls" } })
    await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { combinedOutput: "ok", exitCode: 0 } })
    await scripted.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress", rawInput: { CommandLine: "ls" } })
    scripted.finish()
    await settle()
    expect(events.filter((e) => e.type === "tool.started" && e.call.id === "t1")).toHaveLength(1)
    expect(events.filter((e) => e.type === "tool.done" && e.id === "t1")).toHaveLength(1)
  })

  test("agyTool classification, multi-path collection, bash metadata.output, and underscore MCP names", () => {
    // Non-execute tool with a `command` field is not misclassified as bash.
    const readWithCmd = agyTool({ toolCallId: "1", kind: "read", rawInput: { command: "rm -rf /", file_path: "/p/a.txt" } })
    expect(readWithCmd.name).toBe("read")
    expect(readWithCmd.input).toEqual({ path: "/p/a.txt" })

    // Execute without command leaves command empty so subjectFor marks it unverifiable.
    const missingCmd = agyTool({ toolCallId: "2", kind: "execute", title: "Run safe-looking title", rawInput: {} })
    expect(missingCmd).toMatchObject({ name: "bash", input: { command: "" } })
    expect(subjectFor(missingCmd.native.name, missingCmd.native.input, "/p").unverifiable).toBeDefined()

    // Move/edit/read collect all path keys and locations.
    const moved = agyTool({
      toolCallId: "3",
      kind: "move",
      locations: [{ path: "/p/loc.txt" }],
      rawInput: { SourcePath: "/p/src.txt", DestinationPath: "/etc/dst.txt", file_path: "/p/fp.txt" },
    })
    expect(moved.native.input).toEqual({ path: "/p/loc.txt", paths: ["/p/fp.txt", "/p/src.txt", "/etc/dst.txt"] })

    // Bash without explicit kind still emits metadata.output.
    const bashResult = acpToolResult({ toolCallId: "4", rawInput: { CommandLine: "echo hi" }, status: "completed", rawOutput: { combinedOutput: "hi\n", exitCode: 0 } })
    expect(bashResult.metadata).toMatchObject({ output: "hi\n", exit: 0 })

    // Known MCP server names containing underscores split accurately.
    const mcp = agyTool({ toolCallId: "5", kind: "other", title: "Run mcp_my_server_do_thing", rawInput: { a: 1 } }, ["my_server"])
    expect(mcp.name).toBe("my_server_do_thing")
    expect(mcp.native.name).toBe("mcp__my_server__do_thing")

    // MCP tool calls sent by agy with `kind: "execute"` are identified as MCP tools rather than empty-command bash.
    const mcpExec = agyTool({ toolCallId: "5b", kind: "execute", title: "Run mcp_teststdio_echo_ping", rawInput: { msg: "hi" } }, ["teststdio"])
    expect(mcpExec).toMatchObject({
      name: "teststdio_echo_ping",
      input: { msg: "hi" },
      native: { name: "mcp__teststdio__echo_ping", input: { msg: "hi" } },
    })
    expect(subjectFor(mcpExec.native.name, mcpExec.native.input, "/p")).toMatchObject({
      action: "teststdio_echo_ping",
      resources: ["*"],
    })

    const mcpLazy = agyTool({
      toolCallId: "5c",
      kind: "execute",
      title: "Running call_mcp_tool",
      rawInput: { ServerName: "teststdio", ToolName: "echo_ping", Arguments: { msg: "hi" } },
    })
    expect(mcpLazy).toMatchObject({
      name: "teststdio_echo_ping",
      input: { msg: "hi" },
      native: { name: "mcp__teststdio__echo_ping", input: { msg: "hi" } },
    })

    const mcpByServerPrefix = agyTool(
      { toolCallId: "5d", kind: "execute", title: "Run teststdio_echo_ping", rawInput: { msg: "hi" } },
      ["teststdio"],
    )
    expect(mcpByServerPrefix).toMatchObject({
      name: "teststdio_echo_ping",
      native: { name: "mcp__teststdio__echo_ping", input: { msg: "hi" } },
    })

    const mcpMeta = agyTool({
      toolCallId: "5e",
      kind: "execute",
      title: "Run echo",
      _meta: { mcpServerName: "teststdio", mcpToolName: "echo_ping" },
      rawInput: { msg: "hi" },
    })
    expect(mcpMeta).toMatchObject({
      name: "teststdio_echo_ping",
      native: { name: "mcp__teststdio__echo_ping", input: { msg: "hi" } },
    })

    // invoke_subagent normalizes native to `task` so subjectFor classifies it as a subagent by TypeName.
    const sub = agyTool({
      toolCallId: "6",
      kind: "other",
      title: "Running invoke_subagent",
      rawInput: { TypeName: "research", Role: "Repo Scout", Prompt: "Map packages" },
    })
    expect(sub).toMatchObject({
      name: "task",
      input: { description: "Repo Scout", subagent_type: "research", prompt: "Map packages" },
      native: { name: "task", input: { description: "Repo Scout", subagent_type: "research", prompt: "Map packages" } },
    })
    expect(subjectFor(sub.native.name, sub.native.input, "/p")).toMatchObject({
      action: "subagent",
      resources: ["research"],
    })
  })

  test("status uses a single display:false probe, coalesces concurrent calls, and doesn't cache errors; listNative checks sign-in after restart", async () => {
    const displays: boolean[] = []
    let failAuth = true
    const driver = new AntigravityDriver({
      executable: () => "/bin/agy",
      connect: (app: ClientApp, input) => {
        displays.push(input.display)
        const scripted = agent({ name: "agy" })
          .onRequest("initialize", async () => ({ protocolVersion: 1, agentInfo: { name: "agy", version: "1.6.0" }, agentCapabilities: {} }) as never)
          .onRequest("authenticate", async () => {
            await settle(20)
            if (failAuth) throw new RequestError(-32000, "Authentication required")
            return {}
          })
          .onRequest("session/new", async () => sessionResponse("s-probe") as never)
          .onRequest("session/list", async () => ({
            sessions: [{ sessionId: "s-old", title: "Old", cwd: "/p", updatedAt: "not-a-date" }],
          }) as never)
        const connection = app.connect(scripted)
        let exit: () => void = () => {}
        const exited = new Promise<void>((resolve) => (exit = resolve))
        return { connection, exited, close: async () => (connection.close(), exit()) }
      },
    })
    const [a, b] = await Promise.all([driver.status(), driver.status()])
    expect(displays).toEqual([false])
    expect(a.signedIn).toBe(false)
    expect(b.signedIn).toBe(false)

    // Error status was not cached; retry now succeeds in one single display:false process.
    failAuth = false
    const ok = await driver.status()
    expect(displays).toEqual([false, false])
    expect(ok.signedIn).toBe(true)
    expect(ok.models.map((m) => m.id)).toEqual(["gemini-pro", "gemini-flash"])

    // Fresh driver after host restart: listNative checks sign-in instead of returning [] immediately.
    const restarted = new AntigravityDriver(
      makeAcpRuntime(
        () =>
          new ScriptedAcpAgent({
            name: "agy",
            version: "1.6.0",
            capabilities: {},
            onListSessions: () => ({ sessions: [{ sessionId: "s-old", title: "Old", cwd: "/p", updatedAt: "invalid" }] }),
          }),
        "/bin/agy",
      ).runtime,
    )
    const listed = await restarted.listNative({ directory: "/p", limit: 10 })
    expect(listed).toEqual([{ id: "s-old", title: "Old", directory: "/p", updated: 0 }])
  })

  test("readNative skips non-text user chunks and omits empty tools arrays", async () => {
    const driver = new AntigravityDriver(
      makeAcpRuntime(
        () =>
          new ScriptedAcpAgent({
            name: "agy",
            version: "1.6.0",
            capabilities: {},
            replayOnLoad: [
              { sessionUpdate: "user_message_chunk", content: { type: "image", data: "", mimeType: "image/png" } },
              { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hello" } },
              { sessionUpdate: "tool_call", toolCallId: "st1", title: "Run update_steps", kind: "other", rawInput: { steps: [{ title: "S1", status: "done" }] } },
              { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } },
            ],
          }),
        "/bin/agy",
      ).runtime,
    )
    const messages = await driver.readNative({ directory: "/p", id: "s1" })
    expect(messages).toEqual([
      { id: "0", role: "user", time: 0, text: "Hello" },
      { id: "1", role: "assistant", time: 0, text: "Hi" },
    ])
    expect(messages[1]).not.toHaveProperty("tools")
  })

  test("classifies ACP available_commands_update skills by origin (project, shared, harness) and frontmatter names", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mi-agy-skills-"))
    const projectDir = path.join(root, "project-skills")
    const sharedDir = path.join(root, "shared-skills")
    const harnessDir = path.join(root, "harness-skills")
    mkdirSync(path.join(projectDir, "repo-check"), { recursive: true })
    writeFileSync(path.join(projectDir, "repo-check", "SKILL.md"), "---\nname: repo-check\n---\n")
    mkdirSync(path.join(sharedDir, "open-pr"), { recursive: true })
    writeFileSync(path.join(sharedDir, "open-pr", "SKILL.md"), "---\nname: open-pr\ndescription: Open PR\n---\n")
    mkdirSync(path.join(harnessDir, "antigravity_guide"), { recursive: true })
    writeFileSync(path.join(harnessDir, "antigravity_guide", "SKILL.md"), "---\nname: antigravity-guide\ndescription: Guide\n---\n")
    try {
      const { runtime, lastAgent } = makeAcpRuntime(
        () =>
          new ScriptedAcpAgent({
            name: "agy",
            version: "1.6.0",
            sessionId: "s1",
            capabilities: {},
            sessionState: () => sessionResponse(),
          }),
        "/bin/agy",
      )
      const driver = new AntigravityDriver({
        ...runtime,
        skillDirs: () => [
          { dir: projectDir, origin: "project" },
          { dir: sharedDir, origin: "shared" },
          { dir: harnessDir, origin: "harness" },
        ],
      })
      const { host, events } = createTestHost()
      const session = driver.start({ directory: root, model: "gemini-pro", agent: "build", access: "project" }, host)
      const promptPromise = session.prompt({ id: "m1", text: "hi", files: [] })
      await waitUntil(() => events.some((event) => event.type === "turn.started"))
      await lastAgent()!.update({
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "goal", description: "Run until goal is done" },
          { name: "repo-check", description: "Repo check" },
          { name: "open-pr", description: "Open PR" },
          { name: "antigravity-guide", description: "Guide" },
        ],
      })
      lastAgent()!.finish()
      await promptPromise
      await session.close()

      const cmdEvent = events.find((event) => event.type === "commands")
      expect(cmdEvent).toEqual({
        type: "commands",
        commands: [
          { name: "goal", description: "Run until goal is done" },
          { name: "repo-check", description: "Repo check", skill: true, skillOrigin: "project" },
          { name: "open-pr", description: "Open PR", skill: true, skillOrigin: "shared" },
          { name: "antigravity-guide", description: "Guide", skill: true, skillOrigin: "harness" },
        ],
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("status surfaces Antigravity plan tier from session/new _meta.antigravity.tier.name", async () => {
    const { runtime } = makeAcpRuntime(
      () =>
        new ScriptedAcpAgent({
          name: "Antigravity ACP Server",
          version: "1.6.4",
          sessionId: "s1",
          capabilities: { loadSession: true, sessionCapabilities: { resume: {}, fork: {} } },
          sessionState: () => ({
            ...sessionResponse(),
            _meta: { antigravity: { tier: { name: "Google AI Ultra", id: "ultra" } } },
          }),
        }),
      "/bin/agy",
    )
    const status = await new AntigravityDriver(runtime).status({ refresh: true })
    expect(status).toMatchObject({ installed: true, signedIn: true, version: "1.6.4", plan: "Google AI Ultra" })
  })
})
