// Pi through `pi --mode rpc`: one long-lived NDJSON stdio subprocess per Mi session (via LineProcess).
// Pi runs with its own config, AGENTS.md, skills, extensions, and MCP servers (~/.pi/agent/mcp.json or .pi/mcp.json);
// Mi adds no system instructions unless a subagent preset specifies them. Mi loads a tiny built-in gate extension
// (`-e`) so every Pi tool call routes through Mi's permission rules via `extension_ui_request` and receives deny reasons.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { open, readFile, type FileHandle } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { FormField, FormInfo, TokenUsageInfo } from "@opencode/client"
import type {
  Access,
  Agent,
  CommandInfo,
  DriverHost,
  DriverSession,
  HarnessStatus,
  ModelInfo,
  NativeMessage,
  NativeSession,
  Prompt,
  StartInput,
  ToolCall,
} from "../driver"
import {
  appendTail,
  asRecord,
  BaseDriver,
  DEFAULT_PROBE_TIMEOUT_MS,
  defined,
  errorMessage,
  type ExecutableRuntime,
  isRecord,
  makeFilePatch,
  patchMeta,
  pickString,
  runCommand,
  toolCall,
  withTimeout,
} from "./driver-base"
import { classifySkillPath } from "./skill-origin"
import { LineProcess } from "./stdio-rpc"

const PROBE_TIMEOUT_MS = DEFAULT_PROBE_TIMEOUT_MS
const VERSION_TIMEOUT_MS = 10_000
const INTERRUPT_TIMEOUT_MS = 10_000
const INTERRUPT_SETTLE_MS = 5_000
const CLEAR_QUEUE_TIMEOUT_MS = 2_000
const MAX_LIVE_OUTPUT = 64 * 1024
const SUMMARY_CHUNK_BYTES = 64 * 1024
const READ_ONLY_TOOLS = "read,grep,find,ls"
const BUILD_TOOLS = "+read,+bash,+edit,+write"

const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const
type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number]

export interface PiRpcConnectOptions {
  readonly command: ReadonlyArray<string>
  readonly cwd: string
  readonly env?: Record<string, string>
  readonly onEvent: (record: Record<string, unknown>) => void
  readonly onExit: (code: number | null, stderr: string) => void
  readonly log?: (message: string, extra?: unknown) => void
}

export interface PiRpcClient {
  readonly running: boolean
  request<T = unknown>(command: Record<string, unknown>, timeoutMs?: number): Promise<T>
  send(command: Record<string, unknown>): boolean
  close(): Promise<void> | void
}

/** How the driver starts Pi: the `pi` on PATH, unless a test says otherwise. */
export interface PiRuntime extends ExecutableRuntime {
  readonly connect?: (options: PiRpcConnectOptions) => PiRpcClient
  readonly runCommand?: typeof runCommand
  readonly sessionDir?: string
  readonly env?: Record<string, string>
  readonly interruptSettleMs?: number
  /** Path to Mi's permission-gate extension, or `false` to disable (tests). */
  readonly gateExtension?: string | false
}

const PI_GATE_TITLE = "mi:permission"
const PI_GATE_SOURCE = `// Mi's built-in Pi bridge extension:
// 1. Routes every tool_call through Mi's permission engine via extension_ui_request.
// 2. When MI_PI_MCP_URL is set, bridges Mi's HTTP MCP tools (built-ins, secrets, plugins, custom tools)
//    into Pi using pi.registerTool() without modifying ~/.pi/agent/mcp.json or .pi/mcp.json.
async function mcpPost(url, method, params, signal) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal,
  });
  if (!res.ok) throw new Error("Mi MCP HTTP " + res.status);
  const body = await res.json();
  if (body && body.error) throw new Error(body.error.message || "Mi MCP error");
  return body ? body.result : undefined;
}

export default async function (pi) {
  pi.on("tool_call", async (event, ctx) => {
    if (!ctx.hasUI) return { block: true, reason: "Blocked by Mi: no UI channel for permission check" };
    const raw = await ctx.ui.input(${JSON.stringify(PI_GATE_TITLE)}, JSON.stringify({
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      input: event.input ?? {},
    }));
    if (raw === undefined) return { block: true, reason: "Permission request cancelled" };
    try {
      const verdict = JSON.parse(raw);
      if (verdict && verdict.allow === false) {
        return { block: true, reason: verdict.reason || "Blocked by Mi permission rule" };
      }
    } catch {
      return { block: true, reason: "Blocked by Mi: invalid permission reply" };
    }
    return undefined;
  });

  const mcpUrl = process.env.MI_PI_MCP_URL;
  if (!mcpUrl || typeof pi.registerTool !== "function") return;
  try {
    const listed = await mcpPost(mcpUrl, "tools/list", {});
    const tools = Array.isArray(listed?.tools) ? listed.tools : [];
    for (const tool of tools) {
      if (!tool || typeof tool.name !== "string") continue;
      const registeredName = "mi_" + tool.name;
      pi.registerTool({
        name: registeredName,
        label: tool.title || tool.name,
        description: tool.description || tool.name,
        parameters: tool.inputSchema || { type: "object", properties: {} },
        async execute(_toolCallId, params, signal) {
          const result = await mcpPost(mcpUrl, "tools/call", { name: tool.name, arguments: params ?? {} }, signal);
          const content = Array.isArray(result?.content) ? result.content : [{ type: "text", text: "" }];
          if (result?.isError) {
            const msg = content.map((c) => c?.text).filter(Boolean).join("\\n") || "Mi tool failed";
            throw new Error(msg);
          }
          return { content, details: {} };
        },
      });
    }
  } catch {
    // Non-fatal: Pi still runs with its native tools if Mi MCP discovery fails.
  }
}
`

let cachedPiGatePath: string | undefined

/** Writes Mi's Pi permission-gate & MCP bridge extension once to a stable temp path. */
export function ensurePiGateExtension(): string | undefined {
  if (cachedPiGatePath && existsSync(cachedPiGatePath)) return cachedPiGatePath
  const file = path.join(os.tmpdir(), "mi-pi-gate-v2.mjs")
  try {
    const existing = existsSync(file) ? readFileSync(file, "utf8") : undefined
    if (existing !== PI_GATE_SOURCE) writeFileSync(file, PI_GATE_SOURCE, "utf8")
    cachedPiGatePath = file
    return file
  } catch {
    return undefined
  }
}

const RUNTIME: PiRuntime = { executable: () => Bun.which("pi") ?? undefined }

interface PendingRpc {
  readonly command: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer?: ReturnType<typeof setTimeout>
}

/** NDJSON stdio client for `pi --mode rpc`, built on Mi's shared `LineProcess`. */
export class PiRpcTransport implements PiRpcClient {
  private readonly proc: LineProcess
  private sequence = 0
  private readonly pending = new Map<string, PendingRpc>()

  constructor(private readonly options: PiRpcConnectOptions) {
    this.proc = new LineProcess({
      label: "pi",
      command: options.command,
      cwd: options.cwd,
      ...(options.env ? { env: options.env } : {}),
      onLine: (line) => this.receive(line),
      onExit: (code, stderr) => {
        const detail = stderr.trim()
        const msg = detail ? `Pi exited (code ${code ?? "null"}): ${detail.slice(-300)}` : `Pi exited (code ${code ?? "null"})`
        for (const { reject, timer } of this.pending.values()) {
          if (timer) clearTimeout(timer)
          reject(new Error(msg))
        }
        this.pending.clear()
        options.onExit(code, stderr)
      },
      ...(options.log ? { log: options.log } : {}),
    })
  }

  get running() {
    return this.proc.running
  }

  request<T = unknown>(command: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (!this.proc.running) return Promise.reject(new Error("Pi is not running"))
    const id = `mi-${++this.sequence}`
    const name = typeof command.type === "string" ? command.type : "request"
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs !== undefined
          ? setTimeout(() => {
              if (!this.pending.delete(id)) return
              reject(new Error(`Pi RPC request timed out: ${name}`))
            }, timeoutMs)
          : undefined
      this.pending.set(id, { command: name, resolve: resolve as (value: unknown) => void, reject, ...(timer ? { timer } : {}) })
      if (!this.proc.writeJson({ ...command, id })) {
        if (this.pending.delete(id)) {
          if (timer) clearTimeout(timer)
          reject(new Error(`Failed to write Pi RPC command: ${name}`))
        }
      }
    })
  }

  send(command: Record<string, unknown>): boolean {
    return this.proc.writeJson(command)
  }

  close() {
    return this.proc.close()
  }

  private receive(line: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.options.log?.("pi sent a non-JSON line", { line: line.slice(0, 200) })
      return
    }
    if (!isRecord(parsed)) return
    if (parsed.type === "response" && typeof parsed.id === "string") {
      const entry = this.pending.get(parsed.id)
      if (entry) {
        this.pending.delete(parsed.id)
        if (entry.timer) clearTimeout(entry.timer)
        if (parsed.success === true) entry.resolve(parsed.data)
        else {
          const err = typeof parsed.error === "string" && parsed.error.trim() ? parsed.error : `Pi RPC ${entry.command} failed`
          entry.reject(new Error(err))
        }
        return
      }
    }
    try {
      this.options.onEvent(parsed)
    } catch (error) {
      this.options.log?.("pi event handler failed", { type: parsed.type, error: errorMessage(error) })
    }
  }
}

function connectPi(runtime: PiRuntime, options: PiRpcConnectOptions): PiRpcClient {
  return runtime.connect ? runtime.connect(options) : new PiRpcTransport(options)
}

// ── Driver ───────────────────────────────────────────────────────────────────────────────────

export class PiDriver extends BaseDriver<PiRuntime> {
  readonly id = "pi"
  readonly name = "Pi"
  readonly binary = "pi"
  override readonly capabilities = { rewind: false, forkAt: false }

  constructor(runtime: PiRuntime = RUNTIME) {
    super(runtime)
  }

  protected override async probe(executable: string): Promise<HarnessStatus> {
    const [version, inventory] = await Promise.all([
      probeVersion(this.runtime, executable),
      this.probeInventory(executable),
    ])
    const state = asRecord(inventory.state)
    const models = parseModels(inventory.models, state)
    const commands = parseCommands(inventory.commands)
    const defaultModel = resolveDefaultModel(state, models)
    if (models.length === 0) {
      return {
        installed: true,
        ...(version ? { version } : {}),
        signedIn: false,
        models: [],
        ...(commands.length ? { commands } : {}),
        problem: "Pi has no configured models or provider credentials. Run `pi auth login` or set a provider API key.",
        checkedAt: Date.now(),
      }
    }
    return {
      installed: true,
      ...(version ? { version } : {}),
      signedIn: true,
      models,
      ...(defaultModel ? { defaultModel } : {}),
      ...(commands.length ? { commands } : {}),
      checkedAt: Date.now(),
    }
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new PiSession(input, host, this.runtime)
  }

  async fork(input: { readonly directory: string; readonly id: string; readonly upTo?: string }): Promise<string> {
    const executable = this.runtime.executable()
    if (!executable) throw new Error("Pi is not installed: `pi` was not found on PATH")
    const baseArgs = ["--mode", "rpc", "--offline", ...(this.runtime.sessionDir ? ["--session-dir", this.runtime.sessionDir] : [])]
    if (!input.upTo) {
      return this.withRpc(executable, input.directory, [...baseArgs, "--fork", input.id], async (rpc) => {
        const state = asRecord(await rpc.request({ type: "get_state" }, PROBE_TIMEOUT_MS))
        const id = resolveNativeId(state, input.directory)
        if (!id) throw new Error("Pi fork did not report a session ID")
        return id
      })
    }
    let atLeaf = false
    const forkedId = await this.withRpc(executable, input.directory, [...baseArgs, "--session", input.id], async (rpc) => {
      const entriesData = asRecord(await rpc.request({ type: "get_entries" }, PROBE_TIMEOUT_MS))
      const entries = Array.isArray(entriesData.entries) ? entriesData.entries.filter(isRecord) : []
      const leafId = pickString(entriesData, ["leafId"])
      const branch = traceBranch(entries, leafId)
      const cutIndex = branch.findIndex((entry) => pickString(entry, ["id"]) === input.upTo)
      if (cutIndex < 0) throw new Error(`Cannot fork Pi session: entry ${input.upTo} was not found`)
      const nextUser = branch.slice(cutIndex + 1).find((entry) => entry.type === "message" && pickString(entry.message, ["role"]) === "user")
      if (!nextUser) {
        atLeaf = true
        return undefined
      }
      const nextId = pickString(nextUser, ["id"])!
      const forked = asRecord(await rpc.request({ type: "fork", entryId: nextId }, PROBE_TIMEOUT_MS))
      if (forked.cancelled === true) throw new Error("Pi fork was cancelled")
      const state = asRecord(await rpc.request({ type: "get_state" }, PROBE_TIMEOUT_MS))
      const id = resolveNativeId(state, input.directory)
      if (!id) throw new Error("Pi fork did not report a session ID")
      return id
    })
    if (atLeaf) {
      // Already at the last turn on this branch; clone the whole session after closing the inspection process.
      return this.fork({ directory: input.directory, id: input.id })
    }
    return forkedId!
  }

  async listNative(input: { readonly directory?: string; readonly limit: number }): Promise<ReadonlyArray<NativeSession>> {
    const dir = resolveSessionsDir(this.runtime)
    if (!dir || !existsSync(dir)) return []
    const files = collectJsonlFiles(dir)
    const wantedDir = input.directory ? path.resolve(input.directory) : undefined
    const sessions: NativeSession[] = []
    for (const filePath of files) {
      const parsed = await readSessionSummary(filePath)
      if (!parsed) continue
      if (wantedDir && path.resolve(parsed.directory) !== wantedDir) continue
      sessions.push(parsed)
    }
    sessions.sort((a, b) => b.updated - a.updated)
    return sessions.slice(0, input.limit)
  }

  async readNative(input: { readonly directory: string; readonly id: string }): Promise<ReadonlyArray<NativeMessage>> {
    const filePath = resolveSessionFile(this.runtime, input.id)
    if (!filePath || !existsSync(filePath)) return []
    return parseSessionMessages(filePath)
  }

  private async probeInventory(executable: string) {
    const baseArgs = ["--mode", "rpc", "--no-session", "--offline"]
    const read = (args: ReadonlyArray<string>) =>
      this.withRpc(executable, os.homedir(), args, async (rpc) => {
        const state = await rpc.request({ type: "get_state" }, PROBE_TIMEOUT_MS)
        const models = await rpc.request({ type: "get_available_models" }, PROBE_TIMEOUT_MS)
        const commands = await rpc.request({ type: "get_commands" }, PROBE_TIMEOUT_MS).catch(() => undefined)
        return { state, models, commands }
      })
    try {
      return await read(baseArgs)
    } catch (firstError) {
      // A startup project-trust dialog can close RPC stdin/stdout; retry once with --no-approve.
      try {
        return await read([...baseArgs, "--no-approve"])
      } catch {
        throw firstError
      }
    }
  }

  private async withRpc<T>(
    executable: string,
    cwd: string,
    args: ReadonlyArray<string>,
    run: (rpc: PiRpcClient) => Promise<T>,
  ): Promise<T> {
    const rpc = connectPi(this.runtime, {
      command: [executable, ...args],
      cwd,
      ...(this.runtime.env ? { env: this.runtime.env } : {}),
      onEvent: () => {},
      onExit: () => {},
    })
    try {
      return await run(rpc)
    } finally {
      await rpc.close()
    }
  }
}

// ── Session ──────────────────────────────────────────────────────────────────────────────────

class PiSession implements DriverSession {
  nativeId: string | undefined
  private rpc: PiRpcClient | undefined
  private ready: Promise<void> | undefined
  private stopping: Promise<void> | undefined
  private running = false
  private interrupting = false
  private aborted = false
  private sawAgentActivity = false
  private awaitingInitialUserMessage = false
  private compacting = false
  private compactionReported = false
  private needsRestart = false
  private closed = false
  private messageOrdinal = 0
  private interruptTimer: ReturnType<typeof setTimeout> | undefined
  private turnError: { readonly type: string; readonly message: string } | undefined

  private model: string
  private variant: string | undefined
  private agent: Agent
  private appliedModel: string | undefined
  private appliedThinking: string | undefined
  private currentContextWindow: number | undefined
  private availableModels: ReadonlyArray<Record<string, unknown>> = []
  private readonly modelContextWindows = new Map<string, number>()

  /** Prompts steered mid-turn, in send order; shifted on subsequent `role: "user"` message_start. */
  private readonly steered: string[] = []
  private readonly textStreams = new Map<string, string>()
  private readonly thinkingStreams = new Map<string, string>()
  private readonly activeTools = new Map<string, ToolCall>()
  private readonly pendingUi = new Map<string, AbortController>()

  constructor(
    private readonly input: StartInput,
    private readonly host: DriverHost,
    private readonly runtime: PiRuntime,
  ) {
    this.nativeId = input.resume
    this.model = input.model
    this.variant = input.variant
    this.agent = input.agent
  }

  async prompt(prompt: Prompt) {
    if (this.closed) throw new Error("Session is closed")
    await this.ensure()
    if (this.closed || !this.rpc) throw new Error("Session is closed")

    const payload = await buildPromptPayload(prompt, this.host)
    if (this.closed || !this.rpc) throw new Error("Session is closed")

    if (this.running) {
      this.steered.push(prompt.id)
      try {
        await this.rpc.request({
          type: "steer",
          message: payload.message,
          ...(payload.images.length ? { images: payload.images } : {}),
        })
        return
      } catch (error) {
        const index = this.steered.indexOf(prompt.id)
        if (index >= 0) this.steered.splice(index, 1)
        if (this.running) {
          this.host.emit({ type: "prompt.dropped", promptId: prompt.id })
          throw error
        }
        // Turn ended while the steer was in flight: fall through and run as the next turn.
      }
    }

    if (this.closed || !this.rpc) throw new Error("Session is closed")
    this.running = true
    this.interrupting = false
    this.aborted = false
    this.sawAgentActivity = false
    this.awaitingInitialUserMessage = true
    this.turnError = undefined
    this.host.emit({ type: "turn.started", promptId: prompt.id })

    try {
      const data = await this.rpc.request({
        type: "prompt",
        message: payload.message,
        ...(payload.images.length ? { images: payload.images } : {}),
      })
      const disposition = pickString(data, ["disposition"])
      if (this.running && disposition === "handled" && !this.sawAgentActivity) {
        this.finishTurn({ outcome: "succeeded" })
      }
    } catch (error) {
      if (this.running) {
        this.finishTurn({
          outcome: this.interrupting ? "interrupted" : "failed",
          ...(this.interrupting ? {} : { error: { type: "harness", message: errorMessage(error) } }),
        })
      }
    }
  }

  async compact(id: string) {
    if (this.closed) throw new Error("Session is closed")
    await this.ensure()
    if (this.closed || !this.rpc) throw new Error("Session is closed")
    this.running = true
    this.interrupting = false
    this.compacting = true
    this.compactionReported = false
    this.turnError = undefined
    this.host.emit({ type: "turn.started", promptId: id })
    this.host.emit({ type: "compaction", status: "started" })
    try {
      const data = asRecord(await this.rpc!.request({ type: "compact" }))
      this.compacting = false
      if (!this.compactionReported) {
        const summary = pickString(data, ["summary"])
        this.host.emit({ type: "compaction", status: "completed", ...(summary ? { summary } : {}) })
      }
      this.finishTurn({ outcome: "succeeded" })
    } catch (error) {
      this.compacting = false
      const msg = errorMessage(error)
      if (!this.compactionReported) {
        this.host.emit({ type: "compaction", status: "failed", summary: msg })
      }
      this.finishTurn(
        this.interrupting
          ? { outcome: "interrupted" }
          : { outcome: "failed", error: { type: "harness", message: msg } },
      )
    }
  }

  async interrupt() {
    const rpc = this.rpc
    if (!this.running || !rpc) return
    this.interrupting = true
    this.abortPendingUi()
    const stillInterrupting = () => this.rpc === rpc && this.running && this.interrupting
    try {
      // Clear any queued steers so Pi does not start them after abort.
      await rpc.request({ type: "clear_queue" }, CLEAR_QUEUE_TIMEOUT_MS).catch(() => {})
      if (!stillInterrupting()) return
      await withTimeout(rpc.request({ type: "abort" }, INTERRUPT_TIMEOUT_MS), INTERRUPT_TIMEOUT_MS, "Pi abort timed out")
      if (!stillInterrupting()) return
      clearTimeout(this.interruptTimer)
      this.interruptTimer = setTimeout(() => {
        if (!stillInterrupting()) return
        this.host.log("pi did not finish turn after abort, closing process")
        void this.stop().finally(() => this.finishTurn({ outcome: "interrupted" }))
      }, this.runtime.interruptSettleMs ?? INTERRUPT_SETTLE_MS)
    } catch (error) {
      if (!stillInterrupting()) return
      this.host.log("pi abort failed, closing process", { error: errorMessage(error) })
      await this.stop()
      this.finishTurn({ outcome: "interrupted" })
    }
  }

  async configure(input: { readonly model?: string; readonly variant?: string; readonly agent?: Agent; readonly access?: Access }) {
    const prevAgent = this.agent
    if (input.model !== undefined) this.model = input.model
    if (input.variant !== undefined) this.variant = input.variant || undefined
    if (input.agent !== undefined) this.agent = input.agent

    // Plan mode restricts built-in tools at launch (--tools read,grep,find,ls), so mode flips restart on the same session.
    if (input.agent !== undefined && input.agent !== prevAgent && this.rpc?.running) {
      if (this.running) {
        this.needsRestart = true
        return
      }
      await this.stop()
      return
    }

    if (!this.rpc?.running) return
    await this.applyModelAndThinking(this.rpc, input.model !== undefined, input.variant !== undefined)
  }

  async close() {
    this.closed = true
    await this.stop()
  }

  // ── Process lifecycle ────────────────────────────────────────────────────────────────────

  private ensure(): Promise<void> {
    if (this.ready && (!this.rpc || this.rpc.running) && (!this.needsRestart || this.running)) {
      return this.ready
    }
    let waitStop = this.stopping
    if (this.needsRestart && !this.running && this.rpc !== undefined) {
      this.needsRestart = false
      waitStop = this.stop()
    }
    const run = (async () => {
      if (waitStop) await waitStop.catch(() => {})
      if (this.closed) throw new Error("Session is closed")
      await this.open()
    })().catch(async (error) => {
      if (this.ready === run) await this.stop()
      throw error
    })
    this.ready = run
    return run
  }

  private async open() {
    const executable = this.runtime.executable()
    if (!executable) throw new Error("Pi is not installed: `pi` was not found on PATH")
    const miServer = this.input.mcpServers?.find((server) => server.type === "remote" && server.builtInMi)
    const userServers = (this.input.mcpServers ?? []).filter((server) => !(server.type === "remote" && server.builtInMi))
    if (userServers.length) {
      this.host.log("pi does not accept inline MCP servers; configure user MCP servers via `pi mcp add` or .pi/mcp.json (Mi built-in & plugin tools are bridged automatically)", {
        servers: userServers.map((server) => server.name),
      })
    }

    const args = this.launchArgs()
    let env = this.runtime.env
    if (miServer?.type === "remote") {
      const merged: Record<string, string> = {}
      for (const [k, v] of Object.entries(this.runtime.env ?? process.env)) {
        if (typeof v === "string") merged[k] = v
      }
      if (this.input.env) Object.assign(merged, this.input.env)
      merged.MI_PI_MCP_URL = miServer.url
      env = merged
    } else if (this.input.env) {
      const merged: Record<string, string> = {}
      for (const [k, v] of Object.entries(this.runtime.env ?? process.env)) {
        if (typeof v === "string") merged[k] = v
      }
      Object.assign(merged, this.input.env)
      env = merged
    }
    const rpc = connectPi(this.runtime, {
      command: [executable, ...args],
      cwd: this.input.directory,
      ...(env ? { env } : {}),
      onEvent: (event) => {
        if (this.rpc === rpc) this.handleEvent(event)
      },
      onExit: (code, stderr) => {
        if (this.rpc !== rpc) return
        clearTimeout(this.interruptTimer)
        this.interruptTimer = undefined
        this.abortPendingUi()
        this.rpc = undefined
        this.ready = undefined
        if (this.closed) return
        this.host.log("pi rpc process exited", { code, stderr: stderr.slice(-1000) })
        if (this.running) {
          this.finishTurn(
            this.interrupting
              ? { outcome: "interrupted" }
              : { outcome: "failed", error: { type: "harness", message: "Pi exited unexpectedly" } },
          )
        }
      },
      log: (text, extra) => this.host.log(text, extra),
    })
    this.rpc = rpc

    const state = asRecord(await rpc.request({ type: "get_state" }, PROBE_TIMEOUT_MS))
    if (this.closed || this.rpc !== rpc) return
    const resolvedNativeId = resolveNativeId(state, this.input.directory)
    if (resolvedNativeId && resolvedNativeId !== this.nativeId) {
      this.nativeId = resolvedNativeId
      this.host.emit({ type: "native", id: resolvedNativeId })
    }

    const activeModel = asRecord(state.model)
    const activeSlug = modelSlugOf(activeModel)
    if (activeSlug) this.appliedModel = activeSlug
    const activeCtx = positiveInt(activeModel.contextWindow)
    if (activeCtx) this.currentContextWindow = activeCtx
    this.appliedThinking = pickString(state, ["thinkingLevel"])

    const [modelsData, commandsData] = await Promise.all([
      rpc.request({ type: "get_available_models" }, PROBE_TIMEOUT_MS).catch(() => undefined),
      rpc.request({ type: "get_commands" }, PROBE_TIMEOUT_MS).catch(() => undefined),
    ])
    if (this.closed || this.rpc !== rpc) return

    const rawModels = asRecord(modelsData).models
    if (Array.isArray(rawModels)) {
      this.availableModels = rawModels.filter(isRecord)
      for (const entry of this.availableModels) {
        const slug = modelSlugOf(entry)
        const ctx = positiveInt(entry.contextWindow)
        if (slug && ctx) this.modelContextWindows.set(slug, ctx)
      }
    }

    const commands = parseCommands(commandsData, this.input.directory)
    if (commands.length) this.host.emit({ type: "commands", commands })

    await this.applyModelAndThinking(rpc, true, true)
  }

  private launchArgs(): string[] {
    const args = ["--mode", "rpc"]
    if (this.nativeId) args.push("--session", this.nativeId)
    if (this.runtime.sessionDir) args.push("--session-dir", this.runtime.sessionDir)
    const gate = this.runtime.gateExtension === false ? undefined : (this.runtime.gateExtension ?? ensurePiGateExtension())
    if (gate) args.push("-e", gate)
    // Explicitly pass --tools in both modes so resuming after a plan turn always restores read/bash/edit/write
    // without dropping Mi's bridged extension tools or user extensions (+name adds to Pi's defaults).
    args.push("--tools", this.agent === "plan" ? READ_ONLY_TOOLS : BUILD_TOOLS)
    // Only inject a system prompt when a subagent preset specifies one — never for normal build/plan.
    if (this.input.customAgent?.prompt.trim()) {
      args.push("--append-system-prompt", this.input.customAgent.prompt)
    }
    return args
  }

  private async applyModelAndThinking(rpc: PiRpcClient, syncModel: boolean, syncThinking: boolean) {
    let modelChanged = false
    if (syncModel && this.model && this.model !== "default" && this.model !== this.appliedModel) {
      const resolved = resolveModelSlug(this.model, this.availableModels)
      if (resolved) {
        await rpc.request({ type: "set_model", provider: resolved.provider, modelId: resolved.modelId }, PROBE_TIMEOUT_MS)
        this.appliedModel = `${resolved.provider}/${resolved.modelId}`
        const ctx = this.modelContextWindows.get(this.appliedModel)
        if (ctx) this.currentContextWindow = ctx
        // Pi resets thinking level when switching models; re-apply our desired variant below.
        this.appliedThinking = undefined
        modelChanged = true
      }
    }
    if ((syncThinking || modelChanged) && this.variant && this.variant !== this.appliedThinking) {
      await rpc.request({ type: "set_thinking_level", level: this.variant }, PROBE_TIMEOUT_MS)
      this.appliedThinking = this.variant
    }
  }

  private abortPendingUi() {
    const entries = [...this.pendingUi.entries()]
    this.pendingUi.clear()
    for (const [id, controller] of entries) {
      controller.abort()
      this.rpc?.send({ type: "extension_ui_response", id, cancelled: true })
    }
  }

  private async stop() {
    const prev = this.stopping
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    this.abortPendingUi()
    const rpc = this.rpc
    this.rpc = undefined
    this.ready = undefined
    const run = (async () => {
      if (prev) await prev.catch(() => {})
      await rpc?.close()
    })()
    this.stopping = run
    try {
      await run
    } finally {
      if (this.stopping === run) this.stopping = undefined
    }
  }

  // ── Event handling ───────────────────────────────────────────────────────────────────────

  private handleEvent(event: Record<string, unknown>) {
    switch (event.type) {
      case "agent_start": {
        if (!this.running) {
          this.running = true
          this.interrupting = false
          this.aborted = false
          this.turnError = undefined
          this.host.emit({ type: "turn.started" })
        }
        this.sawAgentActivity = true
        this.aborted = false
        return
      }
      case "message_start": {
        const msg = asRecord(event.message)
        const role = pickString(msg, ["role"])
        if (role === "assistant") {
          this.sawAgentActivity = true
          this.messageOrdinal++
          return
        }
        if (role === "user") {
          if (this.awaitingInitialUserMessage) {
            this.awaitingInitialUserMessage = false
            return
          }
          const steeredId = this.steered.shift()
          if (steeredId) this.host.emit({ type: "prompt.delivered", promptId: steeredId })
        }
        return
      }
      case "message_update": {
        if (!this.running) return
        this.sawAgentActivity = true
        this.emitUsage(event.usage)
        const delta = asRecord(event.assistantMessageEvent)
        const kind = pickString(delta, ["type"])
        const index = typeof delta.contentIndex === "number" ? delta.contentIndex : 0
        const id = `msg-${this.messageOrdinal}-${index}`
        switch (kind) {
          case "text_start":
            this.textStreams.set(id, "")
            return
          case "text_delta": {
            const chunk = typeof delta.delta === "string" ? delta.delta : ""
            if (!chunk) return
            this.textStreams.set(id, (this.textStreams.get(id) ?? "") + chunk)
            this.host.emit({ type: "text.delta", id, delta: chunk })
            return
          }
          case "text_end": {
            const text = typeof delta.content === "string" ? delta.content : (this.textStreams.get(id) ?? "")
            this.textStreams.delete(id)
            if (text) this.host.emit({ type: "text.done", id, text })
            return
          }
          case "thinking_start":
            this.thinkingStreams.set(id, "")
            return
          case "thinking_delta": {
            const chunk = typeof delta.delta === "string" ? delta.delta : ""
            if (!chunk) return
            this.thinkingStreams.set(id, (this.thinkingStreams.get(id) ?? "") + chunk)
            this.host.emit({ type: "reasoning.delta", id, delta: chunk })
            return
          }
          case "thinking_end": {
            const text =
              typeof delta.content === "string"
                ? delta.content
                : typeof delta.thinking === "string"
                  ? delta.thinking
                  : (this.thinkingStreams.get(id) ?? "")
            this.thinkingStreams.delete(id)
            if (text) this.host.emit({ type: "reasoning.done", id, text })
            return
          }
        }
        return
      }
      case "message_end": {
        const msg = asRecord(event.message)
        const role = pickString(msg, ["role"])
        if (role === "custom" && msg.display === true) {
          const text = contentText(msg.content)
          if (text) this.host.emit({ type: "notice", text, level: "info" })
          return
        }
        if (!this.running || role !== "assistant") return
        this.flushOpenStreams()
        const stopReason = pickString(msg, ["stopReason"])
        if (stopReason === "error" && !this.turnError) {
          this.turnError = { type: "provider", message: pickString(msg, ["errorMessage"]) ?? "Pi reported a model error" }
        } else if (stopReason === "aborted") {
          this.aborted = true
        }
        const reportedModel = modelSlugOf({ provider: msg.provider, id: msg.model })
        this.emitUsage(msg.usage, reportedModel)
        return
      }
      case "tool_execution_start": {
        if (!this.running) return
        this.sawAgentActivity = true
        const toolCallId = pickString(event, ["toolCallId"])
        if (!toolCallId) return
        const toolName = pickString(event, ["toolName"]) ?? "tool"
        const call = piTool(toolCallId, toolName, asRecord(event.args))
        this.activeTools.set(toolCallId, call)
        this.host.emit({ type: "tool.started", call })
        return
      }
      case "tool_execution_update": {
        if (!this.running) return
        const toolCallId = pickString(event, ["toolCallId"])
        if (!toolCallId) return
        const partial = asRecord(event.partialResult)
        const text = contentText(partial.content)
        if (!text) return
        this.host.emit({ type: "tool.updated", id: toolCallId, metadata: { output: appendTail("", text, MAX_LIVE_OUTPUT) } })
        return
      }
      case "tool_execution_end": {
        if (!this.running) return
        const toolCallId = pickString(event, ["toolCallId"])
        if (!toolCallId) return
        const toolName = pickString(event, ["toolName"]) ?? "tool"
        let call = this.activeTools.get(toolCallId)
        if (!call) {
          call = piTool(toolCallId, toolName, asRecord(event.args))
          this.host.emit({ type: "tool.started", call })
        }
        this.activeTools.delete(toolCallId)
        const mapped = piToolResult(call, asRecord(event.result), event.isError === true)
        this.host.emit({ type: "tool.done", id: toolCallId, ...mapped })
        return
      }
      case "compaction_start":
      case "auto_compaction_start": {
        const auto = isAutoCompaction(event)
        if (!this.compacting) {
          this.compacting = true
          this.host.emit({ type: "compaction", status: "started", ...(auto ? { auto: true } : {}) })
        }
        return
      }
      case "compaction_end":
      case "auto_compaction_end": {
        const auto = isAutoCompaction(event)
        this.compacting = false
        this.compactionReported = true
        if (event.aborted === true) {
          this.host.emit({ type: "compaction", status: "failed", summary: "Compaction aborted", ...(auto ? { auto: true } : {}) })
          return
        }
        if (!event.result) {
          const err = pickString(event, ["errorMessage"]) ?? "Compaction failed"
          this.host.emit({ type: "compaction", status: "failed", summary: err, ...(auto ? { auto: true } : {}) })
          return
        }
        if (event.willRetry === true) this.turnError = undefined
        const summary = pickString(asRecord(event.result), ["summary"])
        this.host.emit({
          type: "compaction",
          status: "completed",
          ...(summary ? { summary } : {}),
          ...(auto ? { auto: true } : {}),
        })
        return
      }
      case "auto_retry_start": {
        const attempt = positiveInt(event.attempt) ?? 1
        const maxAttempts = positiveInt(event.maxAttempts) ?? attempt
        const msg = pickString(event, ["errorMessage"]) ?? "Provider request failed"
        this.host.emit({ type: "notice", level: "warning", text: `Retrying (${attempt}/${maxAttempts}): ${msg}` })
        return
      }
      case "auto_retry_end": {
        if (event.success === true) {
          this.turnError = undefined
        } else {
          this.turnError = { type: "provider", message: pickString(event, ["finalError"]) ?? "Auto-retry failed" }
        }
        return
      }
      case "extension_ui_request": {
        void this.handleExtensionUiRequest(event)
        return
      }
      case "extension_error": {
        const msg = pickString(event, ["error", "message"]) ?? "Pi extension error"
        this.host.emit({ type: "notice", level: "error", text: msg })
        return
      }
      case "agent_end": {
        if (event.willRetry === true || this.compacting) return
        if (!this.running) return
        this.finishCurrentTurn()
        return
      }
      case "agent_settled": {
        if (event.aborted === true) this.aborted = true
        if (this.compacting || !this.running) return
        this.finishCurrentTurn()
        return
      }
    }
  }

  private async handleExtensionUiRequest(event: Record<string, unknown>) {
    const method = pickString(event, ["method"])
    if (!method) return
    if (method === "notify") {
      const text = pickString(event, ["message"])
      if (!text) return
      const notifyType = pickString(event, ["notifyType"])
      const level = notifyType === "warning" || notifyType === "error" ? notifyType : "info"
      this.host.emit({ type: "notice", text, level })
      return
    }
    if (method === "setTitle") {
      const title = pickString(event, ["title"])
      if (title) this.host.emit({ type: "title", title })
      return
    }
    if (method !== "confirm" && method !== "select" && method !== "input" && method !== "editor") return

    const id = pickString(event, ["id"])
    const rpc = this.rpc
    if (!id || !rpc) return

    const controller = new AbortController()
    this.pendingUi.set(id, controller)
    const timeoutMs = typeof event.timeout === "number" && event.timeout > 0 ? event.timeout : undefined
    const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined
    const respond = (payload: Record<string, unknown>) => {
      if (!this.pendingUi.delete(id)) return
      if (this.rpc === rpc) rpc.send({ type: "extension_ui_response", id, ...payload })
    }

    try {
      const title = pickString(event, ["title"]) ?? method
      const message = pickString(event, ["message"])

      if (method === "confirm") {
        const gated = parseToolGateConfirm(event, title, message)
        if (gated) {
          const answer = await this.host.permission(gated, controller.signal)
          if (controller.signal.aborted) {
            respond({ cancelled: true })
          } else {
            respond({ confirmed: answer.allow })
            if (!answer.allow && answer.interrupt) void this.interrupt()
          }
          return
        }
        const form: Pick<FormInfo, "title" | "fields"> = {
          title,
          fields: [
            {
              type: "boolean",
              key: "confirmed",
              title: "Confirm",
              ...(message ? { description: message } : {}),
              required: true,
            },
          ] as unknown as FormInfo["fields"],
        }
        const answers = await this.host.question(form, controller.signal)
        if (!answers || controller.signal.aborted) {
          respond({ cancelled: true })
        } else {
          const confirmed = answers.confirmed === true || answers.confirmed === "true"
          respond({ confirmed })
        }
        return
      }

      if (method === "select") {
        const rawOptions = Array.isArray(event.options) ? event.options : []
        const options = rawOptions.flatMap((entry) => {
          if (typeof entry === "string") return [{ value: entry, label: entry }]
          if (isRecord(entry)) {
            const value = pickString(entry, ["value", "id", "label"])
            if (!value) return []
            const label = pickString(entry, ["label", "name"]) ?? value
            const description = pickString(entry, ["description"])
            return [{ value, label, ...(description ? { description } : {}) }]
          }
          return []
        })
        const field: FormField = {
          type: "string",
          key: "value",
          title,
          ...(message ? { description: message } : {}),
          required: true,
          ...(options.length ? { options, custom: false } : {}),
        } as unknown as FormField
        const answers = await this.host.question({ title, fields: [field] as unknown as FormInfo["fields"] }, controller.signal)
        if (!answers || answers.value === undefined || controller.signal.aborted) {
          respond({ cancelled: true })
        } else {
          respond({ value: String(answers.value) })
        }
        return
      }

      // input / editor
      if (method === "input" && title === PI_GATE_TITLE) {
        const gated = parsePiGateInput(pickString(event, ["placeholder", "message"]))
        if (gated) {
          const answer = await this.host.permission(gated, controller.signal)
          if (controller.signal.aborted) {
            respond({ cancelled: true })
          } else {
            respond({
              value: JSON.stringify(answer.allow ? { allow: true } : { allow: false, reason: answer.message }),
            })
            if (!answer.allow && answer.interrupt) void this.interrupt()
          }
          return
        }
      }
      const placeholder = pickString(event, ["placeholder"])
      const prefill = pickString(event, ["prefill", "default"])
      const description = [message, placeholder].filter(Boolean).join("\n\n") || undefined
      const field: FormField = {
        type: "string",
        key: "value",
        title,
        ...(description ? { description } : {}),
        ...(prefill ? { default: prefill } : {}),
        required: true,
      } as unknown as FormField
      const answers = await this.host.question({ title, fields: [field] as unknown as FormInfo["fields"] }, controller.signal)
      if (!answers || answers.value === undefined || controller.signal.aborted) {
        respond({ cancelled: true })
      } else {
        respond({ value: String(answers.value) })
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.host.log("pi extension UI request failed", { method, error: errorMessage(error) })
      }
      respond({ cancelled: true })
    } finally {
      if (timer) clearTimeout(timer)
      this.pendingUi.delete(id)
    }
  }

  private emitUsage(rawUsage: unknown, modelSlug?: string) {
    const parsed = parseUsage(rawUsage)
    if (!parsed) return
    const contextWindow = (modelSlug ? this.modelContextWindows.get(modelSlug) : undefined) ?? this.currentContextWindow
    this.host.emit({
      type: "usage",
      ...(parsed.context ? { context: parsed.context } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(parsed.cost !== undefined ? { cost: parsed.cost } : {}),
    })
  }

  private flushOpenStreams() {
    for (const [id, text] of this.textStreams) {
      if (text) this.host.emit({ type: "text.done", id, text })
    }
    this.textStreams.clear()
    for (const [id, text] of this.thinkingStreams) {
      if (text) this.host.emit({ type: "reasoning.done", id, text })
    }
    this.thinkingStreams.clear()
  }

  private finishCurrentTurn() {
    if (this.interrupting || this.aborted) {
      this.finishTurn({ outcome: "interrupted" })
    } else if (this.turnError) {
      this.finishTurn({ outcome: "failed", error: this.turnError })
    } else {
      this.finishTurn({ outcome: "succeeded" })
    }
  }

  private finishTurn(input: { readonly outcome: "succeeded" | "failed" | "interrupted"; readonly error?: { readonly type: string; readonly message: string } }) {
    if (!this.running) return
    clearTimeout(this.interruptTimer)
    this.interruptTimer = undefined
    this.flushOpenStreams()
    for (const call of this.activeTools.values()) {
      this.host.emit({ type: "tool.done", id: call.id, output: "", error: "Interrupted" })
    }
    this.activeTools.clear()
    // Steered prompts the turn never read go back to Mi.
    for (const promptId of this.steered) {
      this.host.emit({ type: "prompt.dropped", promptId })
    }
    this.steered.length = 0
    this.running = false
    this.interrupting = false
    this.aborted = false
    this.awaitingInitialUserMessage = false
    this.compacting = false
    this.turnError = undefined
    this.host.emit({ type: "turn.completed", ...input })
    if (this.needsRestart) {
      this.needsRestart = false
      void this.stop()
    }
  }
}

// ── Helpers: Probe, Models, Commands, Usage ──────────────────────────────────────────────────

async function probeVersion(runtime: PiRuntime, executable: string): Promise<string | undefined> {
  const exec = runtime.runCommand ?? (runtime.connect ? undefined : runCommand)
  if (!exec) return undefined
  try {
    const output = await exec([executable, "--version"], {
      ...(runtime.env ? { env: runtime.env } : {}),
      timeoutMs: VERSION_TIMEOUT_MS,
    })
    if (output.code !== 0) return undefined
    const line = output.stdout.trim().split(/\r?\n/)[0]?.trim()
    return line || undefined
  } catch {
    return undefined
  }
}

function modelSlugOf(model: unknown): string | undefined {
  const id = pickString(model, ["id"])
  if (!id) return undefined
  const provider = pickString(model, ["provider"])
  return provider ? `${provider}/${id}` : id
}

function supportedThinkingLevels(model: Record<string, unknown>): ReadonlyArray<PiThinkingLevel> {
  if (model.reasoning !== true) return []
  const map = isRecord(model.thinkingLevelMap) ? model.thinkingLevelMap : undefined
  return PI_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level]
    if (mapped === null) return false
    if (level === "xhigh" || level === "max") return mapped !== undefined
    return true
  })
}

function clampThinkingLevel(input: string | undefined, available: ReadonlyArray<PiThinkingLevel>): PiThinkingLevel | undefined {
  if (!input || available.length === 0) return undefined
  const index = PI_THINKING_LEVELS.indexOf(input as PiThinkingLevel)
  if (index < 0) return undefined
  if (available.includes(input as PiThinkingLevel)) return input as PiThinkingLevel
  for (let i = index + 1; i < PI_THINKING_LEVELS.length; i++) {
    const higher = PI_THINKING_LEVELS[i]!
    if (available.includes(higher)) return higher
  }
  for (let i = index - 1; i >= 0; i--) {
    const lower = PI_THINKING_LEVELS[i]!
    if (available.includes(lower)) return lower
  }
  return available[0]
}

function parseModels(data: unknown, state: Record<string, unknown>): ModelInfo[] {
  const raw = asRecord(data).models
  if (!Array.isArray(raw)) return []
  const activeSlug = modelSlugOf(state.model)
  const activeThinking = pickString(state, ["thinkingLevel"])
  const seen = new Set<string>()
  const out: ModelInfo[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const id = modelSlugOf(entry)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = pickString(entry, ["name"]) ?? id
    const variants = supportedThinkingLevels(entry)
    const defaultVariant = id === activeSlug ? clampThinkingLevel(activeThinking, variants) : undefined
    const contextWindow = positiveInt(entry.contextWindow)
    out.push({
      id,
      name,
      ...(variants.length ? { variants } : {}),
      ...(defaultVariant ? { defaultVariant } : {}),
      ...(contextWindow ? { contextWindow } : {}),
    })
  }
  return out
}

function resolveDefaultModel(state: Record<string, unknown>, models: ReadonlyArray<ModelInfo>): string | undefined {
  const active = modelSlugOf(state.model)
  if (active && models.some((model) => model.id === active)) return active
  return models[0]?.id
}

function resolveModelSlug(
  slug: string,
  available: ReadonlyArray<Record<string, unknown>>,
): { readonly provider: string; readonly modelId: string } | undefined {
  for (const entry of available) {
    const provider = pickString(entry, ["provider"])
    const modelId = pickString(entry, ["id"])
    if (provider && modelId && `${provider}/${modelId}` === slug) return { provider, modelId }
  }
  const slash = slug.indexOf("/")
  if (slash <= 0 || slash === slug.length - 1) return undefined
  return { provider: slug.slice(0, slash), modelId: slug.slice(slash + 1) }
}

function parseCommands(data: unknown, directory?: string): CommandInfo[] {
  const raw = asRecord(data).commands
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: CommandInfo[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const rawName = pickString(entry, ["name"])
    if (!rawName) continue
    const isSkill = pickString(entry, ["source"]) === "skill"
    const name = isSkill && rawName.startsWith("skill:") ? rawName.slice("skill:".length) : rawName
    if (!name || seen.has(name)) continue
    seen.add(name)
    const description = pickString(entry, ["shortDescription", "description"])
    const skillPath = isSkill ? pickString(entry, ["path", "filePath"]) : undefined
    const location = isSkill ? pickString(entry, ["location"]) : undefined
    const skillOrigin = isSkill
      ? (skillPath ? classifySkillPath(skillPath, { directory }) : undefined) ??
        (location === "project" ? "project" : undefined)
      : undefined
    out.push({
      name,
      ...(description ? { description } : {}),
      ...(isSkill ? { skill: true } : {}),
      ...(skillOrigin ? { skillOrigin } : {}),
    })
  }
  return out
}

function parseUsage(raw: unknown): { readonly context?: TokenUsageInfo; readonly cost?: number } | undefined {
  if (!isRecord(raw)) return undefined
  const input = nonNegInt(raw.input) ?? 0
  const output = nonNegInt(raw.output) ?? 0
  const cacheRead = nonNegInt(raw.cacheRead) ?? 0
  const cacheWrite = nonNegInt(raw.cacheWrite) ?? 0
  const reasoning = nonNegInt(raw.reasoning) ?? 0
  const totalCost = isRecord(raw.cost) && typeof raw.cost.total === "number" && Number.isFinite(raw.cost.total) && raw.cost.total > 0 ? raw.cost.total : undefined
  const totalTokens = input + output + cacheRead + cacheWrite + reasoning
  if (totalTokens === 0 && totalCost === undefined) return undefined
  return {
    ...(totalTokens > 0
      ? {
          context: {
            input,
            output,
            reasoning,
            cache: { read: cacheRead, write: cacheWrite },
          },
        }
      : {}),
    ...(totalCost !== undefined ? { cost: totalCost } : {}),
  }
}

// ── Helpers: Prompts, Tools, Diffs, Extension UI ─────────────────────────────────────────────

async function buildPromptPayload(prompt: Prompt, host: DriverHost): Promise<{
  readonly message: string
  readonly images: Array<{ readonly type: "image"; readonly data: string; readonly mimeType: string }>
}> {
  const images: Array<{ readonly type: "image"; readonly data: string; readonly mimeType: string }> = []
  const extraPaths: string[] = []
  for (const file of prompt.files) {
    if (file.mime.startsWith("image/")) {
      try {
        const bytes = await readFile(file.path)
        images.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: file.mime })
      } catch (error) {
        host.log("pi could not read image attachment; referencing path instead", { path: file.path, error: errorMessage(error) })
        extraPaths.push(file.path)
      }
    } else {
      extraPaths.push(file.path)
    }
  }
  const message = extraPaths.length ? `${prompt.text}\n\n${extraPaths.join("\n")}` : prompt.text
  return { message, images }
}

const stripAt = (value: string | undefined) => (value?.startsWith("@") ? value.slice(1) : value)

function sanitizePiNativeInput(args: Record<string, unknown>): Record<string, unknown> {
  let next: Record<string, unknown> | undefined
  for (const key of ["path", "file_path", "filePath"] as const) {
    const val = args[key]
    if (typeof val === "string" && val.startsWith("@")) {
      next ??= { ...args }
      next[key] = val.slice(1)
    }
  }
  return next ?? args
}

function piTool(id: string, name: string, args: Record<string, unknown>): ToolCall {
  const nativeName = name === "powershell" ? "bash" : name === "find" ? "glob" : name
  const native = { name: nativeName, input: sanitizePiNativeInput(args) }
  switch (name) {
    case "bash":
    case "powershell":
      return toolCall(id, "bash", { command: pickString(args, ["command"]) ?? "", description: pickString(args, ["description"]) }, native)
    case "read":
      return toolCall(id, "read", { path: stripAt(pickString(args, ["path", "file_path"])) ?? "", offset: args.offset, limit: args.limit }, native)
    case "write":
      return toolCall(id, "write", { path: stripAt(pickString(args, ["path", "file_path"])) ?? "", content: args.content }, native)
    case "edit":
      return toolCall(id, "edit", { path: stripAt(pickString(args, ["path", "file_path"])) ?? "" }, native)
    case "grep":
      return toolCall(id, "grep", { pattern: pickString(args, ["pattern", "query"]) ?? "", path: stripAt(pickString(args, ["path", "glob"])) }, native)
    case "find":
      return toolCall(id, "glob", { pattern: pickString(args, ["pattern", "glob"]) ?? "*", path: stripAt(pickString(args, ["path"])) }, native)
    case "ls":
      return toolCall(id, "glob", { pattern: "*", path: stripAt(pickString(args, ["path"])) }, native)
    case "web_fetch":
    case "webfetch":
      return toolCall(id, "webfetch", { url: pickString(args, ["url"]) ?? "" }, native)
    case "web_search":
    case "websearch":
      return toolCall(id, "websearch", { query: pickString(args, ["query"]) ?? "" }, native)
    case "todo_write":
    case "todowrite":
      return toolCall(id, "todowrite", { todos: Array.isArray(args.todos) ? args.todos : [] }, native)
    default: {
      const mcp = /^mcp__([^_]+)__(.+)$/.exec(name)
      if (mcp) return toolCall(id, `${mcp[1]}_${mcp[2]}`, args, native)
      return toolCall(id, name, args, native)
    }
  }
}

function piToolResult(
  call: ToolCall,
  result: Record<string, unknown>,
  isError: boolean,
): { readonly output: string; readonly error?: string; readonly metadata?: Record<string, unknown> } {
  const output = contentText(result.content)
  const details = asRecord(result.details)
  const structured = asRecord(result.structuredContent)
  const nativeName = call.native.name

  if (nativeName === "bash" || nativeName === "powershell") {
    const exit = numberOf(structured.exit_code) ?? numberOf(details.exitCode) ?? numberOf(details.exit_code)
    const metadata = defined({ output, exit })
    if (isError) return { output, error: output.trim() || (exit !== undefined ? `Exit code ${exit}` : "Command failed"), metadata }
    return { output, metadata }
  }

  if (nativeName === "edit" || nativeName === "write") {
    const filePath = stripAt(pickString(call.input, ["path"])) ?? ""
    const file = buildEditMetadata(call, details, filePath)
    const metadata = file ? { files: [file] } : undefined
    if (isError) return { output, error: output.trim() || "File edit failed", ...(metadata ? { metadata } : {}) }
    return { output: output || (filePath ? `Edited ${filePath}` : ""), ...(metadata ? { metadata } : {}) }
  }

  if (isError) return { output, error: output.trim() || "Tool execution failed" }
  return { output }
}

function buildEditMetadata(call: ToolCall, details: Record<string, unknown>, filePath: string) {
  if (!filePath) return undefined
  const patch = pickString(details, ["patch", "diff"])
  if (patch) {
    return patchMeta(filePath, call.native.name === "write" ? "add" : "update", patch)
  }
  const input = call.native.input
  if (call.native.name === "write" && typeof input.content === "string") {
    return makeFilePatch({ filePath, oldText: null, newText: input.content })
  }
  if (call.native.name === "edit" && typeof input.oldText === "string" && typeof input.newText === "string") {
    return makeFilePatch({ filePath, oldText: input.oldText, newText: input.newText })
  }
  return undefined
}

function parsePiGateInput(raw: string | undefined): ToolCall | undefined {
  if (!raw) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const rawToolName = pickString(parsed, ["toolName"])
  if (!rawToolName) return undefined
  const toolName = rawToolName === "powershell" ? "bash" : rawToolName === "find" ? "glob" : rawToolName
  const id = pickString(parsed, ["toolCallId"]) ?? `gate-${Date.now()}`
  const args = isRecord(parsed.input) ? parsed.input : {}
  return piTool(id, toolName, args)
}

function parseToolGateConfirm(event: Record<string, unknown>, title: string, message: string | undefined): ToolCall | undefined {
  const explicitTool = pickString(event, ["toolName"])
  const matchedTool = /^Allow (\S+)\?$/.exec(title)?.[1]
  const rawToolName = explicitTool ?? matchedTool
  if (!rawToolName) return undefined
  const toolName = rawToolName === "powershell" ? "bash" : rawToolName === "find" ? "glob" : rawToolName
  const id = pickString(event, ["toolCallId", "id"]) ?? `confirm-${Date.now()}`
  const args = isRecord(event.args)
    ? event.args
    : message
      ? toolName === "bash"
        ? { command: message }
        : toolName === "glob" || toolName === "grep"
          ? { pattern: message }
          : { path: message }
      : {}
  return piTool(id, toolName, args)
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((block) => {
      if (!isRecord(block)) return []
      if (block.type === "text" && typeof block.text === "string") return [block.text]
      return []
    })
    .join("")
}

function isAutoCompaction(event: Record<string, unknown>): boolean {
  if (event.type === "auto_compaction_start" || event.type === "auto_compaction_end") return true
  const reason = pickString(event, ["reason"])
  return reason !== undefined && reason !== "manual"
}

// ── Helpers: Native Sessions (JSONL) ─────────────────────────────────────────────────────────

function resolveNativeId(state: Record<string, unknown>, cwd: string): string | undefined {
  const file = pickString(state, ["sessionFile"])
  if (file) return path.resolve(cwd, file)
  return pickString(state, ["sessionId"])
}

function expandHome(input: string): string {
  if (input === "~") return os.homedir()
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2))
  return input
}

function resolveSessionsDir(runtime: PiRuntime): string {
  if (runtime.sessionDir) return path.resolve(expandHome(runtime.sessionDir))
  const env = runtime.env ?? process.env
  if (env.PI_CODING_AGENT_SESSION_DIR) return path.resolve(expandHome(env.PI_CODING_AGENT_SESSION_DIR))
  const agentDir = env.PI_CODING_AGENT_DIR ? path.resolve(expandHome(env.PI_CODING_AGENT_DIR)) : path.join(os.homedir(), ".pi", "agent")
  try {
    const raw = readFileSync(path.join(agentDir, "settings.json"), "utf8")
    const configured = pickString(JSON.parse(raw), ["sessionDir"])
    if (configured) {
      const expanded = expandHome(configured)
      if (path.isAbsolute(expanded)) return path.resolve(expanded)
    }
  } catch {}
  return path.join(agentDir, "sessions")
}

function collectJsonlFiles(root: string): string[] {
  const out: string[] = []
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const full = path.join(root, entry.name)
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        out.push(full)
      } else if (entry.isDirectory()) {
        try {
          for (const child of readdirSync(full, { withFileTypes: true })) {
            if (child.isFile() && child.name.endsWith(".jsonl")) out.push(path.join(full, child.name))
          }
        } catch {}
      }
    }
  } catch {}
  return out
}

function resolveSessionFile(runtime: PiRuntime, id: string): string | undefined {
  if (existsSync(id)) return id
  const dir = resolveSessionsDir(runtime)
  if (!existsSync(dir)) return undefined
  const files = collectJsonlFiles(dir)
  const exactBase = `${id}.jsonl`
  const exactSuffix = `_${id}.jsonl`
  return (
    files.find((file) => {
      const base = path.basename(file)
      return base === id || base === exactBase || base.endsWith(exactSuffix)
    }) ?? files.find((file) => path.basename(file).includes(id))
  )
}

async function readSessionSummary(filePath: string): Promise<NativeSession | undefined> {
  let handle: FileHandle | undefined
  try {
    handle = await open(filePath, "r")
    const stat = await handle.stat()
    let lines: string[]
    if (stat.size <= SUMMARY_CHUNK_BYTES * 2) {
      const buf = Buffer.alloc(stat.size)
      const { bytesRead } = await handle.read(buf, 0, stat.size, 0)
      lines = buf.subarray(0, bytesRead).toString("utf8").split("\n")
    } else {
      const headBuf = Buffer.alloc(SUMMARY_CHUNK_BYTES)
      const { bytesRead: headRead } = await handle.read(headBuf, 0, SUMMARY_CHUNK_BYTES, 0)
      const headLines = headBuf.subarray(0, headRead).toString("utf8").split("\n")
      headLines.pop()

      const tailOffset = stat.size - SUMMARY_CHUNK_BYTES
      const tailBuf = Buffer.alloc(SUMMARY_CHUNK_BYTES)
      const { bytesRead: tailRead } = await handle.read(tailBuf, 0, SUMMARY_CHUNK_BYTES, tailOffset)
      const tailLines = tailBuf.subarray(0, tailRead).toString("utf8").split("\n")
      tailLines.shift()
      lines = [...headLines, ...tailLines]
    }
    let directory: string | undefined
    let created: number | undefined
    let title: string | undefined
    let firstPrompt: string | undefined
    for (const line of lines) {
      if (!line.trim()) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (!isRecord(parsed)) continue
      if (parsed.type === "session") {
        directory = pickString(parsed, ["cwd"])
        const ts = pickString(parsed, ["timestamp"])
        if (ts) {
          const ms = Date.parse(ts)
          if (Number.isFinite(ms)) created = ms
        }
      } else if (parsed.type === "session_info") {
        const name = pickString(parsed, ["name"])
        if (name) title = name
      } else if (!firstPrompt && parsed.type === "message") {
        const msg = asRecord(parsed.message)
        if (pickString(msg, ["role"]) === "user") {
          const text = contentText(msg.content).trim()
          if (text) firstPrompt = text.split("\n")[0]!.slice(0, 100)
        }
      }
    }
    if (!directory) return undefined
    return {
      id: filePath,
      title: title ?? firstPrompt ?? "Pi session",
      directory,
      updated: Math.round(stat.mtimeMs),
      ...(created !== undefined ? { created } : {}),
    }
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => {})
  }
}

function traceBranch(entries: ReadonlyArray<Record<string, unknown>>, leafId?: string): Record<string, unknown>[] {
  const byId = new Map<string, Record<string, unknown>>()
  let lastId: string | undefined = leafId
  for (const entry of entries) {
    const id = pickString(entry, ["id"])
    if (id) {
      byId.set(id, entry)
      if (!leafId) lastId = id
    }
  }
  if (!lastId || !byId.has(lastId)) return [...entries]
  const branch: Record<string, unknown>[] = []
  const visited = new Set<string>()
  let cursor: string | undefined = lastId
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const node = byId.get(cursor)
    if (!node) break
    branch.unshift(node)
    cursor = pickString(node, ["parentId"])
  }
  return branch
}

function parseSessionMessages(filePath: string): NativeMessage[] {
  let raw: string
  try {
    raw = readFileSync(filePath, "utf8")
  } catch {
    return []
  }
  const entries: Record<string, unknown>[] = []
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      if (isRecord(parsed) && parsed.type !== "session") entries.push(parsed)
    } catch {}
  }
  const branch = traceBranch(entries)
  const out: NativeMessage[] = []
  type ToolEntry = NonNullable<NativeMessage["tools"]>[number]
  let assistant:
    | { id: string; time: number; text: string[]; reasoning: string[]; tools: ToolEntry[]; toolIndex: Map<string, number>; model?: string }
    | undefined

  const flush = () => {
    if (!assistant) return
    out.push({
      id: assistant.id,
      role: "assistant",
      time: assistant.time,
      ...(assistant.text.length ? { text: assistant.text.join("\n\n") } : {}),
      ...(assistant.reasoning.length ? { reasoning: assistant.reasoning.join("\n\n") } : {}),
      ...(assistant.tools.length ? { tools: assistant.tools } : {}),
      ...(assistant.model ? { model: assistant.model } : {}),
    })
    assistant = undefined
  }

  for (const entry of branch) {
    if (entry.type !== "message") continue
    const msg = asRecord(entry.message)
    const role = pickString(msg, ["role"])
    const id = pickString(entry, ["id"]) ?? `pi-${out.length}`
    const ts = pickString(entry, ["timestamp"])
    const time = ts && Number.isFinite(Date.parse(ts)) ? Date.parse(ts) : 0

    if (role === "user") {
      flush()
      const text = contentText(msg.content).trim()
      if (text) out.push({ id, role: "user", time, text })
      continue
    }

    if (role === "assistant") {
      const model = modelSlugOf({ provider: msg.provider, id: msg.model })
      assistant ??= { id, time, text: [], reasoning: [], tools: [], toolIndex: new Map(), ...(model ? { model } : {}) }
      assistant.id = id
      if (model) assistant.model = model
      const content = Array.isArray(msg.content) ? msg.content : []
      for (const block of content) {
        if (!isRecord(block)) continue
        if (block.type === "text" && typeof block.text === "string" && block.text) {
          assistant.text.push(block.text)
        } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
          assistant.reasoning.push(block.thinking)
        } else if (block.type === "toolCall") {
          const callId = pickString(block, ["id"]) ?? `tool-${assistant.tools.length}`
          const callName = pickString(block, ["name"]) ?? "tool"
          const call = piTool(callId, callName, asRecord(block.arguments))
          assistant.toolIndex.set(callId, assistant.tools.length)
          assistant.tools.push(call)
        }
      }
      continue
    }

    if (role === "toolResult" && assistant) {
      const callId = pickString(msg, ["toolCallId"])
      const idx = callId !== undefined ? assistant.toolIndex.get(callId) : undefined
      if (idx !== undefined) {
        const existing = assistant.tools[idx]!
        const mapped = piToolResult(existing, msg, msg.isError === true)
        assistant.tools[idx] = { ...existing, ...mapped }
      }
    }
  }
  flush()
  return out
}

const numberOf = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
const nonNegInt = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined)
const positiveInt = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined)
