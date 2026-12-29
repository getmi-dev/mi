// Mi's own MCP servers: `mcp` in ~/.config/mi/config.json, in OpenCode's format. Every harness session gets them on top
// of the harness's own servers; Mi never writes them into a harness's config.

export type HarnessMcpMode = "native" | "cli"

export type McpServer =
  | { readonly type: "local"; readonly name: string; readonly command: string; readonly args: string[]; readonly env: Record<string, string> }
  | {
      readonly type: "remote"
      readonly name: string
      readonly url: string
      readonly headers: Record<string, string>
      /** Seconds a tool call may take, where the harness has a limit (Mi's own server). */
      readonly toolTimeout?: number
      /** Set only on the session-scoped Mi server, never parsed from user config. */
      readonly builtInMi?: true
    }

/**
 * Parses per-harness MCP injection modes from config.json's `harnesses` (`mcp: "native" | "cli"`).
 * Applies to both built-in and custom ACP harnesses; invalid `mcp` values are counted in `invalid`.
 */
export function parseHarnessMcpModes(value: unknown): { modes: Record<string, HarnessMcpMode>; invalid: number } {
  if (!isRecord(value)) return { modes: {}, invalid: 0 }
  const modes: Record<string, HarnessMcpMode> = {}
  let invalid = 0
  for (const [id, entry] of Object.entries(value)) {
    if (!isRecord(entry) || entry.mcp === undefined) continue
    if (entry.mcp === "native" || entry.mcp === "cli") modes[id] = entry.mcp
    else invalid++
  }
  return { modes, invalid }
}

/**
 * The enabled servers in config.json's `mcp`; entries that aren't servers are counted in `invalid`.
 */
export function parseMcp(value: unknown): { servers: McpServer[]; invalid: number } {
  if (value === undefined || value === null) return { servers: [], invalid: 0 }
  if (!isRecord(value)) return { servers: [], invalid: 1 }
  const servers: McpServer[] = []
  let invalid = 0
  for (const [name, entry] of Object.entries(value)) {
    if (!isRecord(entry) || !/^[\w-]+$/.test(name)) {
      invalid++
      continue
    }
    if (entry.enabled === false) continue
    if (entry.type === "local" && isStrings(entry.command) && entry.command.length > 0 && entry.command[0]!.trim().length > 0 && isStringRecord(entry.env ?? {})) {
      const [command, ...args] = entry.command
      servers.push({ type: "local", name, command: command!, args, env: (entry.env ?? {}) as Record<string, string> })
    } else if (entry.type === "remote" && isHttpUrl(entry.url) && isStringRecord(entry.headers ?? {})) {
      servers.push({ type: "remote", name, url: entry.url, headers: (entry.headers ?? {}) as Record<string, string> })
    } else invalid++
  }
  return { servers, invalid }
}

export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false
  try {
    const { protocol } = new URL(value)
    return protocol === "http:" || protocol === "https:"
  } catch {
    return false
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string")
const isStringRecord = (value: unknown) => isRecord(value) && Object.values(value).every((item) => typeof item === "string")
