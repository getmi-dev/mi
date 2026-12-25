// Cursor CLI through `cursor-agent acp` (or `agent acp`), its Agent Client Protocol server: one unmodified Cursor
// process per Mi session, signed in with the user's own `cursor-agent login` or `CURSOR_API_KEY`. Mi never passes
// `--force` or `--yolo`, so every tool call asks permission through Mi's rules, and Mi only ever selects single-use
// permission options (`allow_once` / `reject_once`).
//
// Cursor ACP specifics: modes are `agent` (build default), `plan`, and `ask`; sessions reopen with `session/load`
// (which replays history that Mi skips); `cursor-agent acp` loads stored `cursor-agent login` credentials and
// `CURSOR_API_KEY` automatically on startup and returns `-32000` (`authRequired`) on `session/new`, `session/load`,
// and `session/list` when signed out. Mi intentionally does NOT call ACP `authenticate({ methodId: "cursor_login" })`
// because `cursor_login` triggers an interactive browser OAuth flow when signed out (and ignores `CURSOR_API_KEY`),
// and sets `NO_OPEN_BROWSER=1` as defense-in-depth so Mi never opens a browser window for Cursor.
import type { DriverHost, DriverSession, StartInput, ToolCall } from "../driver"
import { AcpDriver, AcpSession, type AcpRuntime } from "./acp"
import { collectPaths, kindTool, namedTool, pick, record, sessionRefOf, taskTool, toolCall, type AcpToolState } from "./acp-tools"

const SIGN_IN = "Cursor is not signed in. Run `cursor-agent login` (or set CURSOR_API_KEY), then try again."
const SIGN_IN_ERROR_RE =
  /not (?:logged|signed) in|(?:cursor-)?agent login|cursor_login|cursor_api_key|authenticat|unauthoriz|sign.?in|login required|no browser is available|failed to open browser|browser opening disabled|invalid api key/i

const PATH_KEYS = ["path", "file_path", "filePath", "target_file", "TargetFile", "AbsolutePath", "absolute_path", "Path", "SourcePath", "DestinationPath"]
const COMMAND_KEYS = ["command", "CommandLine", "command_line", "commandLine", "cmd"]

/** Finds Cursor CLI on PATH: prefers `cursor-agent`, falling back to `agent` (e.g. `omarchy/cursor-cli`). */
export function resolveCursorExecutable(
  which: (bin: string) => string | null | undefined = (bin) => Bun.which(bin),
): string | undefined {
  return which("cursor-agent") ?? which("agent") ?? undefined
}

const RUNTIME: AcpRuntime = { executable: () => resolveCursorExecutable() }

export class CursorDriver extends AcpDriver {
  readonly id = "cursor"
  readonly name = "Cursor"
  readonly binary = "cursor-agent"
  readonly signIn = SIGN_IN
  protected override readonly projectSkillDirs = [".agents/skills", ".cursor/skills", ".claude/skills"]
  protected override readonly homeSkillDirs = [".cursor/skills", ".claude/skills"]

  constructor(runtime: AcpRuntime = RUNTIME) {
    super(runtime)
  }

  /** Never pass `--force` or `--yolo` so every tool call routes through Mi's permission rules. */
  args(): string[] {
    return ["acp"]
  }

  /** Prevent `cursor-agent` from ever launching a browser window behind Mi. */
  protected override env(): Record<string, string> {
    return { NO_OPEN_BROWSER: "1" }
  }

  mapTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
    return cursorTool(state, mcpServers)
  }

  override isSignInError(error: unknown): boolean {
    const value = error as { code?: number; message?: string; data?: unknown }
    if (value?.code === -32000) return true
    const data = record(value?.data)
    if (data.status === 401) return true
    const details = typeof value?.data === "string" ? value.data : typeof data.details === "string" ? data.details : ""
    return SIGN_IN_ERROR_RE.test(`${value?.message ?? ""} ${details}`)
  }

  start(input: StartInput, host: DriverHost): DriverSession {
    return new CursorSession(input, host, this)
  }
}

class CursorSession extends AcpSession<CursorDriver> {
  protected override readonly reopen = "load"
  protected override readonly buildMode = "agent"
}

/** Extracts a single-token tool name from `_meta` or a plain/`Run <tool>` title. */
function rawToolName(state: AcpToolState): string | undefined {
  const meta = record(state._meta)
  const fromMeta = pick(meta, ["toolName", "tool_name", "name"]) ?? pick(record(meta.cursor), ["toolName", "tool_name", "name"])
  if (fromMeta) return fromMeta
  const title = state.title?.trim()
  if (!title) return undefined
  const run = /^(?:Running|Run)\s+([A-Za-z0-9_.-]+)\??$/.exec(title)
  if (run?.[1]) return run[1]
  return /^[A-Za-z0-9_.-]+$/.test(title) ? title : undefined
}

function normalizeName(name: string): string {
  const compact = name.toLowerCase().replaceAll(/[\s_-]/g, "")
  return compact.length > "toolcall".length && compact.endsWith("toolcall") ? compact.slice(0, -"toolcall".length) : compact
}

function pickRawString(fields: Record<string, unknown>, keys: ReadonlyArray<string>): string | undefined {
  for (const key of keys) {
    const value = fields[key]
    if (typeof value === "string") return value
  }
  return undefined
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function normalizeTodos(items: ReadonlyArray<unknown>): Array<{ content: string; status: string }> {
  return items.flatMap((entry) => {
    const item = record(entry)
    const content = pick(item, ["content", "title", "text"])
    if (!content) return []
    const rawStatus = typeof item.status === "string" ? item.status : "pending"
    const status = rawStatus === "inProgress" || rawStatus === "running" ? "in_progress" : rawStatus === "done" ? "completed" : rawStatus
    return [{ content, status }]
  })
}

function mcpCall(state: AcpToolState, rawName: string | undefined, mcpServers?: ReadonlyArray<string>): ToolCall | undefined {
  const fields = record(state.rawInput)
  const meta = record(state._meta)
  const cursorMeta = record(meta.cursor)
  const metaServer = pick(meta, ["mcpServerName", "mcp_server_name"]) ?? pick(cursorMeta, ["mcpServerName", "server"])
  const metaTool = pick(meta, ["mcpToolName", "mcp_tool_name"]) ?? pick(cursorMeta, ["mcpToolName", "tool"])
  if (metaServer && metaTool) {
    return toolCall(state.toolCallId, `${metaServer}_${metaTool}`, fields, { name: `mcp__${metaServer}__${metaTool}`, input: fields })
  }
  if (rawName?.startsWith("mcp_")) return namedTool(state, rawName, mcpServers)
  const normalized = rawName ? normalizeName(rawName) : ""
  if ((normalized === "mcp" || !rawName) && typeof fields.providerIdentifier === "string" && typeof fields.toolName === "string") {
    const server = fields.providerIdentifier.trim()
    const tool = fields.toolName.trim()
    if (server && tool) {
      const mcpInput = fields.args && typeof fields.args === "object" && !Array.isArray(fields.args) ? record(fields.args) : fields
      return toolCall(state.toolCallId, `${server}_${tool}`, mcpInput, { name: `mcp__${server}__${tool}`, input: mcpInput })
    }
  }
  return undefined
}

/** Cursor's ACP tool calls mapped to OpenCode tool names, falling back to `kindTool` and `namedTool`. */
export function cursorTool(state: AcpToolState, mcpServers?: ReadonlyArray<string>): ToolCall {
  const id = state.toolCallId
  const fields = record(state.rawInput)
  const location = state.locations?.[0]?.path
  const rawName = rawToolName(state)

  const mcp = mcpCall(state, rawName, mcpServers)
  if (mcp) return mcp

  const normalized = rawName ? normalizeName(rawName) : ""
  switch (normalized) {
    case "shell":
    case "bash":
    case "terminal":
    case "runterminalcmd":
    case "runterminalcommand":
    case "execute": {
      const command = pick(fields, COMMAND_KEYS) ?? ""
      const description = pick(fields, ["description", "explanation"])
      return toolCall(id, "bash", { command, description }, { name: "bash", input: { command } })
    }
    case "read":
    case "readfile":
    case "viewfile":
    case "ls":
    case "listdir": {
      const paths = collectPaths(state, [...PATH_KEYS, "target_directory", "directory", "DirectoryPath"])
      const offset = numberOf(fields.offset ?? fields.start_line_one_indexed)
      const limit = numberOf(fields.limit)
      const path = paths[0] ?? ""
      return toolCall(id, "read", { path, offset, limit }, { name: "read", input: { path, ...(paths.length > 1 ? { paths: paths.slice(1) } : {}) } })
    }
    case "write":
    case "writefile":
    case "createfile": {
      const paths = collectPaths(state, PATH_KEYS)
      const path = paths[0] ?? ""
      const content = pickRawString(fields, ["content", "fileText", "file_text", "contents"])
      return toolCall(id, "write", { path, content }, { name: "write", input: { path, ...(paths.length > 1 ? { paths: paths.slice(1) } : {}) } })
    }
    case "edit":
    case "editfile":
    case "strreplace":
    case "searchreplace":
    case "applypatch":
    case "multiedit":
    case "delete":
    case "deletefile": {
      const paths = collectPaths(state, PATH_KEYS)
      const path = paths[0] ?? ""
      return toolCall(id, "edit", { path }, { name: "edit", input: { path, paths: paths.slice(1) } })
    }
    case "glob":
    case "globfilesearch":
    case "filesearch":
    case "findfiles": {
      const pattern = pick(fields, ["globPattern", "glob_pattern", "pattern", "query"]) ?? state.title ?? ""
      const path = location ?? pick(fields, ["path", "target_directory", "directory", "dir", "SearchPath"])
      return toolCall(id, "glob", { pattern, path })
    }
    case "grep":
    case "grepsearch":
    case "ripgrep":
    case "rg":
    case "semsearch":
    case "semanticsearch":
    case "codebasesearch": {
      const pattern = pick(fields, ["pattern", "query", "Query", "Pattern", "SearchPattern"]) ?? state.title ?? ""
      const path = location ?? pick(fields, ["path", "target_directory", "directory", "SearchPath", "glob"])
      return toolCall(id, "grep", { pattern, path })
    }
    case "webfetch":
    case "fetchurl": {
      const url = pick(fields, ["url", "Url", "URL"])
      return toolCall(id, "webfetch", { url: url ?? "" })
    }
    case "websearch":
    case "searchweb": {
      const query = pick(fields, ["query", "search_term", "searchTerm", "Query"]) ?? state.title ?? ""
      return toolCall(id, "websearch", { query })
    }
    case "task":
    case "subagent":
    case "agent": {
      const prompt = pick(fields, ["prompt", "Prompt", "task", "instructions"])
      return taskTool(id, {
        description: pick(fields, ["description", "Description", "title"]) ?? (prompt ? undefined : state.title ?? "Subagent"),
        subagent_type: pick(fields, ["subagent_type", "subagentType", "agent_type", "agentType", "agent"]) ?? "Cursor",
        prompt,
        model: pick(fields, ["model", "Model"]),
      })
    }
    case "todowrite":
    case "updatetodos":
    case "writetodos":
    case "todos": {
      const todos = Array.isArray(fields.todos) ? normalizeTodos(fields.todos) : []
      return toolCall(id, "todowrite", { todos })
    }
  }

  // Shape heuristics for descriptive ACP titles where Cursor omits the raw tool name.
  if (typeof fields.globPattern === "string" || typeof fields.glob_pattern === "string") {
    const pattern = pick(fields, ["globPattern", "glob_pattern"]) ?? state.title ?? ""
    const path = location ?? pick(fields, ["path", "target_directory", "directory", "dir", "SearchPath"])
    return toolCall(id, "glob", { pattern, path })
  }
  if (Array.isArray(fields.todos)) {
    return toolCall(id, "todowrite", { todos: normalizeTodos(fields.todos) })
  }
  if (typeof fields.prompt === "string" && (typeof fields.subagent_type === "string" || typeof fields.subagentType === "string" || typeof fields.agent_type === "string" || sessionRefOf(state.content))) {
    return taskTool(id, {
      description: pick(fields, ["description", "title"]),
      subagent_type: pick(fields, ["subagent_type", "subagentType", "agent_type", "agent"]) ?? "Cursor",
      prompt: fields.prompt,
      model: pick(fields, ["model"]),
    })
  }
  if (state.kind === "fetch") {
    const searchTerm = pick(fields, ["search_term", "searchTerm"])
    if (searchTerm && !pick(fields, ["url", "Url", "URL"])) return toolCall(id, "websearch", { query: searchTerm })
  }

  return kindTool(state) ?? namedTool(state, rawName ?? state.title ?? "tool", mcpServers)
}
