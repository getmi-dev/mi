// Vercel Labs `fx` through `fx acp`, its Agent Client Protocol server: one unmodified `fx` process per Mi session,
// using the user's own `fx login` credentials across backends (Vercel AI Gateway, Google, Codex, Grok, or configured
// endpoints). Mi never opens an ACP session during `probe()` because `fx` persists every opened session on disk;
// status probing runs `fx --version`, `fx status --json`, and `fx models --json` instead.
//
// fx specifics (0.0.13–0.0.21, as T3 Code found them):
// - `provider`, `model`, `effort`, and `mode` are exposed as ACP `configOptions`; changing `provider` refreshes the
//   `model` and `effort` catalogs, so `<backend>:<model>` switches write `provider` first, then `model`, then `effort`.
// - `fx` may report `mode: "ask"` on a new or loaded session while still enforcing its saved permission mode (`auto`)
//   until the client explicitly writes `mode`, so Mi always sends the first mode write after opening a session and
//   never selects `auto`, `code`, or `full-access` (so every action reaches Mi's permission rules).
// - Sessions reopen with `session/load` (history replay skipped by AcpSession); cancelled prompts settle cleanly with
//   `stopReason: "cancelled"`; native `subagent` calls stream no child frames and clip tool output at 199 bytes.
import { readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { SessionConfigOption } from "@agentclientprotocol/sdk"
import type { CommandInfo, DriverHost, DriverSession, HarnessStatus, ModelInfo, StartInput, ToolCall } from "../driver"
import { AcpDriver, AcpSession, flatOptions, isEffortOption, PROBE_TIMEOUT_MS, type AcpRuntime } from "./acp"
import { acpToolResult, kindTool, namedTool, pick, record, taskTool, toolCall, type AcpToolResult, type AcpToolState } from "./acp-tools"
import { runCommand, type CommandOutput } from "./driver-base"

const SIGN_IN = "fx is not signed in. Run `fx login`, then try again."
const DEFAULT_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const
const DEFAULT_EFFORT = "medium"
const SEARCH_GLOB_TOOLS = new Set(["glob", "find_files"])
const SKILL_DISCOVERY_WARNING_RE = /skill discovery warning:/i
const SKILL_DISCOVERY_WARNING_LINE_RE = /^\s*skill discovery warning:/i

/** fx's built-in backends in the order its `provider` config option lists them. */
const BUILT_IN_BACKENDS = [
  { id: "gateway", name: "Vercel AI Gateway", login: "fx login" },
  { id: "google", name: "Google", login: "fx login google" },
  { id: "codex", name: "Codex subscription", login: "fx login codex" },
  { id: "grok", name: "Grok subscription", login: "fx login grok" },
] as const

export interface FxExecOptions {
  readonly cwd?: string
  readonly env?: Record<string, string>
  readonly timeoutMs?: number
}

export interface FxRuntime extends AcpRuntime {
  /** Short-lived CLI runner used for `probe()` (`fx --version`, `fx status`, `fx models`). Defaults to `runCommand`. */
  readonly exec?: (command: ReadonlyArray<string>, options?: FxExecOptions) => Promise<CommandOutput>
  /** Environment snapshot for CLI probes and `~/.fx` lookup. */
  readonly env?: () => Record<string, string>
  /** Reads a UTF-8 file (used for `$FX_HOME/settings.json` custom backends). */
  readonly readFile?: (filePath: string) => Promise<string | undefined>
}

const RUNTIME: FxRuntime = {
  executable: () => Bun.which("fx") ?? undefined,
  exec: runCommand,
  env: () => process.env as Record<string, string>,
  readFile: (filePath) => readFile(filePath, "utf8").catch(() => undefined),
}

export interface FxStatusInfo {
  readonly auth?: string
  readonly authHelp?: string
  readonly model?: string
  readonly modelSource?: string
  readonly effort?: string
  readonly buildRevision?: string
  readonly commands?: ReadonlyArray<CommandInfo>
}

interface FxBackendSpec {
  readonly id: string
  readonly name: string
  readonly login?: string
}

interface FxBackendProbe {
  readonly id: string
  readonly name: string
  readonly login?: string
  readonly signedIn: boolean | undefined
  readonly models: ReadonlyArray<ModelInfo> | undefined
}

export class FxDriver extends AcpDriver<FxRuntime> {
  readonly id = "fx"
  readonly name = "fx"
  readonly binary = "fx"
  readonly signIn = SIGN_IN

  constructor(runtime: FxRuntime = RUNTIME) {
    super(runtime)
  }

  args() {
    return ["acp"]
  }

  mapTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
    return fxTool(state, mcpServers)
  }

  override isSignInError(error: unknown) {
    const value = error as { code?: number; message?: string }
    return value?.code === -32000 || /not (?:logged|signed) in|fx login|needs access to|needs a .* login|api.?key|authenticat/i.test(value?.message ?? "")
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new FxSession(input, host, this)
  }

  /**
   * Probes `fx` using CLI commands (`fx --version`, `fx status --json`, `fx models --json`) instead of opening an ACP
   * session, because `fx` persists every opened ACP session under `~/.fx`.
   */
  protected override async probe(executable: string): Promise<HarnessStatus> {
    const env = this.probeEnv()
    const versionOut = await this.exec([executable, "--version"], { env, timeoutMs: PROBE_TIMEOUT_MS })
    if (versionOut.code !== 0) {
      return {
        installed: true,
        models: [],
        problem: "fx is installed but failed to run.",
        checkedAt: Date.now(),
      }
    }

    const topStatusOut = await this.runStatus(executable, env)
    const topStatus = topStatusOut.code === 0 ? parseFxStatus(topStatusOut.stdout) : undefined
    const version = parseFxVersion(versionOut.stdout) ?? topStatus?.buildRevision

    if (topStatus?.commands?.length) {
      this.knownCommands = topStatus.commands.map((command) => command.name)
    }

    const customBackends = await this.readConfiguredBackends()
    const specs: FxBackendSpec[] = [...BUILT_IN_BACKENDS, ...customBackends.map((id) => ({ id, name: id }))]
    const probed = (await Promise.all(specs.map((spec) => this.probeBackend(executable, env, spec)))).filter(
      (entry): entry is FxBackendProbe => entry !== undefined,
    )

    const topAuth = authState(topStatus?.auth)
    const signedInBackend = probed.find((backend) => backend.signedIn === true)
    const signedIn =
      topAuth.status === "authenticated" || signedInBackend !== undefined
        ? true
        : topAuth.status === "unauthenticated" || (probed.length > 0 && probed.every((backend) => backend.signedIn === false))
          ? false
          : undefined

    if (signedIn === false) {
      this.signedOut()
      return {
        installed: true,
        signedIn: false,
        ...(version ? { version } : {}),
        models: [],
        ...(topStatus?.commands?.length ? { commands: topStatus.commands } : {}),
        problem: topStatus?.authHelp ?? this.signIn,
        checkedAt: Date.now(),
      }
    }

    if (signedIn === undefined) {
      return {
        installed: true,
        ...(version ? { version } : {}),
        models: [],
        ...(topStatus?.commands?.length ? { commands: topStatus.commands } : {}),
        problem: "fx is installed but login state could not be determined.",
        checkedAt: Date.now(),
      }
    }

    this.signedInNow()
    const activeBackends = probed.filter((backend) => backend.signedIn !== false && backend.models?.length)
    const multiBackend = activeBackends.length > 1
    const models: ModelInfo[] = activeBackends.flatMap((backend) =>
      (backend.models ?? []).map((model) => ({
        ...model,
        name: multiBackend ? `${model.name} (${backend.name})` : model.name,
      })),
    )

    const defaultBackendId = statusBackendId(topStatus?.modelSource)
    const defaultBackend = probed.find((backend) => backend.id === defaultBackendId)
    const defaultCandidate = topStatus?.model ? `${defaultBackendId}:${topStatus.model}` : undefined
    const defaultModel =
      defaultCandidate && models.some((model) => model.id === defaultCandidate)
        ? defaultCandidate
        : models[0]?.id

    const warning =
      defaultBackend?.signedIn === false
        ? `fx's default backend (${defaultBackend.name}) is signed out. Pick a model on another backend or run \`${defaultBackend.login ?? "fx login"}\`.`
        : models.length === 0
          ? "fx is installed but model listing failed."
          : undefined

    const account = topAuth.status === "authenticated" ? topAuth.label : signedInBackend?.name
    return {
      installed: true,
      signedIn: true,
      ...(version ? { version } : {}),
      ...(account ? { account } : {}),
      models,
      ...(defaultModel ? { defaultModel } : {}),
      ...(topStatus?.commands?.length ? { commands: topStatus.commands } : {}),
      ...(warning ? { warning } : {}),
      checkedAt: Date.now(),
    }
  }

  private exec(command: ReadonlyArray<string>, options: FxExecOptions = {}): Promise<CommandOutput> {
    return (this.runtime.exec ?? runCommand)(command, options)
  }

  private probeEnv(): Record<string, string> {
    const base = this.runtime.env ? { ...this.runtime.env() } : this.runtime.exec ? {} : { ...(process.env as Record<string, string>) }
    for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "BROWSER"]) delete base[key]
    base.DO_NOT_TRACK = "1"
    return base
  }

  private async runStatus(executable: string, env: Record<string, string>): Promise<CommandOutput> {
    const output = await this.exec([executable, "status", "--json"], { env, timeoutMs: PROBE_TIMEOUT_MS })
    if (output.code === 0 || isUnknownBackend(output)) return output
    if (/unknown flag|unexpected argument|--json/i.test(`${output.stdout}\n${output.stderr}`)) {
      return this.exec([executable, "status"], { env, timeoutMs: PROBE_TIMEOUT_MS })
    }
    return output
  }

  private async probeBackend(executable: string, baseEnv: Record<string, string>, spec: FxBackendSpec): Promise<FxBackendProbe | undefined> {
    // fx refuses a backend without a saved model unless FX_MODEL is set; status/models ignore the value itself.
    const env = { ...baseEnv, FX_PROVIDER: spec.id, FX_MODEL: "default" }
    const statusOut = await this.runStatus(executable, env).catch(() => undefined)
    if (!statusOut || isUnknownBackend(statusOut)) return undefined
    if (statusOut.code !== 0) {
      return { id: spec.id, name: spec.name, ...(spec.login ? { login: spec.login } : {}), signedIn: undefined, models: undefined }
    }
    const status = parseFxStatus(statusOut.stdout)
    const auth = authState(status.auth).status
    const signedIn = auth === "unknown" ? undefined : auth === "authenticated"
    if (signedIn === false) {
      return { id: spec.id, name: spec.name, ...(spec.login ? { login: spec.login } : {}), signedIn: false, models: undefined }
    }
    const modelsOut = await this.exec([executable, "models", "--json"], { env, timeoutMs: PROBE_TIMEOUT_MS }).catch(() => undefined)
    const models = modelsOut && modelsOut.code === 0 ? parseFxModels(modelsOut.stdout, spec.id) : undefined
    return { id: spec.id, name: spec.name, ...(spec.login ? { login: spec.login } : {}), signedIn, models }
  }

  /** Configured custom endpoints live under `providers` in `$FX_HOME/settings.json` (or `~/.fx/settings.json`). */
  private async readConfiguredBackends(): Promise<string[]> {
    const reader = this.runtime.readFile ?? (this.runtime.exec ? undefined : RUNTIME.readFile)
    if (!reader) return []
    const env = this.runtime.env ? this.runtime.env() : (process.env as Record<string, string>)
    const fxHome = env.FX_HOME?.trim()
    const home = env.HOME?.trim() || os.homedir()
    const profileDir = fxHome || (home ? path.join(home, ".fx") : "")
    if (!profileDir) return []
    const text = await reader(path.join(profileDir, "settings.json"))
    if (!text) return []
    return parseFxConfiguredBackends(text)
  }
}

class FxSession extends AcpSession<FxDriver> {
  protected override readonly reopen = "load"
  protected override readonly buildMode = "ask"
  /** fx may report `ask` while enforcing its saved mode until the client writes `mode` at least once per session. */
  private modeWritten = false
  private trimLeadingNewlines = false

  protected override opened() {
    this.modeWritten = false
    this.trimLeadingNewlines = false
  }

  protected override reset() {
    this.modeWritten = false
    this.trimLeadingNewlines = false
  }

  /** Strips `skill discovery warning:` lines fx emits on `agent_message_chunk` and logs them instead. */
  protected override filterMessageChunk(text: string): string | undefined {
    if (!SKILL_DISCOVERY_WARNING_RE.test(text)) {
      if (!this.trimLeadingNewlines) return text
      const trimmed = text.replace(/^\r?\n+/, "")
      if (trimmed.length === 0) return undefined
      this.trimLeadingNewlines = false
      return trimmed
    }
    const kept: string[] = []
    const warnings: string[] = []
    for (const line of text.split(/\r?\n/)) {
      if (SKILL_DISCOVERY_WARNING_LINE_RE.test(line)) warnings.push(line.trim())
      else kept.push(line)
    }
    if (warnings.length === 0) return text
    for (const warning of warnings) this.host.log("fx skill discovery warning", { warning })
    const remaining = kept.join("\n").replace(/^\n+/, "")
    this.trimLeadingNewlines = remaining.length === 0
    return remaining.length > 0 ? remaining : undefined
  }

  protected override toolResult(state: AcpToolState): AcpToolResult {
    return fxToolResult(state)
  }

  protected override toolChanged(state: AcpToolState, mapped: ToolCall, finished: boolean) {
    if (mapped.name !== "task") return
    let child = this.subagents.get(state.toolCallId)
    if (!child) {
      const prompt = pick(mapped.input, ["prompt"])
      const title = pick(mapped.input, ["description"])
      const agent = pick(mapped.input, ["subagent_type"]) ?? "fx"
      const model = pick(mapped.input, ["model"])
      child = this.addSubagent({ id: state.toolCallId, acp: false, canCancel: false, running: true, ...(prompt ? { prompt } : {}) })
      this.host.emit({
        type: "subagent.started",
        id: child.id,
        toolCallId: state.toolCallId,
        agent,
        ...(title ? { title } : {}),
        ...(prompt ? { prompt } : {}),
        ...(model ? { model } : {}),
      })
    }
    if (!finished) return
    const result = this.toolResult(state)
    this.finishSubagent(child, {
      outcome: result.error ? "failed" : "succeeded",
      ...(result.output ? { summary: result.output } : {}),
      ...(result.error ? { error: result.error } : {}),
    })
  }

  /**
   * Applies fx settings in safety & dependency order:
   * 1. `mode` first (`ask` in build mode, or `plan` if advertised in plan mode; always explicitly written once per
   *    session so a rejected provider/model/effort write can never leave `fx` in `auto` mode)
   * 2. `provider` -> `model` (switching backend refreshes the `model` and `effort` catalogs; restores on model failure)
   * 3. `effort`
   * 4. Re-check `mode` after a provider switch in case switching providers reset it
   */
  protected override async applySettings() {
    const agent = this.link!.connection.agent
    const sessionId = this.nativeId!

    await this.applyMode(agent, sessionId)

    const switchedProvider = await this.applyProviderAndModel(agent, sessionId)

    const effortOpt = this.config.find(isEffortOption)
    if (effortOpt?.type === "select" && this.variant && effortOpt.currentValue !== this.variant && flatOptions(effortOpt.options).some((option) => option.value === this.variant)) {
      const response = await agent.request("session/set_config_option", { sessionId, configId: effortOpt.id, value: this.variant })
      this.config = response.configOptions
    }

    if (switchedProvider) await this.applyMode(agent, sessionId)
  }

  private async applyProviderAndModel(agent: NonNullable<FxSession["link"]>["connection"]["agent"], sessionId: string): Promise<boolean> {
    const requested = this.model.trim()
    if (!requested || requested === "default") return false

    const providerOpt = selectConfigOption(this.config, "provider")
    const backends = providerOpt ? flatOptions(providerOpt.options).map((option) => option.value) : []
    let target = parseFxModelId(requested, backends)
    if (!providerOpt && !target.backend) {
      const sep = requested.indexOf(":")
      const prefix = sep > 0 ? requested.slice(0, sep) : undefined
      const rest = sep > 0 ? requested.slice(sep + 1) : ""
      const initialModelOpt = selectConfigOption(this.config, "model")
      const listed = initialModelOpt ? flatOptions(initialModelOpt.options).map((option) => option.value) : []
      if (prefix && BUILT_IN_BACKENDS.some((backend) => backend.id === prefix) && rest && !listed.includes(requested) && listed.includes(rest)) {
        target = { model: rest }
      }
    }

    const originalBackend = providerOpt?.currentValue
    const originalModel = selectConfigOption(this.config, "model")?.currentValue
    const changingBackend = Boolean(
      target.backend &&
        providerOpt &&
        target.backend !== providerOpt.currentValue &&
        backends.includes(target.backend),
    )

    if (changingBackend && providerOpt && target.backend) {
      const response = await agent.request("session/set_config_option", { sessionId, configId: providerOpt.id, value: target.backend })
      this.config = response.configOptions
    }

    try {
      const modelOpt = this.config.find((option) => option.id === "model" || option.category === "model")
      if (modelOpt?.type === "select") {
        if (target.model && modelOpt.currentValue !== target.model) {
          const response = await agent.request("session/set_config_option", { sessionId, configId: modelOpt.id, value: target.model })
          this.config = response.configOptions
        }
      } else if (
        this.modelState &&
        target.model &&
        this.modelState.currentModelId !== target.model &&
        this.modelState.availableModels.some((item) => item.modelId === target.model)
      ) {
        await (agent.request as (method: string, params: unknown) => Promise<unknown>)("session/set_model", { sessionId, modelId: target.model })
        this.modelState = { ...this.modelState, currentModelId: target.model }
      }
      return changingBackend
    } catch (error) {
      // Restore the prior backend/model so a rejected model doesn't leave the session pointed at another backend.
      if (changingBackend && providerOpt && originalBackend) {
        try {
          const restored = await agent.request("session/set_config_option", { sessionId, configId: providerOpt.id, value: originalBackend })
          this.config = restored.configOptions
          const restoredModel = selectConfigOption(this.config, "model")
          if (originalModel && restoredModel && restoredModel.currentValue !== originalModel) {
            const response = await agent.request("session/set_config_option", { sessionId, configId: restoredModel.id, value: originalModel })
            this.config = response.configOptions
          }
          await this.applyMode(agent, sessionId)
        } catch {}
      }
      throw error
    }
  }

  private async applyMode(agent: NonNullable<FxSession["link"]>["connection"]["agent"], sessionId: string) {
    const modeOpt = this.config.find((option) => option.id === "mode" || option.category === "mode")
    if (modeOpt?.type === "select") {
      const advertised = flatOptions(modeOpt.options).map((option) => option.value)
      const wanted = this.agent === "plan" && advertised.includes("plan") ? "plan" : "ask"
      if (advertised.includes(wanted) && (!this.modeWritten || modeOpt.currentValue !== wanted)) {
        const response = await agent.request("session/set_config_option", { sessionId, configId: modeOpt.id, value: wanted })
        this.config = response.configOptions
        if (this.modes) this.modes = { ...this.modes, currentModeId: wanted }
        this.modeWritten = true
      }
      return
    }
    if (this.modes) {
      const advertised = this.modes.availableModes.map((item) => item.id)
      const wanted = this.agent === "plan" && advertised.includes("plan") ? "plan" : "ask"
      if (advertised.includes(wanted) && (!this.modeWritten || this.modes.currentModeId !== wanted)) {
        await agent.request("session/set_mode", { sessionId, modeId: wanted })
        this.modes = { ...this.modes, currentModeId: wanted }
        this.modeWritten = true
      }
    }
  }
}

// ── Parsers & Helpers ────────────────────────────────────────────────────────────────────────

function selectConfigOption(config: ReadonlyArray<SessionConfigOption>, id: string) {
  const option = config.find((entry) => entry.id === id)
  return option?.type === "select" ? option : undefined
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function authState(auth: string | undefined): { status: "authenticated"; label: string } | { status: "unauthenticated" | "unknown" } {
  const method = nonEmpty(auth)
  if (!method) return { status: "unknown" }
  return method === "missing" ? { status: "unauthenticated" } : { status: "authenticated", label: method }
}

function isUnknownBackend(output: CommandOutput) {
  return output.code !== 0 && /unknown (?:configured )?provider/i.test(`${output.stdout}\n${output.stderr}`)
}

function statusBackendId(modelSource: string | undefined): string {
  const source = nonEmpty(modelSource)
  if (!source) return "gateway"
  return BUILT_IN_BACKENDS.find((backend) => backend.name === source || backend.id === source)?.id ?? source
}

export function parseFxVersion(stdout: string): string | undefined {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  const match = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(trimmed)
  return match?.[1] ?? trimmed.split(/\r?\n/, 1)[0]?.trim()
}

function statusFromRecord(fields: Record<string, unknown>, commands?: ReadonlyArray<CommandInfo>): FxStatusInfo {
  const auth = nonEmpty(fields.auth)
  const authHelp = nonEmpty(fields.auth_help)
  const model = nonEmpty(fields.model)
  const modelSource = nonEmpty(fields.model_source)
  const effort = nonEmpty(fields.effort)
  const buildRevision = nonEmpty(fields.build_revision)
  return {
    ...(auth ? { auth } : {}),
    ...(authHelp ? { authHelp } : {}),
    ...(model ? { model } : {}),
    ...(modelSource ? { modelSource } : {}),
    ...(effort ? { effort } : {}),
    ...(buildRevision ? { buildRevision } : {}),
    ...(commands?.length ? { commands } : {}),
  }
}

/** Parses `fx status --json` or plain `[status] key=value` text lines. */
export function parseFxStatus(stdout: string): FxStatusInfo {
  const trimmed = stdout.trim()
  if (!trimmed) return {}
  if (trimmed.startsWith("{")) {
    try {
      const parsed = record(JSON.parse(trimmed))
      const commands = Array.isArray(parsed.commands)
        ? parsed.commands.flatMap((entry) => {
            const item = record(entry)
            const name = nonEmpty(item.name)
            const description = nonEmpty(item.description)
            return name ? [{ name, ...(description ? { description } : {}) }] : []
          })
        : undefined
      return statusFromRecord(parsed, commands)
    } catch {
      return {}
    }
  }

  const values: Record<string, string> = {}
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.replace(/^\[status\]\s*/i, "").trim()
    const sep = line.indexOf("=")
    if (sep <= 0) continue
    const key = line.slice(0, sep).trim()
    const value = line.slice(sep + 1).trim()
    if (key && value) values[key] = value
  }
  return statusFromRecord(values)
}

/** Parses `fx models --json` into Mi `ModelInfo` entries, prefixing IDs with `<backend>:` when a backend is given. */
export function parseFxModels(stdout: string, backend?: string): ModelInfo[] {
  let parsed: Record<string, unknown>
  try {
    parsed = record(JSON.parse(stdout))
  } catch {
    return []
  }

  const metadataById = new Map<string, { name?: string; efforts?: ReadonlyArray<string> | null }>()
  if (Array.isArray(parsed.models)) {
    for (const entry of parsed.models) {
      const item = record(entry)
      const id = nonEmpty(item.id)
      if (!id) continue
      const efforts = Array.isArray(item.efforts)
        ? item.efforts.filter((value): value is string => typeof value === "string")
        : item.efforts === null
          ? null
          : undefined
      metadataById.set(id, { name: nonEmpty(item.name), efforts })
    }
  }

  const rawIds = Array.isArray(parsed.ids)
    ? parsed.ids.filter((value): value is string => typeof value === "string").map((id) => id.trim()).filter(Boolean)
    : [...metadataById.keys()]

  const seen = new Set<string>()
  const out: ModelInfo[] = []
  for (const modelId of rawIds) {
    if (seen.has(modelId)) continue
    seen.add(modelId)
    const meta = metadataById.get(modelId)
    const efforts = meta?.efforts === undefined || meta.efforts === null ? DEFAULT_EFFORT_LEVELS : meta.efforts
    const levels = efforts.map((level) => level.trim()).filter((level) => level.length > 0 && level !== "auto")
    const variants = levels.length > 0 ? ["auto", ...levels] : undefined
    const defaultVariant = variants ? (levels.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : "auto") : undefined
    out.push({
      id: backend ? `${backend}:${modelId}` : modelId,
      name: meta?.name ?? modelId,
      ...(variants ? { variants, defaultVariant } : {}),
    })
  }
  return out
}

/** Parses custom provider IDs from `$FX_HOME/settings.json`. */
export function parseFxConfiguredBackends(settingsJson: string): string[] {
  try {
    const providers = record(record(JSON.parse(settingsJson)).providers)
    return Object.keys(providers).filter(
      (id) => /^[A-Za-z][\w-]*$/.test(id) && !BUILT_IN_BACKENDS.some((backend) => backend.id === id.toLowerCase()),
    )
  } catch {
    return []
  }
}

/** Splits `<backend>:<model>` when the prefix matches a known backend; fx backend IDs never contain `:`. */
export function parseFxModelId(slug: string, backends: ReadonlyArray<string>): { readonly backend?: string; readonly model: string } {
  const sep = slug.indexOf(":")
  if (sep <= 0) return { model: slug }
  const backend = slug.slice(0, sep)
  return backends.includes(backend) ? { backend, model: slug.slice(sep + 1) } : { model: slug }
}

// ── Tool Mapping & Subagent Results ──────────────────────────────────────────────────────────

interface FxSubagentRequest {
  readonly action: "run" | "message"
  readonly task?: string
  readonly agent?: string
  readonly message?: string
  readonly model?: string
}

function parseFxSubagentRequest(rawInput: unknown): FxSubagentRequest | undefined {
  const outer = record(rawInput)
  const req = outer.request && typeof outer.request === "object" ? record(outer.request) : outer
  if (req.action === "run" && typeof req.task === "string") {
    return { action: "run", task: req.task, model: nonEmpty(req.model) }
  }
  if (req.action === "message" && typeof req.agent === "string" && typeof req.message === "string") {
    return { action: "message", agent: req.agent, message: req.message, model: nonEmpty(req.model) }
  }
  return undefined
}

/** Maps fx's ACP tool calls into Mi's OpenCode tool vocabulary. */
export function fxTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
  const fields = record(state.rawInput)
  const title = state.title?.trim() ?? ""
  const lowerTitle = title.toLowerCase()

  const subagent = parseFxSubagentRequest(state.rawInput)
  if (lowerTitle === "subagent" || subagent) {
    const prompt = subagent?.action === "run" ? subagent.task : subagent?.message
    const description = subagent?.action === "message" ? subagent.agent : prompt ? undefined : title || "Subagent"
    return taskTool(state.toolCallId, {
      description,
      subagent_type: subagent?.action === "message" ? subagent.agent : "fx",
      prompt,
      model: subagent?.model,
    })
  }

  if (SEARCH_GLOB_TOOLS.has(lowerTitle)) {
    return toolCall(state.toolCallId, "glob", {
      pattern: pick(fields, ["pattern", "Pattern", "query", "Query"]) ?? "",
      path: state.locations?.[0]?.path ?? pick(fields, ["path", "Path", "directory", "DirectoryPath"]),
    })
  }

  return kindTool(state) ?? namedTool(state, title || "tool", mcpServers)
}

/**
 * Parses fx's subagent tool result JSON (`{"ok":…,"result":"…"}`), including results clipped at 199 bytes by fx.
 */
export function parseFxSubagentOutcome(text: string): { readonly ok: boolean; readonly result: string | null } | undefined {
  try {
    const parsed = record(JSON.parse(text))
    if (typeof parsed.ok === "boolean" && (parsed.result === null || typeof parsed.result === "string")) {
      return { ok: parsed.ok, result: parsed.result }
    }
  } catch {}
  const clipped = /^\{"ok":(true|false),"result":"((?:[^"\\]|\\.)*)/.exec(text)
  if (!clipped) return undefined
  const fragment = clipped[2] ?? ""
  let decoded: string | undefined
  for (const candidate of [fragment, fragment.replace(/\\u[0-9a-fA-F]{0,3}$/, "")]) {
    try {
      const value = JSON.parse(`"${candidate}"`)
      if (typeof value === "string") {
        decoded = value
        break
      }
    } catch {}
  }
  const cut = text[clipped[0].length] !== '"'
  return {
    ok: clipped[1] === "true",
    result: decoded !== undefined ? `${decoded}${cut ? "…" : ""}` : null,
  }
}

function parseFxErrorEnvelope(text: string): { readonly message?: string; readonly cancelled: boolean } | undefined {
  try {
    const err = record(record(JSON.parse(text)).error)
    if (!Object.keys(err).length) return undefined
    const details = record(err.details)
    const detailError = nonEmpty(details.error)
    const msg = nonEmpty(err.message)
    const code = nonEmpty(err.code)
    const cancelled = code === "Cancelled" || detailError === "Cancelled"
    return { message: detailError ?? msg ?? code, cancelled }
  } catch {
    return undefined
  }
}

/** Normalizes fx tool outcomes: extracts clipped subagent JSON and structured cancellation/error envelopes. */
export function fxToolResult(state: AcpToolState): AcpToolResult {
  const base = acpToolResult(state)
  const trimmed = base.output.trim()

  if (state.title?.trim().toLowerCase() === "subagent" || parseFxSubagentRequest(state.rawInput)) {
    const outcome = parseFxSubagentOutcome(trimmed)
    if (outcome) {
      if (outcome.ok && state.status !== "failed") {
        return { output: outcome.result ?? "", ...(base.metadata ? { metadata: base.metadata } : {}) }
      }
      return {
        output: outcome.result ?? "",
        error: outcome.result || base.error || "Subagent failed",
        ...(base.metadata ? { metadata: base.metadata } : {}),
      }
    }
  }

  if (/^Cancelled\.?$/.test(trimmed)) {
    return { output: base.output, error: "Cancelled", ...(base.metadata ? { metadata: base.metadata } : {}) }
  }

  const envelope = parseFxErrorEnvelope(trimmed)
  if (envelope) {
    return {
      output: base.output,
      error: envelope.cancelled ? "Cancelled" : (envelope.message ?? base.error ?? "The tool failed"),
      ...(base.metadata ? { metadata: base.metadata } : {}),
    }
  }

  return base
}
