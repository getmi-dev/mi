// Shared stdio subprocess (line- or Content-Length-framed) and JSON-RPC 2.0 client over stdio.
// Used by Codex (`codex app-server`) and Copilot (`copilot --headless --stdio`).
import type { Subprocess } from "bun"

const STDERR_KEPT = 4_000
const EXIT_STDERR_LIMIT = 1_000
const EXIT_DRAIN_MS = 250
const MAX_LINE_BYTES = 16 * 1024 * 1024
const MAX_HEADER_BYTES = 64 * 1024
const CRLF_SEP = Buffer.from("\r\n\r\n")
const LF_SEP = Buffer.from("\n\n")

export type StdioFraming = "line" | "content-length"

function findHeaderSeparator(buffer: Buffer): { readonly index: number; readonly length: number } | undefined {
  const crlf = buffer.indexOf(CRLF_SEP)
  const lf = buffer.indexOf(LF_SEP)
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { index: crlf, length: 4 }
  if (lf >= 0) return { index: lf, length: 2 }
  return undefined
}

function parseContentLength(headerBlock: string): { readonly length?: number; readonly invalid?: string } {
  let length: number | undefined
  let invalid: string | undefined
  for (const rawLine of headerBlock.split(/\r?\n/)) {
    const colon = rawLine.indexOf(":")
    if (colon < 0) continue
    if (rawLine.slice(0, colon).trim().toLowerCase() !== "content-length") continue
    const value = rawLine.slice(colon + 1).trim()
    if (/^\d+$/.test(value)) {
      const parsed = Number.parseInt(value, 10)
      if (Number.isSafeInteger(parsed)) {
        length = parsed
        invalid = undefined
        continue
      }
    }
    invalid = value
  }
  return {
    ...(length !== undefined ? { length } : {}),
    ...(invalid !== undefined ? { invalid } : {}),
  }
}

export interface LineProcessOptions {
  readonly label: string
  readonly command: ReadonlyArray<string>
  readonly cwd: string
  readonly env?: Record<string, string>
  readonly onLine: (line: string) => void
  readonly onExit: (code: number | null, stderr: string) => void
  readonly log?: (message: string, extra?: unknown) => void
  /** Message framing mode (default `"line"`). */
  readonly framing?: StdioFraming
  /** Override maximum buffered line or frame size in bytes (default 16 MiB). */
  readonly maxLineBytes?: number
  /** Override grace period before SIGKILL on close (default 3000ms). */
  readonly killTimeoutMs?: number
}

/** A framed UTF-8 stdio subprocess with bounded stderr tail and graceful SIGTERM -> SIGKILL shutdown. */
export class LineProcess {
  private readonly proc: Subprocess<"pipe", "pipe", "pipe">
  private stderr = ""
  private exited = false
  private closePromise?: Promise<void>

  constructor(private readonly options: LineProcessOptions) {
    this.proc = Bun.spawn([...options.command], {
      cwd: options.cwd,
      env: options.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    const stdoutDone = options.framing === "content-length" ? this.readContentLength() : this.read()
    const stderrDone = this.readErrors()
    void this.proc.exited.then(async (code) => {
      this.exited = true
      let drainTimer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled([stdoutDone, stderrDone]),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, EXIT_DRAIN_MS)
        }),
      ])
      if (drainTimer) clearTimeout(drainTimer)
      options.onExit(code, this.stderr)
    })
  }

  get running() {
    return !this.exited
  }

  get stderrTail() {
    return this.stderr
  }

  writeLine(payload: string): boolean {
    return this.writeRaw(`${payload}\n`)
  }

  writeJson(message: unknown): boolean {
    if (this.options.framing !== "content-length") return this.writeLine(JSON.stringify(message))
    const body = Buffer.from(JSON.stringify(message), "utf8")
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8")
    return this.writeRaw(Buffer.concat([header, body]))
  }

  private writeRaw(data: string | Buffer): boolean {
    if (this.exited) return false
    try {
      this.proc.stdin.write(data)
      this.proc.stdin.flush()
      return true
    } catch (error) {
      if (!this.exited) {
        this.options.log?.(`${this.options.label} stdin write failed`, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return false
    }
  }

  close(): Promise<void> {
    if (this.exited) return Promise.resolve()
    if (this.closePromise) return this.closePromise
    this.closePromise = (async () => {
      try {
        this.proc.stdin.end()
      } catch {}
      this.proc.kill()
      const killed = setTimeout(() => {
        try {
          this.proc.kill("SIGKILL")
        } catch {}
      }, this.options.killTimeoutMs ?? 3_000)
      try {
        await this.proc.exited
      } finally {
        clearTimeout(killed)
      }
    })()
    return this.closePromise
  }

  private get maxBytes() {
    return this.options.maxLineBytes ?? MAX_LINE_BYTES
  }

  private async read() {
    const decoder = new TextDecoder()
    const limit = this.maxBytes
    let buffer = ""
    let dropping = false
    try {
      for await (const chunk of this.proc.stdout) {
        buffer += decoder.decode(chunk, { stream: true })
        let start = 0
        let newline: number
        while ((newline = buffer.indexOf("\n", start)) >= 0) {
          const rawLength = newline - start
          const line = buffer.slice(start, newline).replace(/\r$/, "").trim()
          start = newline + 1
          if (dropping) {
            dropping = false
            continue
          }
          if (rawLength > limit) {
            this.options.log?.(`${this.options.label} line exceeded size limit; dropping`, { bytes: rawLength })
            continue
          }
          if (line) this.options.onLine(line)
        }
        if (start > 0) buffer = buffer.slice(start)
        if (buffer.length > limit) {
          this.options.log?.(`${this.options.label} line exceeded size limit; dropping`, { bytes: buffer.length })
          buffer = ""
          dropping = true
        }
      }
      buffer += decoder.decode()
      if (!dropping && buffer.length <= limit) {
        const line = buffer.replace(/\r$/, "").trim()
        if (line) this.options.onLine(line)
      }
    } catch (error) {
      if (!this.exited) {
        this.options.log?.(`${this.options.label} stdout read failed`, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private async readContentLength() {
    const limit = this.maxBytes
    let buffer: Buffer = Buffer.alloc(0)
    let skipBytes = 0
    try {
      for await (const rawChunk of this.proc.stdout) {
        let chunk: Buffer = Buffer.from(rawChunk)
        if (skipBytes > 0) {
          if (chunk.length <= skipBytes) {
            skipBytes -= chunk.length
            continue
          }
          chunk = chunk.subarray(skipBytes)
          skipBytes = 0
        }
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])

        while (buffer.length > 0) {
          const sep = findHeaderSeparator(buffer)
          if (!sep) {
            if (buffer.length > MAX_HEADER_BYTES) {
              this.options.log?.(`${this.options.label} header exceeded size limit; dropping`, { bytes: buffer.length })
              buffer = Buffer.alloc(0)
            }
            break
          }

          const headerBlock = buffer.subarray(0, sep.index).toString("utf8")
          const bodyStart = sep.index + sep.length
          const parsedHeader = parseContentLength(headerBlock)
          if (parsedHeader.length === undefined) {
            this.options.log?.(`${this.options.label} sent header without valid Content-Length; skipping`, {
              header: headerBlock.slice(0, 200),
              ...(parsedHeader.invalid !== undefined ? { invalid: parsedHeader.invalid } : {}),
            })
            buffer = buffer.subarray(bodyStart)
            continue
          }

          const contentLength = parsedHeader.length
          if (contentLength > limit) {
            this.options.log?.(`${this.options.label} frame exceeded size limit; dropping`, { bytes: contentLength, limit })
            const available = buffer.length - bodyStart
            if (available >= contentLength) {
              buffer = buffer.subarray(bodyStart + contentLength)
            } else {
              skipBytes = contentLength - available
              buffer = Buffer.alloc(0)
            }
            continue
          }

          const bodyEnd = bodyStart + contentLength
          if (buffer.length < bodyEnd) break

          const payload = buffer.subarray(bodyStart, bodyEnd).toString("utf8")
          buffer = buffer.subarray(bodyEnd)
          this.options.onLine(payload)
        }

        if (buffer.length === 0) {
          buffer = Buffer.alloc(0)
        } else if (buffer.byteOffset > 0 && buffer.buffer.byteLength > buffer.length * 2) {
          buffer = Buffer.from(buffer)
        }
      }
    } catch (error) {
      if (!this.exited) {
        this.options.log?.(`${this.options.label} stdout read failed`, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private async readErrors() {
    const decoder = new TextDecoder()
    try {
      for await (const chunk of this.proc.stderr) {
        this.stderr = (this.stderr + decoder.decode(chunk, { stream: true })).slice(-STDERR_KEPT)
      }
      const tail = decoder.decode()
      if (tail) this.stderr = (this.stderr + tail).slice(-STDERR_KEPT)
    } catch (error) {
      if (!this.exited) {
        this.options.log?.(`${this.options.label} stderr read failed`, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
}

export interface RpcError {
  readonly code?: number
  readonly message: string
  readonly data?: unknown
}

export class StdioRpcError extends Error {
  constructor(
    readonly method: string,
    readonly error: RpcError,
  ) {
    super(error.message)
  }
}

export interface StdioRpcOptions {
  readonly label?: string
  /** Message framing mode (default `"line"`). */
  readonly framing?: StdioFraming
  /** When true, stamps `"jsonrpc": "2.0"` on outbound messages (required by strict JSON-RPC 2.0 peers). */
  readonly jsonrpcVersion?: boolean
  readonly command: ReadonlyArray<string>
  readonly cwd: string
  readonly env?: Record<string, string>
  readonly onNotification: (method: string, params: unknown) => void
  /** Answers a request from the server; a throw answers with an error. */
  readonly onRequest: (method: string, params: unknown) => Promise<unknown>
  readonly onExit: (code: number | null, stderr: string) => void
  readonly log?: (message: string, extra?: unknown) => void
  readonly maxLineBytes?: number
  readonly killTimeoutMs?: number
}

interface PendingRequest {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly cleanup: () => void
}

export class StdioRpc {
  private readonly proc: LineProcess
  private readonly label: string
  private sequence = 0
  private readonly pending = new Map<number, PendingRequest>()

  constructor(private readonly options: StdioRpcOptions) {
    this.label = options.label ?? "RPC"
    this.proc = new LineProcess({
      label: this.label.toLowerCase(),
      command: options.command,
      cwd: options.cwd,
      ...(options.env ? { env: options.env } : {}),
      ...(options.framing ? { framing: options.framing } : {}),
      onLine: (line) => this.receive(line),
      onExit: (code, stderr) => {
        const tail = stderr.trim().slice(-EXIT_STDERR_LIMIT)
        const codePart = code !== null ? ` (code ${code})` : ""
        const message = tail ? `${this.label} exited${codePart}: ${tail}` : `${this.label} exited${codePart}`
        for (const { method, reject, cleanup } of this.pending.values()) {
          cleanup()
          reject(new StdioRpcError(method, { message }))
        }
        this.pending.clear()
        options.onExit(code, stderr)
      },
      ...(options.log ? { log: options.log } : {}),
      ...(options.maxLineBytes !== undefined ? { maxLineBytes: options.maxLineBytes } : {}),
      ...(options.killTimeoutMs !== undefined ? { killTimeoutMs: options.killTimeoutMs } : {}),
    })
  }

  get running() {
    return this.proc.running
  }

  get stderrTail() {
    return this.proc.stderrTail
  }

  request<T>(method: string, params?: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    if (!this.proc.running) return Promise.reject(new StdioRpcError(method, { message: `${this.label} is not running` }))
    if (signal?.aborted) return Promise.reject(new StdioRpcError(method, { message: `${this.label} request aborted: ${method}` }))
    const id = ++this.sequence
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs !== undefined
          ? setTimeout(() => {
              if (!this.pending.delete(id)) return
              cleanup()
              reject(new StdioRpcError(method, { message: `${this.label} request timed out: ${method} (${timeoutMs}ms)` }))
            }, timeoutMs)
          : undefined
      const onAbort = signal
        ? () => {
            if (!this.pending.delete(id)) return
            cleanup()
            reject(new StdioRpcError(method, { message: `${this.label} request aborted: ${method}` }))
          }
        : undefined
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        if (onAbort) signal?.removeEventListener("abort", onAbort)
      }
      if (onAbort) signal?.addEventListener("abort", onAbort, { once: true })
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, cleanup })
      const frame = this.options.jsonrpcVersion
        ? { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }
        : { id, method, params }
      if (!this.proc.writeJson(frame)) {
        if (this.pending.delete(id)) {
          cleanup()
          reject(new StdioRpcError(method, { message: `Failed to write to ${this.label}` }))
        }
      }
    })
  }

  notify(method: string, params?: unknown) {
    const frame = this.options.jsonrpcVersion
      ? { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }
      : { method, ...(params === undefined ? {} : { params }) }
    this.proc.writeJson(frame)
  }

  close() {
    return this.proc.close()
  }

  private receive(line: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.options.log?.(`${this.label.toLowerCase()} sent a line that isn't JSON`, { line: line.slice(0, 200) })
      return
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.options.log?.(`${this.label.toLowerCase()} sent a non-object JSON message`, { line: line.slice(0, 200) })
      return
    }
    const message = parsed as { id?: number | string | null; method?: string; params?: unknown; result?: unknown; error?: RpcError }
    if (typeof message.method === "string" && message.id !== undefined && message.id !== null) {
      const id = message.id
      const method = message.method
      Promise.resolve()
        .then(() => this.options.onRequest(method, message.params))
        .then(
          (result) =>
            this.proc.writeJson(
              this.options.jsonrpcVersion
                ? { jsonrpc: "2.0", id, result: result ?? {} }
                : { id, result: result ?? {} },
            ),
          (error: unknown) =>
            this.proc.writeJson(
              this.options.jsonrpcVersion
                ? { jsonrpc: "2.0", id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }
                : { id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } },
            ),
        )
      return
    }
    if (typeof message.method === "string") {
      try {
        this.options.onNotification(message.method, message.params)
      } catch (error) {
        this.options.log?.(`${this.label.toLowerCase()} notification handler failed`, {
          method: message.method,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }
    const pending = typeof message.id === "number" ? this.pending.get(message.id) : undefined
    if (!pending) return
    this.pending.delete(message.id as number)
    pending.cleanup()
    if (message.error) {
      const errorData: RpcError =
        typeof message.error === "object" && typeof message.error.message === "string"
          ? message.error
          : { message: String(message.error) }
      pending.reject(new StdioRpcError(pending.method, errorData))
    } else {
      pending.resolve(message.result)
    }
  }
}
