// User-defined Agent Client Protocol harnesses from `~/.config/mi/config.json` (`harnesses`). Each entry runs an
// unmodified ACP CLI over stdio with the shared AcpDriver/AcpSession contract: single-use permissions, optional
// authentication, configurable mode/reopen/steering/model quirks, and optional HTTP-only MCP filtering.
import { accessSync, constants, statSync } from "node:fs"
import type { DriverHost, DriverSession, StartInput, ToolCall } from "../driver"
import { AcpDriver, AcpSession, type AcpRuntime, type AgentConnection } from "./acp"
import { kindTool, namedTool, type AcpToolState } from "./acp-tools"
import { isRecord } from "./driver-base"

export interface CustomAcpConfig {
  readonly id: string
  readonly name: string
  readonly binary: string
  readonly args: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string>>
  readonly signIn: string
  readonly buildMode: string
  readonly reopen: "load" | "resume"
  readonly steers: boolean
  readonly alwaysSetModel: boolean
  readonly httpMcpOnly: boolean
  readonly authMethodId?: string
}

const BUILTIN_HARNESS_OVERRIDE_KEYS = new Set(["mcp"])

/**
 * Parses `harnesses` from `~/.config/mi/config.json`. Entries with `enabled: false` and valid settings-only overrides
 * for built-in harnesses (e.g. `{ mcp: "cli" }`) are skipped without counting as invalid; entries with invalid IDs,
 * built-in IDs with custom-harness fields, or invalid field shapes are skipped and counted in `invalid`.
 */
export function parseCustomHarnesses(
  value: unknown,
  reservedIds?: ReadonlySet<string>,
): { harnesses: CustomAcpConfig[]; invalid: number } {
  if (value === undefined || value === null) return { harnesses: [], invalid: 0 }
  if (!isRecord(value)) return { harnesses: [], invalid: 1 }
  const harnesses: CustomAcpConfig[] = []
  let invalid = 0
  for (const [id, entry] of Object.entries(value)) {
    if (!isRecord(entry) || !/^[\w-]+$/.test(id)) {
      invalid++
      continue
    }
    if (reservedIds?.has(id)) {
      if (!isBuiltInOverride(entry)) invalid++
      continue
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
      invalid++
      continue
    }
    if (entry.enabled === false) continue
    const parsed = parseEntry(id, entry)
    if (parsed) harnesses.push(parsed)
    else invalid++
  }
  return { harnesses, invalid }
}

function isBuiltInOverride(entry: Record<string, unknown>): boolean {
  for (const key of Object.keys(entry)) {
    if (!BUILTIN_HARNESS_OVERRIDE_KEYS.has(key)) return false
  }
  return entry.mcp === undefined || entry.mcp === "native" || entry.mcp === "cli"
}

function parseEntry(id: string, entry: Record<string, unknown>): CustomAcpConfig | undefined {
  if (!isStrings(entry.command) || entry.command.length === 0 || entry.command[0]!.trim().length === 0) return undefined
  if (entry.env !== undefined && !isStringRecord(entry.env)) return undefined
  const name = optionalString(entry.name)
  if (name === null) return undefined
  const signIn = optionalString(entry.signIn)
  if (signIn === null) return undefined
  const buildMode = optionalString(entry.buildMode)
  if (buildMode === null) return undefined
  const authMethodId = optionalString(entry.authMethodId)
  if (authMethodId === null) return undefined
  if (entry.reopen !== undefined && entry.reopen !== "load" && entry.reopen !== "resume") return undefined
  if (entry.steers !== undefined && typeof entry.steers !== "boolean") return undefined
  if (entry.alwaysSetModel !== undefined && typeof entry.alwaysSetModel !== "boolean") return undefined
  if (entry.httpMcpOnly !== undefined && typeof entry.httpMcpOnly !== "boolean") return undefined
  if (entry.mcp !== undefined && entry.mcp !== "native" && entry.mcp !== "cli") return undefined

  const [binary, ...args] = entry.command
  const displayName = name ?? id
  const env: Record<string, string> = {
    ...(entry.env as Record<string, string> | undefined),
  }
  return {
    id,
    name: displayName,
    binary: binary!,
    args,
    env,
    signIn: signIn ?? `${displayName} is not signed in. Sign in with \`${binary!}\`, then try again.`,
    buildMode: buildMode ?? "default",
    reopen: entry.reopen ?? "load",
    steers: entry.steers ?? false,
    alwaysSetModel: entry.alwaysSetModel ?? false,
    httpMcpOnly: entry.httpMcpOnly ?? false,
    ...(authMethodId ? { authMethodId } : {}),
  }
}

export class CustomAcpDriver extends AcpDriver {
  readonly id: string
  readonly name: string
  readonly binary: string
  readonly signIn: string

  constructor(
    readonly config: CustomAcpConfig,
    runtime: AcpRuntime = { executable: () => resolveExecutable(config.binary) },
  ) {
    super(runtime)
    this.id = config.id
    this.name = config.name
    this.binary = config.binary
    this.signIn = config.signIn
  }

  args(): string[] {
    return [...this.config.args]
  }

  override env(): Record<string, string> {
    return { ...this.config.env }
  }

  mapTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
    return kindTool(state) ?? namedTool(state, state.title || "tool", mcpServers)
  }

  override async authenticate(agent: AgentConnection) {
    if (this.config.authMethodId) await agent.request("authenticate", { methodId: this.config.authMethodId })
  }

  async fork(input: { directory: string; id: string }) {
    if (!this.supportsFork) throw new Error(`${this.name} does not advertise ACP session/fork`)
    return this.forkSession(input)
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new CustomAcpSession(input, host, this)
  }
}

class CustomAcpSession extends AcpSession<CustomAcpDriver> {
  protected override readonly reopen: "load" | "resume"
  protected override readonly steers: boolean
  protected override readonly buildMode: string
  protected override readonly alwaysSetModel: boolean
  protected override readonly httpMcpOnly: boolean

  constructor(input: StartInput, host: DriverHost, driver: CustomAcpDriver) {
    super(input, host, driver)
    this.reopen = driver.config.reopen
    this.steers = driver.config.steers
    this.buildMode = driver.config.buildMode
    this.alwaysSetModel = driver.config.alwaysSetModel
    this.httpMcpOnly = driver.config.httpMcpOnly
  }
}

/** Resolves a bare command via PATH, or verifies an explicit path points to an executable file. */
function resolveExecutable(binary: string): string | undefined {
  if (!binary.includes("/") && !binary.includes("\\")) return Bun.which(binary) ?? undefined
  try {
    if (!statSync(binary).isFile()) return undefined
    accessSync(binary, constants.X_OK)
    return binary
  } catch {
    return undefined
  }
}

/** Returns trimmed string, `undefined` when omitted, or `null` when present with an invalid value. */
function optionalString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.trim().length === 0) return null
  return value.trim()
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string")
const isStringRecord = (value: unknown): value is Record<string, string> => isRecord(value) && Object.values(value).every((item) => typeof item === "string")
