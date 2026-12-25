// Mi host plugin & custom tool system.
//
// Discovers and loads:
//   1. Drop-in custom tools: ~/.config/mi/tools/*.{ts,js,mjs} and <project>/.mi/tools/*.{ts,js,mjs}
//   2. Full plugins:         ~/.config/mi/plugins/<name>/ and <project>/.mi/plugins/<name>/
//      (with plugin.json or package.json "mi" manifest pointing to a `host` and/or `tui` entrypoint)
//
// User-level directories are implicitly trusted. Project-level directories require explicit approval
// pinned by exact SHA-256 file hashes in TrustStore; any edit invalidates trust until re-approved.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { FormInfo } from "@opencode/client"
import { MI_TOOLS } from "./delegation"
import type { SecretKind, SecretMetadata, SecretRecord, SecretScope } from "./secrets"
import { canonicalProject, type ProjectTrustStatus, type TrustStore } from "./trust"

export type PluginScope = "user" | "project"

export interface MiPluginManifest {
  readonly id: string
  readonly name?: string
  readonly version?: string
  readonly description?: string
  /** Relative path to host entrypoint (Bun/TS/JS module). */
  readonly host?: string
  /** Relative path to TUI entrypoint (SolidJS/OpenTUI module). */
  readonly tui?: string
  /** Whether plugin tools are also exposed inside subagent sessions (default: false). */
  readonly allowInSubagents?: boolean
}

export interface MiToolAnnotations {
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly idempotentHint?: boolean
  readonly openWorldHint?: boolean
}

export interface MiToolContext {
  readonly sessionId: string
  readonly directory: string
  readonly project: string
  readonly harness: string
  readonly model: string
  readonly signal: AbortSignal
  /** Runs Mi's permission engine for a custom action (use with `permission: "self"` to avoid double prompts). */
  authorize(action: string, resources: ReadonlyArray<string>): Promise<void>
  /** Shows an inline form (or masked secret fields) in the TUI and waits for the user's answers. */
  askForm(form: Pick<FormInfo, "title" | "fields"> & { readonly secretFields?: ReadonlyArray<string> }): Promise<Record<string, unknown> | undefined>
  /** Requests a custom modal from this plugin's TUI half (or built-in modal handler) and waits for its reply. */
  ui: {
    request<T = unknown>(kind: string, payload: Record<string, unknown>): Promise<T | undefined>
  }
  /** Access to the session's Blind Secrets Vault. Values are never exposed in tool outputs (auto-scrubbed). */
  secrets: {
    request(input: { name: string; kind?: SecretKind; reason: string; scope?: SecretScope }): Promise<SecretMetadata | undefined>
    has(name: string): boolean
    list(): SecretMetadata[]
    withSecrets<T>(names: ReadonlyArray<string>, fn: (secrets: Readonly<Record<string, SecretRecord>>) => Promise<T> | T): Promise<T>
  }
  log(message: string, extra?: unknown): void
}

export interface MiToolDefinition {
  /** Tool identifier (letters, digits, _, -). Plugin tools are exposed as `<pluginId>_<name>` unless already prefixed. */
  readonly name: string
  readonly title?: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly annotations?: MiToolAnnotations
  /**
   * Permission mode:
   * - `"rules"` (default): Mi's outer MCP permission engine checks `mi_<toolName>` before execute runs.
   * - `"self"`: outer MCP check is auto-allowed; `execute` enforces fine-grained permissions via `ctx.authorize(...)`.
   */
  readonly permission?: "rules" | "self"
  /** Whether subagents may invoke this tool (defaults to plugin manifest's `allowInSubagents` or `false`). */
  readonly allowInSubagents?: boolean
  execute(args: Record<string, unknown>, ctx: MiToolContext): Promise<string> | string
}

export type MiHookName = "session.created" | "session.closed" | "turn.started" | "turn.completed" | "tool.completed"

export interface MiHookPayloads {
  "session.created": { readonly sessionId: string; readonly directory: string; readonly harness: string; readonly model: string }
  "session.closed": { readonly sessionId: string; readonly directory: string }
  "turn.started": { readonly sessionId: string; readonly directory: string; readonly harness: string; readonly prompt: string }
  "turn.completed": { readonly sessionId: string; readonly directory: string; readonly harness: string; readonly outcome: string }
  "tool.completed": { readonly sessionId: string; readonly directory: string; readonly tool: string; readonly ok: boolean }
}

export type MiHookHandler<K extends MiHookName = MiHookName> = (payload: MiHookPayloads[K]) => Promise<void> | void
export type MiRpcHandler = (input: Record<string, unknown>, ctx: { readonly directory: string; readonly sessionId?: string }) => Promise<unknown> | unknown

export interface MiPluginApi {
  readonly id: string
  readonly scope: PluginScope
  readonly directory: string
  readonly options: Readonly<Record<string, unknown>>
  registerTool(tool: MiToolDefinition): void
  on<K extends MiHookName>(event: K, handler: MiHookHandler<K>): void
  onRpc(method: string, handler: MiRpcHandler): void
  log(message: string, extra?: unknown): void
}

export interface MiHostPlugin {
  readonly id?: string
  setup(api: MiPluginApi): Promise<(() => Promise<void> | void) | void> | (() => Promise<void> | void) | void
}

export interface RegisteredTool {
  /** Exposed MCP tool name (unique within Mi's MCP server). */
  readonly mcpName: string
  readonly pluginId: string
  readonly scope: PluginScope
  readonly definition: MiToolDefinition
  readonly permission: "rules" | "self"
  readonly allowInSubagents: boolean
}

export interface PluginSummary {
  readonly id: string
  readonly name: string
  readonly version?: string
  readonly description?: string
  readonly scope: PluginScope
  readonly kind: "plugin" | "tool"
  readonly path: string
  readonly status: "active" | "untrusted" | "disabled" | "failed"
  readonly error?: string
  readonly features: { readonly host: boolean; readonly tui: boolean }
  readonly tools: ReadonlyArray<{ readonly name: string; readonly title?: string; readonly description: string }>
}

export interface PluginInventory {
  readonly project?: string
  readonly trust: ProjectTrustStatus
  readonly plugins: ReadonlyArray<PluginSummary>
}

export interface PluginUiRequest {
  readonly id: string
  readonly sessionID: string
  readonly pluginId: string
  readonly kind: string
  readonly payload: Record<string, unknown>
}

interface LoadedPlugin {
  readonly summary: PluginSummary
  readonly tools: RegisteredTool[]
  readonly hooks: Map<MiHookName, MiHookHandler[]>
  readonly rpc: Map<string, MiRpcHandler>
  readonly cleanup?: () => Promise<void> | void
}

const TOOL_EXTENSIONS = new Set([".ts", ".js", ".mjs"])
const VALID_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const RESERVED_NAMES: ReadonlySet<string> = new Set(MI_TOOLS)

function sanitizeId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
}

function makeMcpToolName(pluginId: string, toolName: string, isDropInTool: boolean): string {
  const cleanTool = toolName.trim()
  if (!VALID_NAME_RE.test(cleanTool)) {
    throw new Error(`Invalid tool name "${toolName}" (use letters, digits, _, -)`)
  }
  const candidate = isDropInTool
    ? cleanTool
    : cleanTool.startsWith(`${sanitizeId(pluginId)}_`)
      ? cleanTool
      : `${sanitizeId(pluginId)}_${cleanTool}`
  if (RESERVED_NAMES.has(candidate)) {
    throw new Error(`Tool name "${candidate}" conflicts with a built-in Mi tool`)
  }
  return candidate
}

function readManifest(dir: string): { manifest: MiPluginManifest; hostPath?: string; tuiPath?: string } | undefined {
  const pluginJson = path.join(dir, "plugin.json")
  const packageJson = path.join(dir, "package.json")
  let raw: Record<string, unknown> | undefined
  if (existsSync(pluginJson)) {
    raw = JSON.parse(readFileSync(pluginJson, "utf8")) as Record<string, unknown>
  } else if (existsSync(packageJson)) {
    const pkg = JSON.parse(readFileSync(packageJson, "utf8")) as Record<string, unknown>
    const section = (isRecord(pkg.mi) ? pkg.mi : isRecord(pkg.opencode) ? pkg.opencode : undefined) as Record<string, unknown> | undefined
    if (section) {
      raw = {
        id: section.id ?? pkg.name,
        name: section.name ?? pkg.name,
        version: section.version ?? pkg.version,
        description: section.description ?? pkg.description,
        host: section.host,
        tui: section.tui,
        allowInSubagents: section.allowInSubagents,
      }
    }
  }
  const fallbackName = path.basename(dir)
  // Also allow convention-based directories without plugin.json (host.ts / tui.tsx).
  const defaultHost = ["host.ts", "host.js", "host.mjs"].map((f) => path.join(dir, f)).find((f) => existsSync(f))
  const defaultTui = ["tui.tsx", "tui.ts", "tui.js", "tui.mjs", "index.tsx"].map((f) => path.join(dir, f)).find((f) => existsSync(f))
  if (!raw && !defaultHost && !defaultTui) return undefined

  const id = typeof raw?.id === "string" && raw.id.trim() ? raw.id.trim() : fallbackName
  const hostRel = typeof raw?.host === "string" && raw.host.trim() ? raw.host.trim() : undefined
  const tuiRel = typeof raw?.tui === "string" && raw.tui.trim() ? raw.tui.trim() : undefined
  const hostPath = hostRel ? path.resolve(dir, hostRel) : defaultHost
  const tuiPath = tuiRel ? path.resolve(dir, tuiRel) : defaultTui
  const manifest: MiPluginManifest = {
    id,
    ...(typeof raw?.name === "string" && raw.name.trim() ? { name: raw.name.trim() } : { name: fallbackName }),
    ...(typeof raw?.version === "string" && raw.version.trim() ? { version: raw.version.trim() } : {}),
    ...(typeof raw?.description === "string" && raw.description.trim() ? { description: raw.description.trim() } : {}),
    ...(hostRel ? { host: hostRel } : {}),
    ...(tuiRel ? { tui: tuiRel } : {}),
    ...(typeof raw?.allowInSubagents === "boolean" ? { allowInSubagents: raw.allowInSubagents } : {}),
  }
  return { manifest, ...(hostPath && existsSync(hostPath) ? { hostPath } : {}), ...(tuiPath && existsSync(tuiPath) ? { tuiPath } : {}) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isToolDefinition(value: unknown): value is MiToolDefinition {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.description === "string" &&
    isRecord(value.inputSchema) &&
    typeof value.execute === "function"
  )
}

function parsePluginOptions(config: Record<string, unknown> | undefined): {
  disabled: Set<string>
  optionsById: Map<string, Record<string, unknown>>
} {
  const disabled = new Set<string>()
  const optionsById = new Map<string, Record<string, unknown>>()
  if (isRecord(config?.plugins)) {
    for (const [rawId, entry] of Object.entries(config.plugins)) {
      const id = rawId.trim()
      if (!id) continue
      if (entry === false) disabled.add(id)
      else if (isRecord(entry)) optionsById.set(id, entry)
    }
  }
  return { disabled, optionsById }
}

export class PluginManager {
  /** Cache per canonical project key (or "__global__" when no project). */
  private readonly loaded = new Map<string, { fingerprint: string; items: LoadedPlugin[]; trust: ProjectTrustStatus }>()
  private generation = 0

  constructor(
    private readonly configDir: string,
    private readonly trust: TrustStore,
    private readonly log: (message: string, extra?: unknown) => void,
  ) {}

  /** Clears cached loads for a project (or all projects) and runs plugin cleanups. */
  async invalidate(projectDir?: string) {
    const keys = projectDir ? [canonicalProject(projectDir)] : [...this.loaded.keys()]
    for (const key of keys) {
      const entry = this.loaded.get(key)
      this.loaded.delete(key)
      if (!entry) continue
      for (const item of entry.items) {
        if (item.cleanup) {
          try {
            await item.cleanup()
          } catch (error) {
            this.log("plugin cleanup failed", { plugin: item.summary.id, error: String(error) })
          }
        }
      }
    }
  }

  async close() {
    await this.invalidate()
  }

  /** Computes a quick fingerprint of plugin/tool directories + trust + config so unchanged lookups are cached. */
  private computeFingerprint(projectDir: string | undefined, trustStatus: ProjectTrustStatus, config: Record<string, unknown> | undefined): string {
    const mtimes: string[] = []
    const scanDir = (dir: string) => {
      if (!existsSync(dir)) return
      try {
        const stat = statSync(dir)
        mtimes.push(`${dir}:${stat.mtimeMs}`)
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const full = path.join(dir, entry.name)
          try {
            const childStat = statSync(full)
            mtimes.push(`${full}:${childStat.mtimeMs}:${childStat.size}`)
            if (childStat.isDirectory()) {
              for (const sub of ["plugin.json", "package.json", "host.ts", "host.js", "host.mjs", "tui.tsx", "tui.ts"]) {
                const subFile = path.join(full, sub)
                if (existsSync(subFile)) {
                  const s = statSync(subFile)
                  mtimes.push(`${subFile}:${s.mtimeMs}:${s.size}`)
                }
              }
            }
          } catch {}
        }
      } catch {}
    }
    scanDir(path.join(this.configDir, "tools"))
    scanDir(path.join(this.configDir, "plugins"))
    if (projectDir) {
      scanDir(path.join(projectDir, ".mi", "tools"))
      scanDir(path.join(projectDir, ".mi", "plugins"))
    }
    const cfgHash = JSON.stringify({ plugins: config?.plugins ?? null })
    return `${trustStatus.state}:${trustStatus.trustedAt ?? 0}:${trustStatus.files.join(",")}:${cfgHash}:${mtimes.join("|")}`
  }

  private async ensureLoaded(projectDir?: string, config?: Record<string, unknown>): Promise<{ items: LoadedPlugin[]; trust: ProjectTrustStatus }> {
    const canonical = projectDir ? canonicalProject(projectDir) : undefined
    const key = canonical ?? "__global__"
    const trustStatus: ProjectTrustStatus = canonical
      ? this.trust.status(canonical)
      : { project: "", state: "none", files: [], changes: [] }
    const fingerprint = this.computeFingerprint(canonical, trustStatus, config)
    const cached = this.loaded.get(key)
    if (cached && cached.fingerprint === fingerprint) {
      return { items: cached.items, trust: cached.trust }
    }
    if (cached) await this.invalidate(canonical)

    const { disabled, optionsById } = parsePluginOptions(config)
    const items: LoadedPlugin[] = []
    const usedToolNames = new Set<string>()
    const projectTrusted = trustStatus.state === "trusted"

    const scopes: Array<{ scope: PluginScope; root: string; trusted: boolean }> = [
      { scope: "user", root: this.configDir, trusted: true },
      ...(canonical ? [{ scope: "project" as const, root: path.join(canonical, ".mi"), trusted: projectTrusted }] : []),
    ]

    for (const { scope, root, trusted } of scopes) {
      // 1. Drop-in custom tools: <root>/tools/*.{ts,js,mjs}
      const toolsDir = path.join(root, "tools")
      if (existsSync(toolsDir)) {
        const entries = readdirSync(toolsDir, { withFileTypes: true })
          .filter((e) => (e.isFile() || e.isSymbolicLink()) && TOOL_EXTENSIONS.has(path.extname(e.name)))
          .sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          const filePath = path.join(toolsDir, entry.name)
          const id = `tool.${path.basename(entry.name, path.extname(entry.name))}`
          if (disabled.has(id)) {
            items.push(inactiveItem({ id, name: id, scope, kind: "tool", path: filePath, status: "disabled", host: true, tui: false }))
            continue
          }
          if (!trusted) {
            items.push(inactiveItem({ id, name: id, scope, kind: "tool", path: filePath, status: "untrusted", host: true, tui: false }))
            continue
          }
          items.push(await this.loadToolFile(id, filePath, scope, usedToolNames))
        }
      }

      // 2. Full plugins: <root>/plugins/<name>/
      const pluginsDir = path.join(root, "plugins")
      if (existsSync(pluginsDir)) {
        const entries = readdirSync(pluginsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() || e.isSymbolicLink())
          .sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          const dirPath = path.join(pluginsDir, entry.name)
          try {
            if (!statSync(dirPath).isDirectory()) continue
          } catch {
            continue
          }
          let parsed: ReturnType<typeof readManifest>
          try {
            parsed = readManifest(dirPath)
          } catch (error) {
            items.push(
              inactiveItem({
                id: entry.name,
                name: entry.name,
                scope,
                kind: "plugin",
                path: dirPath,
                status: "failed",
                error: error instanceof Error ? error.message : String(error),
                host: false,
                tui: false,
              }),
            )
            continue
          }
          if (!parsed) continue
          const { manifest, hostPath, tuiPath } = parsed
          if (disabled.has(manifest.id)) {
            items.push(
              inactiveItem({
                id: manifest.id,
                name: manifest.name ?? manifest.id,
                version: manifest.version,
                description: manifest.description,
                scope,
                kind: "plugin",
                path: dirPath,
                status: "disabled",
                host: Boolean(hostPath),
                tui: Boolean(tuiPath),
              }),
            )
            continue
          }
          if (!trusted) {
            items.push(
              inactiveItem({
                id: manifest.id,
                name: manifest.name ?? manifest.id,
                version: manifest.version,
                description: manifest.description,
                scope,
                kind: "plugin",
                path: dirPath,
                status: "untrusted",
                host: Boolean(hostPath),
                tui: Boolean(tuiPath),
              }),
            )
            continue
          }
          if (!hostPath) {
            // TUI-only plugin: report in inventory without loading host code.
            items.push(
              inactiveItem({
                id: manifest.id,
                name: manifest.name ?? manifest.id,
                version: manifest.version,
                description: manifest.description,
                scope,
                kind: "plugin",
                path: dirPath,
                status: "active",
                host: false,
                tui: Boolean(tuiPath),
              }),
            )
            continue
          }
          const options = optionsById.get(manifest.id) ?? {}
          items.push(await this.loadHostPlugin(manifest, dirPath, hostPath, Boolean(tuiPath), scope, options, usedToolNames))
        }
      }
    }

    this.loaded.set(key, { fingerprint, items, trust: trustStatus })
    return { items, trust: trustStatus }
  }

  private async importFresh(filePath: string): Promise<Record<string, unknown>> {
    const url = `${pathToFileURL(filePath).href}?mi_gen=${++this.generation}`
    return (await import(url)) as Record<string, unknown>
  }

  private async loadToolFile(id: string, filePath: string, scope: PluginScope, usedToolNames: Set<string>): Promise<LoadedPlugin> {
    try {
      const mod = await this.importFresh(filePath)
      const defs: MiToolDefinition[] = []
      if (isToolDefinition(mod.default)) defs.push(mod.default)
      if (Array.isArray(mod.tools)) {
        for (const item of mod.tools) {
          if (isToolDefinition(item)) defs.push(item)
        }
      }
      if (defs.length === 0) {
        throw new Error("Tool file must export a default tool object or `tools` array with name, description, inputSchema, and execute()")
      }
      const tools: RegisteredTool[] = []
      for (const def of defs) {
        const mcpName = makeMcpToolName(id, def.name, true)
        if (usedToolNames.has(mcpName)) throw new Error(`Duplicate custom tool name "${mcpName}"`)
        usedToolNames.add(mcpName)
        tools.push({
          mcpName,
          pluginId: id,
          scope,
          definition: def,
          permission: def.permission === "self" ? "self" : "rules",
          allowInSubagents: def.allowInSubagents ?? false,
        })
      }
      return {
        summary: {
          id,
          name: defs.length === 1 ? (defs[0]!.title ?? defs[0]!.name) : id,
          description: defs.length === 1 ? defs[0]!.description : `${defs.length} custom tools`,
          scope,
          kind: "tool",
          path: filePath,
          status: "active",
          features: { host: true, tui: false },
          tools: tools.map((t) => ({ name: t.mcpName, ...(t.definition.title ? { title: t.definition.title } : {}), description: t.definition.description })),
        },
        tools,
        hooks: new Map(),
        rpc: new Map(),
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log("custom tool load failed", { id, filePath, error: message })
      return inactiveItem({ id, name: id, scope, kind: "tool", path: filePath, status: "failed", error: message, host: true, tui: false })
    }
  }

  private async loadHostPlugin(
    manifest: MiPluginManifest,
    dirPath: string,
    hostPath: string,
    hasTui: boolean,
    scope: PluginScope,
    options: Record<string, unknown>,
    usedToolNames: Set<string>,
  ): Promise<LoadedPlugin> {
    const tools: RegisteredTool[] = []
    const hooks = new Map<MiHookName, MiHookHandler[]>()
    const rpc = new Map<string, MiRpcHandler>()
    const localNames: string[] = []
    try {
      const mod = await this.importFresh(hostPath)
      const plugin = (isRecord(mod.default) && typeof mod.default.setup === "function"
        ? mod.default
        : typeof mod.setup === "function"
          ? { setup: mod.setup }
          : undefined) as MiHostPlugin | undefined
      if (!plugin) {
        throw new Error("Host plugin must export `default: { setup(api) }` or `export function setup(api)`")
      }
      const api: MiPluginApi = {
        id: manifest.id,
        scope,
        directory: dirPath,
        options,
        registerTool: (def) => {
          if (!isToolDefinition(def)) throw new Error(`Invalid tool definition registered by plugin ${manifest.id}`)
          const mcpName = makeMcpToolName(manifest.id, def.name, false)
          if (usedToolNames.has(mcpName)) throw new Error(`Duplicate plugin tool name "${mcpName}"`)
          usedToolNames.add(mcpName)
          localNames.push(mcpName)
          tools.push({
            mcpName,
            pluginId: manifest.id,
            scope,
            definition: def,
            permission: def.permission === "self" ? "self" : "rules",
            allowInSubagents: def.allowInSubagents ?? manifest.allowInSubagents ?? false,
          })
        },
        on: (event, handler) => {
          const list = hooks.get(event) ?? []
          list.push(handler as MiHookHandler)
          hooks.set(event, list)
        },
        onRpc: (method, handler) => {
          rpc.set(method, handler)
        },
        log: (message, extra) => this.log(`[plugin:${manifest.id}] ${message}`, extra),
      }
      const cleanup = (await plugin.setup(api)) ?? undefined
      return {
        summary: {
          id: manifest.id,
          name: manifest.name ?? manifest.id,
          ...(manifest.version ? { version: manifest.version } : {}),
          ...(manifest.description ? { description: manifest.description } : {}),
          scope,
          kind: "plugin",
          path: dirPath,
          status: "active",
          features: { host: true, tui: hasTui },
          tools: tools.map((t) => ({ name: t.mcpName, ...(t.definition.title ? { title: t.definition.title } : {}), description: t.definition.description })),
        },
        tools,
        hooks,
        rpc,
        ...(typeof cleanup === "function" ? { cleanup } : {}),
      }
    } catch (error) {
      for (const name of localNames) usedToolNames.delete(name)
      const message = error instanceof Error ? error.message : String(error)
      this.log("host plugin load failed", { id: manifest.id, hostPath, error: message })
      return inactiveItem({
        id: manifest.id,
        name: manifest.name ?? manifest.id,
        version: manifest.version,
        description: manifest.description,
        scope,
        kind: "plugin",
        path: dirPath,
        status: "failed",
        error: message,
        host: true,
        tui: hasTui,
      })
    }
  }

  async inventory(projectDir?: string, config?: Record<string, unknown>): Promise<PluginInventory> {
    const { items, trust } = await this.ensureLoaded(projectDir, config)
    return {
      ...(projectDir ? { project: canonicalProject(projectDir) } : {}),
      trust,
      plugins: items.map((item) => item.summary),
    }
  }

  async tools(projectDir?: string, config?: Record<string, unknown>, options?: { isSubagent?: boolean }): Promise<RegisteredTool[]> {
    const { items } = await this.ensureLoaded(projectDir, config)
    const all = items.flatMap((item) => item.tools)
    return options?.isSubagent ? all.filter((tool) => tool.allowInSubagents) : all
  }

  async invokeRpc(
    pluginId: string,
    method: string,
    input: Record<string, unknown>,
    ctx: { readonly directory: string; readonly sessionId?: string },
    config?: Record<string, unknown>,
  ): Promise<unknown> {
    const { items } = await this.ensureLoaded(ctx.directory, config)
    const plugin = items.find((item) => item.summary.id === pluginId && item.summary.status === "active")
    if (!plugin) throw new Error(`Plugin "${pluginId}" is not active`)
    const handler = plugin.rpc.get(method)
    if (!handler) throw new Error(`Plugin "${pluginId}" has no RPC method "${method}"`)
    return await handler(input, ctx)
  }

  async emitHook<K extends MiHookName>(
    event: K,
    payload: MiHookPayloads[K],
    projectDir?: string,
    config?: Record<string, unknown>,
  ): Promise<void> {
    const { items } = await this.ensureLoaded(projectDir, config)
    for (const item of items) {
      const handlers = item.hooks.get(event)
      if (!handlers?.length) continue
      for (const handler of handlers) {
        try {
          await handler(payload)
        } catch (error) {
          this.log("plugin hook failed", { plugin: item.summary.id, event, error: String(error) })
        }
      }
    }
  }
}

function inactiveItem(input: {
  id: string
  name: string
  version?: string
  description?: string
  scope: PluginScope
  kind: "plugin" | "tool"
  path: string
  status: PluginSummary["status"]
  error?: string
  host: boolean
  tui: boolean
}): LoadedPlugin {
  return {
    summary: {
      id: input.id,
      name: input.name,
      ...(input.version ? { version: input.version } : {}),
      ...(input.description ? { description: input.description } : {}),
      scope: input.scope,
      kind: input.kind,
      path: input.path,
      status: input.status,
      ...(input.error ? { error: input.error } : {}),
      features: { host: input.host, tui: input.tui },
      tools: [],
    },
    tools: [],
    hooks: new Map(),
    rpc: new Map(),
  }
}
