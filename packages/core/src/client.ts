// A Mi window's connection to the host: attaches to the running one, or launches it detached. Reconnects (and
// relaunches) when the connection drops, so a host that crashed comes back on the next request.
import { spawn } from "node:child_process"
import { accessSync, closeSync, constants, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Dirs } from "./dirs"
import { PROTOCOL, readRuntime, shouldRetireHost, type HostRuntime, type Reply } from "./protocol"
import type { HostEvent } from "./core"
import type { Method, Params, Result } from "./methods"

export interface HostCommand {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly env?: Record<string, string>
}

export interface HostClientOptions {
  readonly dirs: Dirs
  /** This Mi's build: a host of an older build is replaced once it is idle. */
  readonly build: string
  /** How to start the host: `mi host`, or bun with host.ts from the repository. */
  readonly command: HostCommand
  /** Fallback command when `command` is missing on disk (e.g. Homebrew deleted an old Cellar version). */
  readonly fallbackCommand?: () => HostCommand | undefined
  /** Backoff delays (ms) between automatic reconnect retries after a dropped host socket. */
  readonly reconnectDelaysMs?: ReadonlyArray<number>
  readonly log?: (message: string, extra?: unknown) => void
}

/** What a window uses of its host connection; tests serve it from a core in-process. */
export type HostConnection = Pick<HostClient, "call" | "onEvents" | "onReconnect"> & Partial<Pick<HostClient, "watch">>

export class HostError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404,
    readonly tag?: string,
  ) {
    super(message)
  }
}

const READY_TIMEOUT_MS = 20_000
const RECONNECT_BACKOFF_MS = [100, 200, 300] as const
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export class HostClient {
  private socket: WebSocket | undefined
  private connecting: Promise<WebSocket> | undefined
  private sequence = 0
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; socket: WebSocket }>()
  private readonly listeners = new Set<(events: ReadonlyArray<HostEvent>) => void>()
  private readonly reconnectListeners = new Set<() => void>()
  private closed = false
  /** Whether a host answered before: a later connection may have missed events. */
  private everConnected = false
  private watchedSessions: ReadonlyArray<string> | undefined

  constructor(private readonly options: HostClientOptions) {}

  /** Connects now (launching the host if needed). Requests connect on their own too. */
  async connect() {
    await this.ensure()
  }

  onEvents(listener: (events: ReadonlyArray<HostEvent>) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Called after the connection came back, when events may have been missed. */
  onReconnect(listener: () => void) {
    this.reconnectListeners.add(listener)
    return () => this.reconnectListeners.delete(listener)
  }

  async call<M extends Method>(method: M, ...params: Params<M> extends undefined ? [] : [Params<M>]): Promise<Result<M>> {
    const socket = await this.ensure()
    const id = ++this.sequence
    return new Promise<Result<M>>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, socket })
      socket.send(JSON.stringify({ id, method, params: params[0] ?? {} }))
    })
  }

  /** Tells the host which sessions this window wants transcript/streaming events for. */
  watch(sessions: ReadonlyArray<string>) {
    this.watchedSessions = sessions
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ id: 0, method: "client.watch", params: { sessions } }))
    }
  }

  close() {
    this.closed = true
    this.socket?.close()
  }

  private ensure(): Promise<WebSocket> {
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket)
    this.connecting ??= this.open().finally(() => (this.connecting = undefined))
    return this.connecting
  }

  private async open(): Promise<WebSocket> {
    const deadline = Date.now() + READY_TIMEOUT_MS
    const wasConnected = this.everConnected
    for (;;) {
      const runtime = readRuntime(this.options.dirs.data)
      const socket = runtime && alive(runtime.pid) ? await this.attach(runtime).catch(() => undefined) : undefined
      if (socket && runtime) {
        if (await this.replaceStale(runtime, socket)) continue
        this.adopt(socket)
        if (wasConnected) for (const listener of this.reconnectListeners) listener()
        return socket
      }
      // No host, or one that doesn't answer (its pid may belong to another process now): launch ours.
      mkdirSync(this.options.dirs.data, { recursive: true })
      const unlock = lock(path.join(this.options.dirs.data, "host.launching"))
      if (unlock) {
        let launched = false
        try {
          if (readRuntime(this.options.dirs.data)?.pid === runtime?.pid) rmSync(path.join(this.options.dirs.data, "host.json"), { force: true })
          launched = await this.launch(deadline)
        } finally {
          unlock()
        }
        // Attach right away once the new host writes host.json, avoiding a window where it sits idle with 0 clients.
        if (launched) continue
      }
      if (Date.now() > deadline) throw new Error(`Mi's host did not start. See ${path.join(this.options.dirs.state, "host.log")}`)
      await sleep(150)
    }
  }

  /** A host of an older build is asked to stop when idle; returns whether to look for a new one. */
  private async replaceStale(runtime: HostRuntime, socket: WebSocket) {
    if (runtime.build === this.options.build && runtime.protocol === PROTOCOL) return false
    if (!shouldRetireHost(runtime.build, this.options.build, runtime.protocol, PROTOCOL) || !this.resolveLaunchCommand()) {
      this.options.log?.("using a host of another build", { host: runtime.build, mi: this.options.build })
      return false
    }
    const reply = await this.request<{ stopping: boolean }>(socket, "host.retire", {
      build: this.options.build,
      protocol: PROTOCOL,
    }).catch(() => ({ stopping: false }))
    if (!reply.stopping) {
      this.options.log?.("using a host of another build while it serves other windows or runs sessions", { host: runtime.build, mi: this.options.build })
      return false
    }
    socket.close()
    // Wait for it to go before launching ours.
    for (let attempt = 0; attempt < 50 && alive(runtime.pid); attempt++) await sleep(100)
    return true
  }

  /** One request on a socket that isn't the client's yet. */
  private request<T>(socket: WebSocket, method: string, params: unknown = {}): Promise<T> {
    const id = ++this.sequence
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, socket })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }

  /** Opens a socket to the host; requests go through it once `adopt`ed. */
  private attach(runtime: HostRuntime): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/?token=${runtime.token}`)
      socket.onopen = () => resolve(socket)
      socket.onerror = () => reject(new Error("Could not connect to Mi's host"))
      socket.onmessage = (message) => this.receive(String(message.data))
      socket.onclose = () => {
        // Requests sent on it never get an answer now.
        for (const [id, request] of this.pending)
          if (request.socket === socket) {
            this.pending.delete(id)
            request.reject(new Error("Lost the connection to Mi's host"))
          }
        if (this.socket !== socket) return
        this.socket = undefined
        if (!this.closed) void this.reconnect()
      }
    })
  }

  /** Reconnects after a dropped socket with bounded backoff so transient restart races recover cleanly. */
  private async reconnect() {
    const delays = this.options.reconnectDelaysMs ?? RECONNECT_BACKOFF_MS
    for (let attempt = 0; ; attempt++) {
      if (this.closed) return
      try {
        await this.ensure()
        return
      } catch (error) {
        if (this.closed) return
        const delay = delays[attempt]
        if (delay === undefined) {
          this.options.log?.("host reconnect failed", { attempts: attempt + 1, error: String(error) })
          return
        }
        this.options.log?.("host reconnect attempt failed; retrying", { attempt: attempt + 1, delayMs: delay, error: String(error) })
        await sleep(delay)
      }
    }
  }

  private adopt(socket: WebSocket) {
    this.socket = socket
    this.everConnected = true
    if (this.watchedSessions !== undefined && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ id: 0, method: "client.watch", params: { sessions: this.watchedSessions } }))
    }
  }

  private receive(data: string) {
    const message = JSON.parse(data) as Reply | { events: ReadonlyArray<HostEvent> }
    if ("events" in message) {
      for (const listener of this.listeners) listener(message.events)
      return
    }
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    if ("error" in message) pending.reject(new HostError(message.error.message, message.error.status, message.error.tag))
    else pending.resolve(message.result)
  }

  private resolveLaunchCommand(): { readonly command: HostCommand; readonly isFallback: boolean } | undefined {
    if (isExecutableCommand(this.options.command.command)) return { command: this.options.command, isFallback: false }
    const fallback = this.options.fallbackCommand?.()
    if (fallback && isExecutableCommand(fallback.command)) return { command: fallback, isFallback: true }
    return undefined
  }

  private async launch(deadline: number): Promise<boolean> {
    const { dirs } = this.options
    const selected = this.resolveLaunchCommand()
    if (!selected) {
      throw new Error(`Mi's host binary is no longer available (${this.options.command.command}). Restart Mi or run /reload.`)
    }
    if (selected.isFallback) {
      this.options.log?.("host binary missing; launching fallback host command", {
        missing: this.options.command.command,
        fallback: selected.command.command,
      })
    }
    const env: NodeJS.ProcessEnv = { ...process.env, ...selected.command.env }
    if (selected.isFallback) delete env.MI_BUILD
    else env.MI_BUILD = this.options.build
    mkdirSync(dirs.data, { recursive: true })
    mkdirSync(dirs.state, { recursive: true })
    const logFd = openSync(path.join(dirs.state, "host.log"), "a")
    let child
    try {
      // Detached: its own session, so closing this terminal doesn't stop it.
      // Start in the home directory so the shared host never pins an arbitrary project directory.
      child = spawn(selected.command.command, [...selected.command.args], {
        cwd: os.homedir(),
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env,
      })
    } finally {
      closeSync(logFd)
    }
    child.unref()
    let spawnError: Error | undefined
    let exited: number | null | undefined
    child.once("error", (error) => (spawnError = error))
    child.once("exit", (code) => (exited = code))
    while (Date.now() < deadline) {
      if (spawnError) throw new Error(`Failed to start Mi's host (${selected.command.command}): ${spawnError.message}`)
      const runtime = readRuntime(dirs.data)
      if (runtime?.pid === child.pid) return true
      if (exited !== undefined) throw new Error(`Mi's host exited during startup (code ${exited}). See ${path.join(dirs.state, "host.log")}`)
      await sleep(50)
    }
    return false
  }
}

function isExecutableCommand(command: string): boolean {
  if (!command) return false
  if (!command.includes("/")) return Boolean(Bun.which(command))
  try {
    accessSync(command, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Takes a lock file holding this pid; undefined while another live process holds it. */
function lock(file: string): (() => void) | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx", 0o600)
      try {
        writeFileSync(fd, String(process.pid))
      } finally {
        closeSync(fd)
      }
      return () => rmSync(file, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      let holder = Number.NaN
      let mtimeMs = 0
      try {
        holder = Number(readFileSync(file, "utf8").trim())
        mtimeMs = statSync(file).mtimeMs
      } catch {}
      if (holder > 0 && holder !== process.pid && alive(holder)) return undefined
      if ((!Number.isFinite(holder) || holder <= 0) && mtimeMs > 0 && Date.now() - mtimeMs < 2_000) return undefined
      rmSync(file, { force: true })
    }
  }
  return undefined
}
