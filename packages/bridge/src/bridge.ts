// The OpenCode API the TUI talks to, served in-process from Mi's host. One bridge per window: it serves the project
// the window was started in, forwards the host's events for that project, and answers catalog reads.
import path from "node:path"
import { TRANSCRIPT_EVENTS, eventSessionId, type HarnessEntry, type HostConnection, type HostEvent, type Mode } from "@mi-code/core"
import type { Context, Handler, Route } from "./context"
import { EventHub } from "./events"
import { Files } from "./files"
import { errorResponse, HttpError } from "./http"
import { catalog, fallback } from "./routes/catalog"
import { harness } from "./routes/harness"
import { history } from "./routes/history"
import { host } from "./routes/host"
import { native } from "./routes/native"
import { prompting } from "./routes/prompt"
import { sessions } from "./routes/sessions"
import { workspace } from "./workspace"

export interface BridgeOptions {
  readonly host: HostConnection
  /** The directory Mi was started in: the project. */
  readonly directory: string
  /** Originating window environment variables forwarded to `!` shell commands. */
  readonly env?: Readonly<Record<string, string>>
  /** Permission mode of new sessions that don't name one. Default `full-access`. */
  readonly mode?: Mode
  readonly version?: string
  /** Mi's data directory: attachments and worktrees go there. */
  readonly dataDir: string
  /** Optional cache shared across windows inside `mi ui` to avoid duplicating repo/harness lookups. */
  readonly shared?: BridgeSharedCache
  readonly log?: (message: string, extra?: unknown) => void
}

/** Catalog events the TUI only applies with a location. */
const CATALOG_EVENTS = new Set(["provider.updated", "model.updated", "command.updated", "skill.updated"])

const MAX_FILES_CACHE = 8
const MAX_DIRECTORIES = 64
const MAX_WATCHED_SESSIONS = 12
const MAX_WORKTREES_CACHE = 32
const WORKTREES_TTL_MS = 10_000

/** Shared per-daemon cache for read-only repo file indexes, linked worktrees, and `harness.list`. */
export class BridgeSharedCache {
  private readonly filesCache = new Map<string, Files>()
  private readonly worktreesCache = new Map<string, { readonly at: number; readonly promise: Promise<string[]> }>()
  private harnessList: Promise<ReadonlyArray<HarnessEntry>> | undefined

  filesFor(directory: string): Files {
    const key = path.resolve(directory)
    const existing = this.filesCache.get(key)
    if (existing) {
      this.filesCache.delete(key)
      this.filesCache.set(key, existing)
      return existing
    }
    const instance = new Files(key)
    this.filesCache.set(key, instance)
    if (this.filesCache.size > MAX_FILES_CACHE) {
      const oldest = this.filesCache.keys().next().value
      if (oldest !== undefined) {
        this.filesCache.get(oldest)?.dispose()
        this.filesCache.delete(oldest)
      }
    }
    return instance
  }

  harnesses(load: () => Promise<ReadonlyArray<HarnessEntry>>): Promise<ReadonlyArray<HarnessEntry>> {
    if (!this.harnessList) {
      const pending = load().catch((error: unknown) => {
        if (this.harnessList === pending) this.harnessList = undefined
        throw error
      })
      this.harnessList = pending
    }
    return this.harnessList
  }

  invalidateHarnesses() {
    this.harnessList = undefined
  }

  linkedWorktrees(directory: string, now = Date.now()): Promise<string[]> {
    const key = path.resolve(directory)
    const existing = this.worktreesCache.get(key)
    if (existing && now - existing.at < WORKTREES_TTL_MS) {
      this.worktreesCache.delete(key)
      this.worktreesCache.set(key, existing)
      return existing.promise
    }
    const promise = linkedWorktrees(key).catch((error: unknown) => {
      if (this.worktreesCache.get(key)?.promise === promise) this.worktreesCache.delete(key)
      throw error
    })
    this.worktreesCache.set(key, { at: now, promise })
    if (this.worktreesCache.size > MAX_WORKTREES_CACHE) {
      const oldest = this.worktreesCache.keys().next().value
      if (oldest !== undefined) this.worktreesCache.delete(oldest)
    }
    return promise
  }

  dispose() {
    for (const files of this.filesCache.values()) files.dispose()
    this.filesCache.clear()
    this.worktreesCache.clear()
    this.harnessList = undefined
  }
}

export class Bridge implements Context {
  readonly events = new EventHub()
  readonly files: Files
  readonly attachmentsDir: string
  readonly worktreesDir: string
  readonly worktrees = new Set<string>()
  readonly worktreesReady: Promise<void>
  private readonly handlers: ReadonlyArray<Handler>
  private readonly shared: BridgeSharedCache | undefined
  private readonly filesCache = new Map<string, Files>()
  private readonly activeDirectories = new Set<string>()
  private readonly watchedSessions = new Set<string>()
  private harnessList: Promise<ReadonlyArray<HarnessEntry>> | undefined
  private harnessId: string | undefined
  private readonly unsubscribe: () => void

  constructor(private readonly options: BridgeOptions) {
    this.shared = options.shared
    this.files = this.shared ? this.shared.filesFor(options.directory) : new Files(options.directory)
    if (!this.shared) this.filesCache.set(path.resolve(options.directory), this.files)
    this.activeDirectories.add(options.directory)
    this.attachmentsDir = path.join(options.dataDir, "attachments")
    this.worktreesDir = path.join(options.dataDir, "worktrees")
    const worktreesPromise = this.shared ? this.shared.linkedWorktrees(options.directory) : linkedWorktrees(options.directory)
    this.worktreesReady = worktreesPromise.then((list) => {
      for (const worktree of list) this.worktrees.add(worktree)
    })
    this.handlers = [catalog({ version: options.version ?? "dev" }), sessions, prompting, history, workspace, harness, native, host, fallback]
    // Start scoped to [] so idle/Home windows don't receive transcript streams from other windows.
    options.host.watch?.([])
    const unsubscribeEvents = options.host.onEvents((events) => this.forward(events))
    // Events may have been missed while the host was away: the TUI reads everything again.
    const unsubscribeReconnect = options.host.onReconnect(() => {
      this.invalidateHarnesses()
      this.events.emit({ type: "server.connected", data: {} })
    })
    this.unsubscribe = () => {
      unsubscribeEvents()
      unsubscribeReconnect()
    }
  }

  get host() {
    return this.options.host
  }

  get directory() {
    return this.options.directory
  }

  get env() {
    return this.options.env
  }

  get mode(): Mode {
    return this.options.mode ?? "full-access"
  }

  filesFor(directory: string): Files {
    const key = path.resolve(directory)
    this.trackDirectory(key)
    if (this.shared) return this.shared.filesFor(key)
    const existing = this.filesCache.get(key)
    if (existing) {
      this.filesCache.delete(key)
      this.filesCache.set(key, existing)
      return existing
    }
    const instance = new Files(key)
    this.filesCache.set(key, instance)
    if (this.filesCache.size > MAX_FILES_CACHE) {
      const oldest = this.filesCache.keys().next().value
      if (oldest !== undefined) {
        this.filesCache.get(oldest)?.dispose()
        this.filesCache.delete(oldest)
      }
    }
    return instance
  }

  watchSession(id: string) {
    if (!id) return
    const had = this.watchedSessions.has(id)
    if (had) {
      // Refresh LRU order without re-sending watch list to host.
      this.watchedSessions.delete(id)
      this.watchedSessions.add(id)
      return
    }
    this.watchedSessions.add(id)
    if (this.watchedSessions.size > MAX_WATCHED_SESSIONS) {
      const oldest = this.watchedSessions.values().next().value
      if (oldest !== undefined) this.watchedSessions.delete(oldest)
    }
    this.options.host.watch?.([...this.watchedSessions])
  }

  private trackDirectory(directory: string) {
    if (this.activeDirectories.has(directory)) return
    if (this.activeDirectories.size >= MAX_DIRECTORIES) {
      for (const entry of this.activeDirectories) {
        if (entry !== this.directory) {
          this.activeDirectories.delete(entry)
          break
        }
      }
    }
    this.activeDirectories.add(directory)
  }

  harnesses() {
    if (this.shared) return this.shared.harnesses(() => this.host.call("harness.list"))
    if (!this.harnessList) {
      const pending = this.host.call("harness.list").catch((error: unknown) => {
        if (this.harnessList === pending) this.harnessList = undefined
        throw error
      })
      this.harnessList = pending
    }
    return this.harnessList
  }

  private invalidateHarnesses() {
    this.harnessList = undefined
    this.shared?.invalidateHarnesses()
  }

  async currentHarness() {
    const list = await this.harnesses()
    return list.find((entry) => entry.id === this.harnessId) ?? list.find((entry) => entry.status?.installed) ?? list[0]
  }

  useHarness(id: string) {
    if (this.harnessId === id) return
    this.harnessId = id
    this.emitCatalog("command.updated", "skill.updated")
  }

  log(message: string, extra?: unknown) {
    this.options.log?.(message, extra)
  }

  notify(toast: { title?: string; message: string; variant: "info" | "success" | "warning" | "error"; duration?: number }) {
    this.events.emit({ type: "tui.toast.show", data: { ...toast }, location: { directory: this.directory } })
  }

  private emitCatalog(...types: string[]) {
    for (const type of types) {
      for (const directory of this.activeDirectories) {
        this.events.emit({ type, data: {}, location: { directory } })
      }
    }
  }

  /** The host's events: lightweight lifecycle events for all sessions, transcript streams only for watched ones. */
  private forward(events: ReadonlyArray<HostEvent>) {
    for (const event of events) {
      if (TRANSCRIPT_EVENTS.has(event.type)) {
        const sid = eventSessionId(event)
        if (sid && !this.watchedSessions.has(sid)) continue
      }
      if (event.type === "session.deleted") {
        const sid = eventSessionId(event)
        if (sid && this.watchedSessions.delete(sid)) {
          this.options.host.watch?.([...this.watchedSessions])
        }
      }
      const { project: _, ...rest } = event
      if (CATALOG_EVENTS.has(event.type)) {
        this.invalidateHarnesses()
        for (const directory of this.activeDirectories) {
          this.events.emit({ ...rest, location: { directory } })
        }
        continue
      }
      this.events.emit(event.type.startsWith("rpc.") ? { ...rest, location: { directory: this.directory } } : rest)
    }
  }

  close() {
    this.unsubscribe()
    this.events.close()
    for (const files of this.filesCache.values()) files.dispose()
    this.filesCache.clear()
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init)
    const url = new URL(request.url)
    const reqDir = url.searchParams.get("location[directory]") ?? url.searchParams.get("directory")
    if (reqDir && path.isAbsolute(reqDir)) this.trackDirectory(path.resolve(reqDir))
    const route: Route = { url, request, method: request.method, pathname: url.pathname }
    try {
      for (const handler of this.handlers) {
        const response = await handler(this, route)
        if (response) return response
      }
      throw new Error("No route answered")
    } catch (error) {
      if (!(error instanceof HttpError)) this.log("request failed", { path: url.pathname, error: String(error) })
      return errorResponse(error)
    }
  }
}

/** The linked worktrees of the project's repository, so sessions in them belong to the project. */
async function linkedWorktrees(directory: string): Promise<string[]> {
  try {
    const proc = Bun.spawn(["git", "worktree", "list", "--porcelain"], { cwd: directory, stdout: "pipe", stderr: "ignore" })
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    if (exitCode !== 0) return []
    return stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
      .slice(1)
  } catch {
    return []
  }
}
