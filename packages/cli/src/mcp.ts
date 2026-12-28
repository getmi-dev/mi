// `mi mcp [list|describe|call|skill]`: CLI bridge for Mi's built-in session server (`MI_MCP_URL`)
// and every local/remote MCP server in `~/.config/mi/config.json`.
import os from "node:os"
import { parseArgs } from "node:util"
import {
  MI_SERVER,
  callMcpTool,
  formatMcpToolResult,
  installMcpFallbackSkill,
  listMcpTools,
  miDirs,
  renderMcpFallbackSkill,
  resolveConfigFile,
  resolveMcpServers,
  shortenHome,
  type McpServer,
  type McpToolInfo,
} from "@mi-code/core"

export const MCP_HELP = `mi mcp [command] [options]

Discover and invoke Mi's session MCP server and MCP servers configured in ~/.config/mi/config.json over the CLI.

Commands:
  list [server]                List available MCP servers, or list tools on <server> (default)
  describe <server> <tool>     Show a tool's description and input parameters
  call <server> <tool> [json]  Invoke a tool with a JSON object (positional or --stdin)
  skill [print|install]        Print or install the \`mi-mcp\` CLI fallback skill into shared skills

Options:
      --stdin                  Read JSON arguments from stdin (for \`call\`)
      --timeout <ms>           Request timeout in milliseconds
      --no-sync                Write skill without running \`mi skills sync\` (for \`skill install\`)
      --json                   Output machine-readable JSON
  -h, --help                   Show this help`

export interface RunMcpOptions {
  readonly configDir?: string
  readonly dataDir?: string
  readonly configFile?: string
  readonly home?: string
  readonly env?: NodeJS.ProcessEnv
  readonly stdinText?: () => Promise<string>
  readonly which?: (binary: string) => string | null | undefined
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
}

export async function runMcp(argv: ReadonlyArray<string>, overrides: RunMcpOptions = {}): Promise<number> {
  const out = overrides.stdout ?? ((text: string) => console.log(text))
  const err = overrides.stderr ?? ((text: string) => console.error(text))

  if (argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    out(MCP_HELP)
    return 0
  }

  let command = "list"
  let rest = [...argv]
  if (rest[0] && !rest[0].startsWith("-")) {
    command = rest[0]
    rest = rest.slice(1)
  }
  if (!["list", "describe", "call", "skill"].includes(command)) {
    err(`mi mcp: unknown command "${command}" (use list, describe, call, or skill)`)
    return 2
  }

  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        stdin: { type: "boolean", default: false },
        timeout: { type: "string" },
        "no-sync": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
  } catch (error) {
    err(`mi mcp: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  if (parsed.values.help) {
    out(MCP_HELP)
    return 0
  }

  const env = overrides.env ?? process.env
  const home = overrides.home ?? os.homedir()
  const dirs = miDirs(env, home)
  const configDir = overrides.configDir ?? dirs.config
  const dataDir = overrides.dataDir ?? dirs.data
  const configFile = overrides.configFile ?? resolveConfigFile(configDir)
  const asJson = parsed.values.json === true

  let timeoutMs: number | undefined
  if (typeof parsed.values.timeout === "string") {
    const num = Number(parsed.values.timeout)
    if (!Number.isFinite(num) || num <= 0) {
      err("mi mcp: --timeout must be a positive number of milliseconds")
      return 2
    }
    timeoutMs = Math.floor(num)
  }

  const resolved = resolveMcpServers({ configFile, env, home })
  const findServer = (name: string) => resolved.servers.find((server) => server.name === name)

  try {
    if (command === "skill") {
      const action = parsed.positionals[0] ?? "print"
      if (parsed.positionals.length > 1 || (action !== "print" && action !== "install")) {
        err('mi mcp skill: expected "print" or "install"')
        return 2
      }
      if (action === "print") {
        const content = renderMcpFallbackSkill({ servers: resolved.servers })
        out(asJson ? JSON.stringify({ name: "mi-mcp", content }, null, 2) : content.trimEnd())
        return 0
      }
      const result = installMcpFallbackSkill({
        configDir,
        dataDir,
        configFile,
        home,
        env,
        sync: parsed.values["no-sync"] !== true,
        ...(overrides.which ? { which: overrides.which } : {}),
      })
      if (asJson) {
        out(JSON.stringify(result, null, 2))
      } else {
        out(`Installed skill ${result.name} at ${shortenHome(result.path, home)}.`)
        if (result.syncedHarnesses.length > 0) out(`Available to harnesses: ${result.syncedHarnesses.join(", ")}.`)
      }
      return 0
    }

    if (command === "list" && parsed.positionals.length === 0) {
      if (asJson) {
        out(
          JSON.stringify(
            resolved.servers.map((server) => ({
              name: server.name,
              type: server.type,
              ...(server.type === "local"
                ? { command: [server.command, ...server.args] }
                : { url: server.builtInMi ? "session (MI_MCP_URL)" : server.url }),
            })),
            null,
            2,
          ),
        )
        return 0
      }
      if (resolved.servers.length === 0) {
        out('No MCP servers configured. Add servers under "mcp" in ~/.config/mi/config.json, or run inside a Mi session for `mi`.')
        return 0
      }
      const width = Math.max(6, ...resolved.servers.map((server) => server.name.length))
      for (const server of resolved.servers) {
        const target =
          server.type === "local"
            ? [server.command, ...server.args].join(" ")
            : server.builtInMi
              ? "session (MI_MCP_URL)"
              : server.url
        out(`  ${server.name.padEnd(width)}  ${server.type.padEnd(6)}  ${target}`)
      }
      return 0
    }

    if (command === "list") {
      if (parsed.positionals.length !== 1) {
        err("mi mcp list: usage `mi mcp list [server]`")
        return 2
      }
      const server = findServer(parsed.positionals[0]!)
      if (!server) {
        err(unknownServerMessage(parsed.positionals[0]!, resolved.servers, resolved.hasSessionMi))
        return 1
      }
      const tools = await listMcpTools(server, timeoutMs)
      if (asJson) {
        out(JSON.stringify(tools, null, 2))
        return 0
      }
      if (tools.length === 0) {
        out(`No tools exposed by "${server.name}".`)
        return 0
      }
      const width = Math.max(8, ...tools.map((tool) => tool.name.length))
      for (const tool of tools) {
        const summary = firstLine(tool.description ?? tool.title ?? "")
        out(summary ? `  ${tool.name.padEnd(width)}  ${summary}` : `  ${tool.name}`)
      }
      return 0
    }

    if (command === "describe") {
      if (parsed.positionals.length !== 2) {
        err("mi mcp describe: usage `mi mcp describe <server> <tool>`")
        return 2
      }
      const [serverName, toolName] = parsed.positionals as [string, string]
      const server = findServer(serverName)
      if (!server) {
        err(unknownServerMessage(serverName, resolved.servers, resolved.hasSessionMi))
        return 1
      }
      const tool = (await listMcpTools(server, timeoutMs)).find((item) => item.name === toolName)
      if (!tool) {
        err(`mi mcp describe: tool "${toolName}" not found on server "${server.name}"`)
        return 1
      }
      out(asJson ? JSON.stringify(tool, null, 2) : formatToolDescription(server.name, tool))
      return 0
    }

    // call
    if (parsed.positionals.length < 2 || parsed.positionals.length > 3) {
      err("mi mcp call: usage `mi mcp call <server> <tool> [json]`")
      return 2
    }
    const [serverName, toolName, positionalJson] = parsed.positionals as [string, string, string | undefined]
    const server = findServer(serverName)
    if (!server) {
      err(unknownServerMessage(serverName, resolved.servers, resolved.hasSessionMi))
      return 1
    }
    if (positionalJson !== undefined && parsed.values.stdin) {
      err("mi mcp call: pass arguments via either positional JSON or --stdin, not both")
      return 2
    }

    const rawJson = parsed.values.stdin
      ? await (overrides.stdinText ? overrides.stdinText() : new Response(Bun.stdin.stream()).text())
      : positionalJson
    let args: Record<string, unknown> = {}
    if (rawJson?.trim()) {
      let parsedInput: unknown
      try {
        parsedInput = JSON.parse(rawJson)
      } catch (error) {
        err(`mi mcp call: invalid JSON arguments: ${error instanceof Error ? error.message : String(error)}`)
        return 2
      }
      if (typeof parsedInput !== "object" || parsedInput === null || Array.isArray(parsedInput)) {
        err("mi mcp call: tool arguments must be a JSON object")
        return 2
      }
      args = parsedInput as Record<string, unknown>
    }

    const result = await callMcpTool(server, toolName, args, timeoutMs)
    if (asJson) {
      out(JSON.stringify(result, null, 2))
      return result.isError ? 1 : 0
    }
    const rendered = formatMcpToolResult(result)
    if (result.isError) {
      err(rendered || `MCP tool "${toolName}" returned an error`)
      return 1
    }
    if (rendered) out(rendered)
    return 0
  } catch (error) {
    err(`mi mcp: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

function unknownServerMessage(name: string, servers: ReadonlyArray<McpServer>, hasSessionMi: boolean): string {
  if (name === MI_SERVER && !hasSessionMi) {
    return 'mi mcp: server "mi" is only available inside an active Mi session (MI_MCP_URL is not set)'
  }
  const available = servers.map((server) => server.name).join(", ")
  return `mi mcp: unknown server "${name}"${available ? ` (available: ${available})` : " (no servers configured)"}`
}

function formatToolDescription(serverName: string, tool: McpToolInfo): string {
  const lines = [`${serverName} / ${tool.name}`]
  if (tool.title && tool.title !== tool.name) lines.push(`Title: ${tool.title}`)
  if (tool.description) lines.push("", tool.description)

  const props =
    tool.inputSchema && typeof tool.inputSchema.properties === "object" && tool.inputSchema.properties !== null && !Array.isArray(tool.inputSchema.properties)
      ? (tool.inputSchema.properties as Record<string, unknown>)
      : undefined
  const required = new Set(
    Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required.filter((item): item is string => typeof item === "string") : [],
  )

  if (props && Object.keys(props).length > 0) {
    lines.push("", "Parameters:")
    for (const [key, raw] of Object.entries(props)) {
      const def = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
      const type = Array.isArray(def.enum)
        ? `enum(${def.enum.map((v) => JSON.stringify(v)).join("|")})`
        : typeof def.type === "string"
          ? def.type
          : "any"
      const desc = typeof def.description === "string" ? ` — ${def.description}` : ""
      lines.push(`  ${key} (${type}, ${required.has(key) ? "required" : "optional"})${desc}`)
    }
  } else {
    lines.push("", "Parameters: none")
  }
  return lines.join("\n")
}

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? ""
  return line.length > 100 ? `${line.slice(0, 97)}...` : line
}
