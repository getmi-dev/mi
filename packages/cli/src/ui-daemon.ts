// Shared background TUI daemon (`mi ui`): hosts multiple interactive Mi terminal windows inside one
// Bun + OpenTUI + SolidJS process, connected via a Unix domain socket to tiny native `mi` thin clients.
// Runs separate from `mi host` so TUI crashes/restarts never interrupt running agent turns.
import { EventEmitter } from "node:events"
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createConnection } from "node:net"
import os from "node:os"
import path from "node:path"
import { PassThrough, Writable } from "node:stream"
import type { Socket } from "bun"
import "@mi-code/tui/preload"
import { Cause, Effect } from "effect"
import { createHostClient, MiClientSharedCache } from "@mi-code/tui"
import {
  HostClient,
  TRANSCRIPT_EVENTS,
  eventSessionId,
  miDirs,
  resolveConfigFile,
  type HostConnection,
  type HostEvent,
  type Mode,
} from "@mi-code/core"
import pkg from "../package.json"
import {
  buildTuiArgs,
  createConfigStore,
  createTuiGlobalLayer,
  ensureEmbeddedGrammars,
  errorDetail,
  formatLogLine,
  parseCliArgs,
  parseExplicitMode,
  resolveBuildId,
  resolveDirectory,
  resolveEffectiveMode,
  resolveFallbackHostCommand,
  resolveHostCommand,
  rotateLog,
  sweepStaleReloadFiles,
} from "./runtime"
import {
  decodeResizePayload,
  encodeFrame,
  encodeJsonFrame,
  FRAME_DATA,
  FRAME_EXEC,
  FRAME_EXEC_DONE,
  FRAME_EXIT,
  FRAME_FALLBACK,
  FRAME_HELLO,
  FRAME_READY,
  FRAME_RESIZE,
  FRAME_RESUME,
  FRAME_SIGNAL,
  FRAME_SUSPEND,
  FrameDecoder,
  SocketFrameWriter,
  UI_PROTOCOL,
  resolveUiSocketPath,
  runtimeStatId,
  type ExecDonePayload,
  type ExitPayload,
  type HelloPayload,
  type UiRuntime,
} from "./ui-protocol"

const IDLE_MS = 10_000
const POLL_MS = 2_000
const HANDSHAKE_TIMEOUT_MS = 5_000
const LOCK_STALE_MS = 10_000
const LOCK_WAIT_MS = 2_000
const MAX_STDIN_PENDING_BYTES = 4 * 1024 * 1024

const REMOTE_TRANSPORT_VARS = [
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
  "MOSH_CONNECTION",
  "MOSH_KEY",
  "ET_VERSION",
  "CODESPACES",
  "GITPOD_WORKSPACE_ID",
  "REX_REMOTE",
] as const

function isRemoteEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  const override = env.MI_REMOTE?.trim().toLowerCase()
  if (override === "1" || override === "true" || override === "yes") return true
  if (override === "0" || override === "false" || override === "no") return false
  for (const key of REMOTE_TRANSPORT_VARS) {
    if (env[key]) return true
  }
  return false
}

function waylandSocketExists(waylandDisplay: string, xdgRuntimeDir: string | undefined): boolean {
  const sockPath = path.isAbsolute(waylandDisplay)
    ? waylandDisplay
    : xdgRuntimeDir
      ? path.join(xdgRuntimeDir, waylandDisplay)
      : undefined
  return sockPath ? existsSync(sockPath) : false
}

/**
 * Refreshes daemon display environment variables from a local desktop window so host clipboard and
 * `xdg-open` work even when `mi ui` was initially started from a headless/SSH session or a previous
 * Wayland compositor instance.
 */
export function refreshDisplayEnv(
  windowEnv: Readonly<Record<string, string | undefined>>,
  targetEnv: Record<string, string | undefined> = process.env,
): void {
  if (isRemoteEnv(windowEnv)) return
  if (!windowEnv.WAYLAND_DISPLAY && !windowEnv.DISPLAY) return

  if (windowEnv.XDG_RUNTIME_DIR && (!targetEnv.XDG_RUNTIME_DIR || !existsSync(targetEnv.XDG_RUNTIME_DIR))) {
    targetEnv.XDG_RUNTIME_DIR = windowEnv.XDG_RUNTIME_DIR
  }

  if (windowEnv.WAYLAND_DISPLAY) {
    const currentWayland = targetEnv.WAYLAND_DISPLAY
    if (!currentWayland || !waylandSocketExists(currentWayland, targetEnv.XDG_RUNTIME_DIR)) {
      targetEnv.WAYLAND_DISPLAY = windowEnv.WAYLAND_DISPLAY
      if (
        windowEnv.XDG_RUNTIME_DIR &&
        !waylandSocketExists(windowEnv.WAYLAND_DISPLAY, targetEnv.XDG_RUNTIME_DIR) &&
        waylandSocketExists(windowEnv.WAYLAND_DISPLAY, windowEnv.XDG_RUNTIME_DIR)
      ) {
        targetEnv.XDG_RUNTIME_DIR = windowEnv.XDG_RUNTIME_DIR
      }
    }
  }

  if (windowEnv.DISPLAY && !targetEnv.DISPLAY) {
    targetEnv.DISPLAY = windowEnv.DISPLAY
  }
}

export function uiSocketFile(dataDir: string) {
  return resolveUiSocketPath(dataDir)
}

export function uiRuntimeFile(dataDir: string) {
  return path.join(dataDir, "ui.json")
}

export function uiLockFile(socketPath: string) {
  return `${socketPath}.launching`
}

/**
 * Ensures the parent directory of `socketPath` exists with `0o700` permissions and is owned by the
 * current user (when not `/tmp` / `os.tmpdir()`).
 */
export function ensureSocketDir(socketPath: string, expectedUid: number | undefined = process.getuid?.()): void {
  const socketDir = path.dirname(socketPath)
  mkdirSync(socketDir, { recursive: true, mode: 0o700 })
  const resolvedSocketDir = path.resolve(socketDir)
  const resolvedTmpDir = path.resolve(os.tmpdir())
  if (resolvedSocketDir !== "/tmp" && resolvedSocketDir !== resolvedTmpDir) {
    const st = statSync(socketDir)
    if (expectedUid !== undefined && st.uid !== expectedUid) {
      throw new Error(`Refusing to use UI socket directory ${socketDir}: owned by uid ${st.uid}, expected ${expectedUid}`)
    }
    try {
      chmodSync(socketDir, 0o700)
    } catch {}
  }
}

export type SharedHostBackend = Pick<HostClient, "call" | "onEvents" | "onReconnect" | "watch" | "close">

/**
 * Multiplexes one shared `HostClient` WebSocket across many attached TUI windows inside `mi ui`.
 * Each window keeps its own `watchedSessions`; this multiplexer forwards the union to `mi host`
 * and routes high-frequency transcript events strictly to windows watching that session.
 */
export class SharedHostMultiplexer {
  private readonly scopes = new Map<number, Set<string>>()
  private readonly sessionToScopes = new Map<string, Set<number>>()
  private readonly listeners = new Map<number, Set<(events: ReadonlyArray<HostEvent>) => void>>()
  private readonly unsubscribeShared: () => void
  private nextScope = 1
  private lastSent: string | undefined = undefined

  constructor(private readonly shared: SharedHostBackend) {
    this.unsubscribeShared = this.shared.onEvents((events) => this.dispatch(events))
  }

  createWindowConnection(): { connection: HostConnection; dispose: () => void } {
    const id = this.nextScope++
    this.scopes.set(id, new Set())
    const connection: HostConnection = {
      call: this.shared.call.bind(this.shared),
      onEvents: (listener: (events: ReadonlyArray<HostEvent>) => void) => {
        let set = this.listeners.get(id)
        if (!set) {
          set = new Set()
          this.listeners.set(id, set)
        }
        set.add(listener)
        return () => {
          const current = this.listeners.get(id)
          if (!current) return false
          const removed = current.delete(listener)
          if (current.size === 0) this.listeners.delete(id)
          return removed
        }
      },
      onReconnect: (listener: () => void) => this.shared.onReconnect(listener),
      watch: (sessions: ReadonlyArray<string>) => {
        this.setScopeSessions(id, sessions)
        this.syncWatch()
      },
    }
    return {
      connection,
      dispose: () => {
        this.listeners.delete(id)
        const old = this.scopes.get(id)
        if (!old) return
        for (const sid of old) this.removeScopeFromSession(sid, id)
        this.scopes.delete(id)
        this.syncWatch()
      },
    }
  }

  private setScopeSessions(scopeId: number, sessions: ReadonlyArray<string>) {
    const prev = this.scopes.get(scopeId)
    if (prev) {
      for (const sid of prev) this.removeScopeFromSession(sid, scopeId)
    }
    const next = new Set(sessions)
    this.scopes.set(scopeId, next)
    for (const sid of next) {
      let watchers = this.sessionToScopes.get(sid)
      if (!watchers) {
        watchers = new Set()
        this.sessionToScopes.set(sid, watchers)
      }
      watchers.add(scopeId)
    }
  }

  private removeScopeFromSession(sessionId: string, scopeId: number) {
    const watchers = this.sessionToScopes.get(sessionId)
    if (!watchers) return
    watchers.delete(scopeId)
    if (watchers.size === 0) this.sessionToScopes.delete(sessionId)
  }

  private dispatch(events: ReadonlyArray<HostEvent>) {
    if (events.length === 0 || this.listeners.size === 0) return

    let hasBroadcast = false
    let hasScoped = false
    for (const event of events) {
      if (TRANSCRIPT_EVENTS.has(event.type) && eventSessionId(event)) {
        hasScoped = true
      } else {
        hasBroadcast = true
      }
      if (hasBroadcast && hasScoped) break
    }

    if (!hasScoped) {
      for (const scopeListeners of this.listeners.values()) {
        for (const listener of [...scopeListeners]) listener(events)
      }
      return
    }

    if (!hasBroadcast) {
      const perScope = new Map<number, HostEvent[]>()
      for (const event of events) {
        const sid = eventSessionId(event)!
        const watching = this.sessionToScopes.get(sid)
        if (!watching) continue
        for (const scopeId of watching) {
          if (!this.listeners.has(scopeId)) continue
          let bucket = perScope.get(scopeId)
          if (!bucket) {
            bucket = []
            perScope.set(scopeId, bucket)
          }
          bucket.push(event)
        }
      }
      for (const [scopeId, batch] of perScope) {
        const scopeListeners = this.listeners.get(scopeId)
        if (!scopeListeners) continue
        for (const listener of [...scopeListeners]) listener(batch)
      }
      return
    }

    // Mixed batch: preserve per-scope relative event order while sharing broadcastOnly across unaffected scopes.
    const touchedScopes = new Set<number>()
    for (const event of events) {
      if (!TRANSCRIPT_EVENTS.has(event.type)) continue
      const sid = eventSessionId(event)
      if (!sid) continue
      const watching = this.sessionToScopes.get(sid)
      if (!watching) continue
      for (const scopeId of watching) {
        if (this.listeners.has(scopeId)) touchedScopes.add(scopeId)
      }
    }

    let broadcastOnly: HostEvent[] | undefined
    for (const [scopeId, scopeListeners] of this.listeners) {
      if (touchedScopes.has(scopeId)) {
        const watched = this.scopes.get(scopeId)
        const batch: HostEvent[] = []
        for (const event of events) {
          if (TRANSCRIPT_EVENTS.has(event.type)) {
            const sid = eventSessionId(event)
            if (sid && !watched?.has(sid)) continue
          }
          batch.push(event)
        }
        if (batch.length > 0) {
          for (const listener of [...scopeListeners]) listener(batch)
        }
      } else {
        broadcastOnly ??= events.filter((event) => !(TRANSCRIPT_EVENTS.has(event.type) && eventSessionId(event)))
        if (broadcastOnly.length > 0) {
          for (const listener of [...scopeListeners]) listener(broadcastOnly)
        }
      }
    }
  }

  private syncWatch() {
    const sorted = [...this.sessionToScopes.keys()].sort()
    const key = sorted.join("\n")
    if (key === this.lastSent) return
    this.lastSent = key
    this.shared.watch(sorted)
  }

  close() {
    this.unsubscribeShared()
    this.scopes.clear()
    this.sessionToScopes.clear()
    this.listeners.clear()
    this.shared.close()
  }
}

interface AttachedWindow {
  readonly id: number
  readonly socket: Socket<WindowSocketState>
  readonly decoder: FrameDecoder
  writer: SocketFrameWriter
  started: boolean
  closed: boolean
  handshakeTimer?: ReturnType<typeof setTimeout>
  pendingSuspend?: () => void
  stdin?: PassThrough & { isTTY: boolean; setRawMode: (mode: boolean) => PassThrough }
  stdout?: Writable & { isTTY: boolean; columns: number; rows: number }
  readonly resizeListeners: Set<(cols: number, rows: number) => void>
  readonly signalListeners: Set<(signal: string) => void>
  readonly pendingExecs: Map<number, (code: number) => void>
  nextExecId: number
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Atomic PID lockfile preventing concurrent daemon startups from clobbering the listening socket. */
export function acquireStartupLock(lockFile: string): (() => void) | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockFile, "wx", 0o600)
      try {
        writeFileSync(fd, String(process.pid))
      } finally {
        closeSync(fd)
      }
      return () => rmSync(lockFile, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      let holder = Number.NaN
      let mtimeMs = 0
      try {
        holder = Number(readFileSync(lockFile, "utf8").trim())
        mtimeMs = statSync(lockFile).mtimeMs
      } catch {}
      const stale = mtimeMs > 0 && Date.now() - mtimeMs > LOCK_STALE_MS
      if (!stale) {
        if (holder > 0 && holder !== process.pid && isPidAlive(holder)) return undefined
        if ((!Number.isFinite(holder) || holder <= 0) && mtimeMs > 0 && Date.now() - mtimeMs < 2_000) return undefined
      }
      rmSync(lockFile, { force: true })
    }
  }
  return undefined
}

/** Probes whether a live daemon is already accepting connections on `socketPath`. */
function probeUnixSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const done = (alive: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        sock.destroy()
      } catch {}
      resolve(alive)
    }
    const sock = createConnection({ path: socketPath })
    const timer = setTimeout(() => done(false), 500)
    timer.unref?.()
    sock.once("connect", () => done(true))
    sock.once("error", () => done(false))
  })
}

interface WindowSocketState {
  window: AttachedWindow
}

export interface UiDaemonOptions {
  readonly socketPath?: string
  readonly idleMs?: number
  /** Override runtime identity for binary-mismatch detection (tests); built binaries use `process.execPath`. */
  readonly runtimePath?: string
}

export async function runUiDaemon(options?: UiDaemonOptions) {
  // Multiple concurrent CliRenderers share process emitters and OpenTUI's TerminalConsoleCache.
  EventEmitter.defaultMaxListeners = 0
  process.setMaxListeners(0)
  process.on("SIGHUP", () => {})
  if (process.platform === "linux") {
    try {
      writeFileSync("/proc/self/comm", "mi-ui")
    } catch {}
  }

  const isBuilt = import.meta.url.includes("/$bunfs/") || import.meta.url.includes("/~BUN/")
  const runtimePath = options?.runtimePath ?? process.execPath
  const checkBinaryMismatch = isBuilt || Boolean(options?.runtimePath)
  const selfRuntimeStat = checkBinaryMismatch ? runtimeStatId(runtimePath) : undefined
  const home = process.env.MI_HOME
  if (home) process.env.MI_HOME = path.resolve(home)
  const dirs = miDirs()
  // Resolve socketPath (including relative MI_UI_SOCK) before leaving the caller's working directory.
  const socketPath = path.resolve(options?.socketPath ?? resolveUiSocketPath(dirs.data))
  // Move out of window 1's directory so the shared daemon never pins an arbitrary project path.
  try {
    process.chdir(os.homedir())
  } catch {}
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })

  const logFile = path.join(dirs.state, "ui.log")
  rotateLog(logFile)
  sweepStaleReloadFiles(dirs.state)
  const log = (message: string, extra?: unknown) => {
    try {
      appendFileSync(logFile, formatLogLine(message, extra))
    } catch {}
  }

  const runtimeFile = uiRuntimeFile(dirs.data)
  const lockFile = uiLockFile(socketPath)

  // Ensure the socket's parent directory is private (0700) and owned by us before creating lockfile or socket.
  try {
    ensureSocketDir(socketPath)
  } catch (error) {
    log(`ui daemon ${process.pid} exiting: ${error instanceof Error ? error.message : String(error)}`)
    throw error
  }

  // Serialize startup across concurrent `mi ui` launches and never unlink a live daemon's socket.
  let unlock: (() => void) | undefined
  const lockDeadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    unlock = acquireStartupLock(lockFile)
    if (unlock) break
    if (await probeUnixSocket(socketPath)) {
      log(`ui daemon ${process.pid} exiting: another daemon is already listening on ${socketPath}`)
      return
    }
    if (Date.now() >= lockDeadline) {
      log(`ui daemon ${process.pid} exiting: another daemon holds ${lockFile}`)
      return
    }
    await Bun.sleep(100)
  }

  let sharedHost: HostClient
  let mux: SharedHostMultiplexer
  let tui: typeof import("@mi-code/tui")
  let configPath: string
  let sharedConfig: ReturnType<typeof createConfigStore>
  const sharedClientCache = new MiClientSharedCache()
  const build = resolveBuildId(isBuilt, pkg.version)
  const windows = new Map<number, AttachedWindow>()
  let nextWindowId = 1
  let stopping = false
  let ownsSocket = false
  let draining = false
  let launcherPath: string | undefined
  let idleSince = Date.now()
  let server: ReturnType<typeof Bun.listen<WindowSocketState>> | undefined

  const unlinkSocketFiles = () => {
    if (!ownsSocket) return
    ownsSocket = false
    rmSync(socketPath, { force: true })
    try {
      const current = JSON.parse(readFileSync(runtimeFile, "utf8")) as UiRuntime
      if (current.pid === process.pid) rmSync(runtimeFile, { force: true })
    } catch {}
  }

  const stop = (why: string) => {
    if (stopping) return
    stopping = true
    log(`ui daemon stopping: ${why}`)
    try {
      server?.stop(true)
    } catch {}
    unlinkSocketFiles()
    sharedClientCache.dispose()
    mux?.close()
    process.exit(0)
  }

  const teardownWindow = (win: AttachedWindow) => {
    if (win.closed) return
    win.closed = true
    clearTimeout(win.handshakeTimer)
    win.handshakeTimer = undefined
    win.writer.close()
    const resume = win.pendingSuspend
    win.pendingSuspend = undefined
    resume?.()
    for (const resolve of win.pendingExecs.values()) resolve(1)
    win.pendingExecs.clear()
    for (const listener of [...win.signalListeners]) listener("SIGHUP")
    win.stdin?.end()
    if (!win.started) {
      windows.delete(win.id)
      idleSince = Date.now()
      if (draining && windows.size === 0) setTimeout(() => stop("all windows closed after upgrade"), 25)
    }
  }

  try {
    if (await probeUnixSocket(socketPath)) {
      log(`ui daemon ${process.pid} exiting: live daemon already listening on ${socketPath}`)
      return
    }

    const hostCommand = resolveHostCommand(isBuilt, runtimePath)

    // Extract embedded syntax grammars once for the entire daemon instead of per window.
    await ensureEmbeddedGrammars(isBuilt, dirs.cache, log)

    sharedHost = new HostClient({
      dirs,
      build,
      command: hostCommand,
      fallbackCommand: () => resolveFallbackHostCommand(isBuilt, runtimePath, launcherPath),
      log,
    })
    mux = new SharedHostMultiplexer(sharedHost)
    void sharedHost.connect().catch((error: unknown) => log("host connect failed", { error: errorDetail(error) }))

    tui = await import("@mi-code/tui")
    configPath = resolveConfigFile(dirs.config)
    sharedConfig = createConfigStore(configPath, log)

    const runWindow = async (win: AttachedWindow, hello: HelloPayload) => {
      try {
        // Reject mismatched binary builds cleanly so upgrades seamlessly take over.
        if (hello.protocol !== UI_PROTOCOL) {
          win.writer.enqueue(encodeJsonFrame(FRAME_FALLBACK, { reason: "protocol-mismatch" }))
          win.writer.end()
          return
        }
        const binaryMismatch =
          checkBinaryMismatch &&
          ((hello.runtimePath && hello.runtimePath !== runtimePath) ||
            (hello.runtimeStat && selfRuntimeStat && hello.runtimeStat !== selfRuntimeStat))
        if (binaryMismatch) {
          if (!draining) {
            draining = true
            log("ui daemon stepping aside: upgraded binary connected")
            if (ownsSocket) {
              try {
                server?.stop(false)
              } catch {}
              unlinkSocketFiles()
            }
          }
          win.writer.enqueue(encodeJsonFrame(FRAME_FALLBACK, { reason: "build-mismatch", respawn: true }))
          win.writer.end()
          return
        }
        if (hello.selfPath && hello.selfPath !== runtimePath) {
          launcherPath = hello.selfPath
        }

        let parsed: ReturnType<typeof parseCliArgs>
        try {
          parsed = parseCliArgs(hello.argv.slice(1))
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          win.writer.enqueue(encodeJsonFrame(FRAME_EXIT, { code: 2, stderr: `mi: ${msg}\nRun \`mi --help\` for usage.\n` } satisfies ExitPayload))
          win.writer.end()
          return
        }
        const { values, positionals } = parsed

        let explicitMode: Mode | undefined
        try {
          explicitMode = parseExplicitMode(values, hello.env)
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          win.writer.enqueue(encodeJsonFrame(FRAME_EXIT, { code: 2, stderr: `mi: ${msg}\n` } satisfies ExitPayload))
          win.writer.end()
          return
        }

        let directory: string
        try {
          const rawDir = positionals[0]
          const target = rawDir ? path.resolve(hello.cwd, rawDir) : path.resolve(hello.cwd)
          directory = resolveDirectory(target)
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          win.writer.enqueue(encodeJsonFrame(FRAME_EXIT, { code: 2, stderr: `mi: ${msg}\n` } satisfies ExitPayload))
          win.writer.end()
          return
        }

        const mode = resolveEffectiveMode(explicitMode, configPath)

        const stdin = Object.assign(new PassThrough(), {
          isTTY: hello.isTTY ?? true,
          setRawMode(_mode: boolean) {
            return stdin
          },
        })
        const stdout = Object.assign(
          new Writable({
            highWaterMark: 65536,
            write(chunk: Buffer | Uint8Array | string, _encoding, callback) {
              if (win.closed) {
                callback()
                return
              }
              const bytes =
                typeof chunk === "string"
                  ? Buffer.from(chunk, "utf8")
                  : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
              win.writer.enqueue(encodeFrame(FRAME_DATA, bytes), callback)
            },
          }),
          {
            isTTY: hello.isTTY ?? true,
            columns: Math.max(1, hello.cols || 80),
            rows: Math.max(1, hello.rows || 24),
          },
        )
        win.stdin = stdin
        win.stdout = stdout

        // Tell the thin client we accepted the window so it can enter raw mode now.
        win.writer.enqueue(encodeFrame(FRAME_READY))
        refreshDisplayEnv(hello.env)

        const { connection, dispose: disposeHostScope } = mux.createWindowConnection()
        const miClient = createHostClient({
          host: connection,
          directory,
          env: hello.env,
          mode,
          version: pkg.version,
          dataDir: dirs.data,
          shared: sharedClientCache,
          log,
        })

        let reload: { sessionID: string | undefined } | undefined
        let exitOutput: { stdout?: string; stderr?: string } = {}
        let signalCode: number | undefined

        const onSignal = (listener: (signal: string) => void) => {
          win.signalListeners.add(listener)
          return () => win.signalListeners.delete(listener)
        }
        const signalTrack = onSignal((sig) => {
          if (sig === "SIGINT") signalCode = 130
          else if (sig === "SIGHUP") signalCode = 129
          else if (sig === "SIGTERM") signalCode = 143
        })

        try {
          const exit = await Effect.runPromiseExit(
            tui
              .run({
                app: { name: "mi", version: pkg.version, channel: "latest" },
                cwd: directory,
                environment: hello.env,
                terminal: {
                  stdin: stdin as unknown as NodeJS.ReadStream,
                  stdout: stdout as unknown as NodeJS.WriteStream,
                  isTTY: hello.isTTY ?? true,
                  onResize: (listener) => {
                    win.resizeListeners.add(listener)
                    return () => win.resizeListeners.delete(listener)
                  },
                  onSignal,
                  suspend: () =>
                    new Promise<void>((resolve) => {
                      if (win.closed) return resolve()
                      const prev = win.pendingSuspend
                      win.pendingSuspend = () => {
                        prev?.()
                        resolve()
                      }
                      win.writer.enqueue(encodeFrame(FRAME_SUSPEND))
                    }),
                  openExternal: ({ command, argv, cwd }: { readonly command: string; readonly argv?: ReadonlyArray<string>; readonly cwd: string }) =>
                    new Promise<number>((resolve) => {
                      if (win.closed) return resolve(1)
                      const id = win.nextExecId++
                      win.pendingExecs.set(id, resolve)
                      win.writer.enqueue(encodeJsonFrame(FRAME_EXEC, { id, command, ...(argv ? { argv } : {}), cwd }))
                    }),
                  onExitOutput: (out) => {
                    exitOutput = out
                  },
                },
                client: miClient,
                local: true,
                config: sharedConfig,
                style: true,
                args: buildTuiArgs(values, mode),
                log: (level, message, tags) => log(`[tui:${win.id}:${level}] ${message}`, tags),
                reload: (sessionID) => (reload = { sessionID }),
              })
              .pipe(Effect.provide(createTuiGlobalLayer(dirs))),
          )

          let payload: ExitPayload
          if (signalCode !== undefined) {
            payload = { code: signalCode, ...exitOutput }
          } else if (exit._tag === "Failure") {
            const err = Cause.squash(exit.cause)
            log(`window ${win.id} failed`, { cause: Cause.pretty(exit.cause) })
            const message = err instanceof Error ? err.message : String(err)
            payload = { code: 1, stderr: `mi: ${message}\nSee ${logFile}\n` }
          } else if (reload) {
            const target = hello.selfPath || runtimePath
            const reloadArgv = [target, directory, "--mode", mode, ...(reload.sessionID ? ["--session", reload.sessionID] : [])]
            payload = { code: 0, reload: { argv: reloadArgv } }
          } else {
            payload = { code: 0, ...exitOutput }
          }

          if (!win.closed) {
            win.writer.enqueue(encodeJsonFrame(FRAME_EXIT, payload))
            win.writer.end()
          }
        } catch (error) {
          log(`window ${win.id} uncaught`, { error: errorDetail(error) })
          if (!win.closed) {
            const message = error instanceof Error ? error.message : String(error)
            win.writer.enqueue(encodeJsonFrame(FRAME_EXIT, { code: 1, stderr: `mi: ${message}\n` } satisfies ExitPayload))
            win.writer.end()
          }
        } finally {
          signalTrack()
          miClient.close?.()
          disposeHostScope()
          stdin.end()
          stdout.end()
          const resume = win.pendingSuspend
          win.pendingSuspend = undefined
          resume?.()
          for (const resolve of win.pendingExecs.values()) resolve(1)
          win.pendingExecs.clear()
          Bun.gc(false)
          tui.scheduleNativeHeapTrim(500)
        }
      } finally {
        windows.delete(win.id)
        idleSince = Date.now()
        if (draining && windows.size === 0) setTimeout(() => stop("all windows closed after upgrade"), 25)
      }
    }

    rmSync(socketPath, { force: true })

    // Restrict umask around bind to eliminate any bind-to-chmod TOCTOU window (even directly in /tmp).
    const prevUmask = process.umask(0o077)
    try {
      server = Bun.listen<WindowSocketState>({
        unix: socketPath,
        socket: {
          open(socket) {
            const id = nextWindowId++
            const win: AttachedWindow = {
              id,
              socket,
              decoder: new FrameDecoder(),
              writer: undefined as unknown as SocketFrameWriter,
              started: false,
              closed: false,
              resizeListeners: new Set(),
              signalListeners: new Set(),
              pendingExecs: new Map(),
              nextExecId: 1,
            }
            win.writer = new SocketFrameWriter(socket, {
              onOverflow: () => {
                log(`window ${win.id} evicted: outbound frame buffer overflow`)
                teardownWindow(win)
              },
            })
            win.handshakeTimer = setTimeout(() => {
              win.handshakeTimer = undefined
              if (win.started || win.closed) return
              log(`window ${win.id} handshake timeout`)
              teardownWindow(win)
              try {
                socket.end()
              } catch {}
            }, HANDSHAKE_TIMEOUT_MS)
            win.handshakeTimer.unref?.()
            socket.data = { window: win }
            windows.set(id, win)
            idleSince = Date.now()
          },
          drain(socket) {
            socket.data?.window?.writer.drain()
          },
          data(socket, chunk) {
            const win = socket.data?.window
            if (!win) return
            let frames
            try {
              frames = win.decoder.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))
            } catch (error) {
              log(`window ${win.id} bad frame`, { error: errorDetail(error) })
              socket.end()
              return
            }
            for (const frame of frames) {
              if (frame.type === FRAME_HELLO && !win.started) {
                clearTimeout(win.handshakeTimer)
                win.handshakeTimer = undefined
                let hello: HelloPayload
                try {
                  hello = JSON.parse(Buffer.from(frame.payload).toString("utf8")) as HelloPayload
                } catch (error) {
                  log(`window ${win.id} bad hello`, { error: errorDetail(error) })
                  socket.end()
                  return
                }
                win.started = true
                void runWindow(win, hello)
              } else if (frame.type === FRAME_DATA) {
                if (
                  win.stdin &&
                  !win.stdin.writableEnded &&
                  win.stdin.writableLength + frame.payload.byteLength <= MAX_STDIN_PENDING_BYTES
                ) {
                  win.stdin.write(frame.payload)
                }
              } else if (frame.type === FRAME_RESIZE) {
                const size = decodeResizePayload(frame.payload)
                if (size) {
                  if (win.stdout) {
                    win.stdout.columns = size.cols
                    win.stdout.rows = size.rows
                  }
                  for (const listener of [...win.resizeListeners]) listener(size.cols, size.rows)
                }
              } else if (frame.type === FRAME_SIGNAL) {
                const sig = Buffer.from(frame.payload).toString("utf8").trim()
                if (sig) {
                  for (const listener of [...win.signalListeners]) listener(sig)
                }
              } else if (frame.type === FRAME_RESUME) {
                const resume = win.pendingSuspend
                win.pendingSuspend = undefined
                resume?.()
              } else if (frame.type === FRAME_EXEC_DONE) {
                try {
                  const done = JSON.parse(Buffer.from(frame.payload).toString("utf8")) as ExecDonePayload
                  const resolve = win.pendingExecs.get(done.id)
                  if (resolve) {
                    win.pendingExecs.delete(done.id)
                    resolve(done.code)
                  }
                } catch {}
              }
            }
          },
          close(socket) {
            const win = socket.data?.window
            if (!win) return
            teardownWindow(win)
          },
          error(socket, error) {
            log("window socket error", { id: socket.data?.window?.id, error: String(error) })
          },
        },
      })
      ownsSocket = true
    } finally {
      process.umask(prevUmask)
    }

    try {
      chmodSync(socketPath, 0o600)
    } catch {}

    const runtime: UiRuntime = { protocol: UI_PROTOCOL, build, pid: process.pid, socket: socketPath, runtimePath }
    const tmpFile = `${runtimeFile}.${process.pid}.tmp`
    writeFileSync(tmpFile, JSON.stringify(runtime), { mode: 0o600 })
    renameSync(tmpFile, runtimeFile)
    log(`ui daemon ${process.pid} listening on ${socketPath}`)
  } finally {
    unlock()
  }

  const idleLimit = options?.idleMs ?? IDLE_MS
  setInterval(() => {
    if (windows.size > 0) idleSince = Date.now()
    else if (draining) stop("all windows closed after upgrade")
    else if (Date.now() - idleSince > idleLimit) stop("no window is connected")
  }, POLL_MS)

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => stop(signal))
  }
  process.on("uncaughtException", (error) => log("uncaught exception", { error: error.stack ?? String(error) }))
  process.on("unhandledRejection", (reason) => log("unhandled rejection", { error: reason instanceof Error ? reason.stack : String(reason) }))
}
