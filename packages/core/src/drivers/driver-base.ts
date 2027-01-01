// Shared lightweight helpers for all harness drivers: status probe caching, timeouts, structured tool/patch builders,
// and short-lived CLI probing. Kept intentionally minimal so harness-specific logic stays in each driver.
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from "diff"
import type { Driver, DriverHost, DriverSession, HarnessStatus, ModelInfo, StartInput, ToolCall } from "../driver"
import { MI_MCP_PROXY_URL_ENV, MI_MCP_URL_ENV } from "../mcp"

export const DEFAULT_PROBE_TIMEOUT_MS = 20_000

/** Internal Mi daemon/session variables and stale shell state that must not leak into child processes. */
const STRIPPED_PROCESS_ENV = [MI_MCP_URL_ENV, MI_MCP_PROXY_URL_ENV, "MI_RELOAD_FILE", "MI_BUILD", "OLDPWD"] as const

/**
 * Builds the base environment for a child process running in `directory`.
 * Uses the caller-provided window `baseEnv` when present (avoiding leaked env from whichever window
 * originally started the shared host), strips Mi-internal vars and stale `OLDPWD`, and aligns `PWD`
 * with `directory` so tools/harnesses inspecting `$PWD` match `process.cwd()`.
 */
export function buildProcessEnv(
  directory: string,
  baseEnv?: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const source = baseEnv ?? process.env
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") out[key] = value
  }
  for (const key of STRIPPED_PROCESS_ENV) delete out[key]
  out.PWD = directory
  return out
}

export interface ExecutableRuntime {
  readonly executable: () => string | undefined
}

/** Shared status-caching & inflight-dedup base for harness drivers. */
export abstract class BaseDriver<R extends ExecutableRuntime = ExecutableRuntime> implements Driver {
  abstract readonly id: string
  abstract readonly name: string
  abstract readonly binary: string
  readonly capabilities?: { readonly rewind?: boolean; readonly forkAt?: boolean }

  private cached: HarnessStatus | undefined
  private inflight: Promise<HarnessStatus> | undefined

  constructor(readonly runtime: R) {}

  /** Bundled fallback models shown before a probe completes (or when none are reported). */
  protected fallbackModels(): ReadonlyArray<ModelInfo> {
    return []
  }

  /** Default model shown before a probe completes. */
  protected fallbackDefaultModel(): string | undefined {
    return undefined
  }

  known(): HarnessStatus {
    const installed = this.runtime.executable() !== undefined
    const defaultModel = this.fallbackDefaultModel()
    return {
      installed,
      models: this.fallbackModels(),
      ...(defaultModel ? { defaultModel } : {}),
      checkedAt: 0,
      ...(installed ? {} : { problem: `${this.binary} is not installed` }),
    }
  }

  async status(options: { refresh?: boolean } = {}): Promise<HarnessStatus> {
    if (this.cached && !options.refresh) return this.cached
    const executable = this.runtime.executable()
    if (!executable) return { ...this.known(), checkedAt: options.refresh ? Date.now() : 0 }
    if (this.inflight) return this.inflight
    const run = this.runProbe(executable).finally(() => {
      if (this.inflight === run) this.inflight = undefined
    })
    this.inflight = run
    return run
  }

  private async runProbe(executable: string): Promise<HarnessStatus> {
    try {
      const result = await this.probe(executable)
      this.cached = result.problem ? undefined : result
      return result
    } catch (error) {
      this.cached = undefined
      return {
        installed: true,
        models: this.fallbackModels(),
        problem: this.problemOf(error),
        checkedAt: Date.now(),
      }
    }
  }

  protected clearStatusCache() {
    this.cached = undefined
  }

  protected problemOf(error: unknown): string {
    return errorMessage(error)
  }

  protected abstract probe(executable: string): Promise<HarnessStatus>
  abstract start(input: StartInput, host: DriverHost): DriverSession
}

export function withTimeout<T>(promise: Promise<T>, ms: number, why: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(why)), ms)
    }),
  ])
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String((error as { message?: string })?.message ?? error)

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {})

export const defined = (input: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))

export function pickString(value: unknown, keys: ReadonlyArray<string>): string | undefined {
  const fields = asRecord(value)
  for (const key of keys) {
    const found = fields[key]
    if (typeof found === "string" && found.trim()) return found
  }
  return undefined
}

/** A ToolCall without undefined input fields; `native` defaults to the mapped call. */
export function toolCall(
  id: string,
  name: string,
  mapped: Record<string, unknown>,
  native: { name: string; input: Record<string, unknown> } = { name, input: mapped },
): ToolCall {
  return { id, name, input: defined(mapped), native }
}

export interface FilePatchMeta {
  readonly type: "add" | "update" | "delete"
  readonly file: string
  readonly filePath: string
  readonly patch: string
  readonly additions: number
  readonly deletions: number
}

/** Counts additions/deletions on a unified diff patch and wraps it in OpenCode's `metadata.files` shape. */
export function patchMeta(filePath: string, type: FilePatchMeta["type"], patch: string): FilePatchMeta {
  const lines = patch.split("\n")
  return {
    type,
    file: filePath,
    filePath,
    patch,
    additions: lines.filter((line) => line.startsWith("+") && !line.startsWith("+++")).length,
    deletions: lines.filter((line) => line.startsWith("-") && !line.startsWith("---")).length,
  }
}

/** Builds OpenCode's `metadata.files` patch entry from old and new file contents. */
export function makeFilePatch(input: { readonly filePath: string; readonly oldText: string | null; readonly newText: string }): FilePatchMeta {
  const normalized = input.filePath.replace(/^\/+/, "")
  const patch = createTwoFilesPatch(
    input.oldText === null ? "/dev/null" : `a/${normalized}`,
    `b/${normalized}`,
    input.oldText ?? "",
    input.newText,
    undefined,
    undefined,
    { headerOptions: FILE_HEADERS_ONLY },
  )
  return patchMeta(input.filePath, input.oldText === null ? "add" : "update", patch)
}

/** Appends a streaming chunk to a bounded tail buffer (keeping the newest `max` characters). */
export function appendTail(existing: string, delta: string, max: number): string {
  const combined = existing + delta
  return combined.length > max ? combined.slice(-max) : combined
}

/** Clamps a numeric percentage to [0, 100]. */
export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

/** POSIX single-quote shell escaping for reconstructing a command string from argv. */
export function shellQuote(arg: string): string {
  if (arg === "") return "''"
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, "'\\''")}'`
}

export interface CommandOutput {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Runs a short-lived CLI command (version/status/models probe) with a timeout and bounded output. */
export async function runCommand(
  command: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Record<string, string>; readonly timeoutMs?: number } = {},
): Promise<CommandOutput> {
  const proc = Bun.spawn([...command], {
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  if (options.timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true
      proc.kill()
      setTimeout(() => proc.kill("SIGKILL"), 1_000).unref?.()
    }, options.timeoutMs)
  }
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (timedOut) throw new Error(`Command timed out: ${command[0]}`)
    return { code, stdout, stderr }
  } finally {
    if (timer) clearTimeout(timer)
  }
}
