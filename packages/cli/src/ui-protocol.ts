import { createHash } from "node:crypto"
import { statSync } from "node:fs"
import path from "node:path"

// Binary framing protocol between the thin native `mi` client and the shared `mi ui` daemon.
// Frame wire format: [u8 type][u32be payloadLength][payload bytes].

export const UI_PROTOCOL = 1

export const FRAME_DATA = 0x01
export const FRAME_RESIZE = 0x02
export const FRAME_SIGNAL = 0x03
export const FRAME_HELLO = 0x04
export const FRAME_EXIT = 0x05
export const FRAME_EXEC = 0x06
export const FRAME_EXEC_DONE = 0x07
export const FRAME_FALLBACK = 0x08
export const FRAME_READY = 0x09
export const FRAME_SUSPEND = 0x0a
export const FRAME_RESUME = 0x0b

export const MAX_FRAME_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_PENDING_BYTES = 16 * 1024 * 1024

export interface HelloPayload {
  readonly protocol: number
  readonly runtimePath?: string
  readonly runtimeStat?: string
  readonly selfPath?: string
  readonly cwd: string
  readonly argv: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string>>
  readonly cols: number
  readonly rows: number
  readonly isTTY?: boolean
}

export interface ExitPayload {
  readonly code: number
  readonly reload?: { readonly argv: ReadonlyArray<string> }
  readonly stdout?: string
  readonly stderr?: string
}

export interface ExecPayload {
  readonly id: number
  readonly command: string
  readonly argv?: ReadonlyArray<string>
  readonly cwd: string
}

export interface ExecDonePayload {
  readonly id: number
  readonly code: number
}

export interface FallbackPayload {
  readonly reason: string
  readonly respawn?: boolean
}

export interface UiRuntime {
  readonly protocol: number
  readonly build: string
  readonly pid: number
  readonly socket: string
  readonly runtimePath: string
}

export interface DecodedFrame {
  readonly type: number
  readonly payload: Uint8Array
}

export function encodeFrame(type: number, payload?: Uint8Array | string): Uint8Array {
  const body =
    payload === undefined
      ? new Uint8Array(0)
      : typeof payload === "string"
        ? Buffer.from(payload, "utf8")
        : payload
  const out = new Uint8Array(5 + body.byteLength)
  out[0] = type & 0xff
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint32(1, body.byteLength, false)
  if (body.byteLength > 0) out.set(body, 5)
  return out
}

export function encodeJsonFrame(type: number, value: unknown): Uint8Array {
  return encodeFrame(type, JSON.stringify(value))
}

export function encodeResizeFrame(cols: number, rows: number): Uint8Array {
  const buf = new Uint8Array(4)
  const view = new DataView(buf.buffer)
  view.setUint16(0, Math.max(1, Math.min(65535, cols)), false)
  view.setUint16(2, Math.max(1, Math.min(65535, rows)), false)
  return encodeFrame(FRAME_RESIZE, buf)
}

export function decodeResizePayload(payload: Uint8Array): { cols: number; rows: number } | undefined {
  if (payload.byteLength < 4) return undefined
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  return { cols: Math.max(1, view.getUint16(0, false)), rows: Math.max(1, view.getUint16(2, false)) }
}

/** Incremental streaming decoder for framed Unix socket chunks. */
export class FrameDecoder {
  private buf = new Uint8Array(0)

  push(chunk: Uint8Array): DecodedFrame[] {
    if (chunk.byteLength === 0) return []
    if (this.buf.byteLength === 0) {
      this.buf = chunk.slice()
    } else {
      const merged = new Uint8Array(this.buf.byteLength + chunk.byteLength)
      merged.set(this.buf, 0)
      merged.set(chunk, this.buf.byteLength)
      this.buf = merged
    }

    const frames: DecodedFrame[] = []
    let offset = 0
    while (this.buf.byteLength - offset >= 5) {
      const type = this.buf[offset]!
      const view = new DataView(this.buf.buffer, this.buf.byteOffset + offset, 5)
      const len = view.getUint32(1, false)
      if (len > MAX_FRAME_BYTES) {
        throw new Error(`UI frame exceeds maximum size (${len} bytes)`)
      }
      if (this.buf.byteLength - offset < 5 + len) break
      const payload = this.buf.slice(offset + 5, offset + 5 + len)
      frames.push({ type, payload })
      offset += 5 + len
    }
    if (offset > 0) {
      this.buf = offset === this.buf.byteLength ? new Uint8Array(0) : this.buf.slice(offset)
    }
    return frames
  }
}

export interface RawSocketSink {
  write(data: Uint8Array): number
  end(): void
}

interface QueuedFrame {
  data: Uint8Array
  onFlushed?: () => void
}

export interface SocketFrameWriterOptions {
  readonly maxPendingBytes?: number
  readonly onOverflow?: () => void
}

/**
 * Lossless non-blocking frame writer for Bun `Socket`s.
 *
 * Bun's `socket.write()` returns how many bytes the kernel accepted without buffering
 * unwritten tails. Dropping even one byte corrupts the binary frame boundaries forever,
 * so any remainder is queued in strict FIFO order and flushed on `drain()`.
 */
export class SocketFrameWriter {
  private readonly queue: QueuedFrame[] = []
  private readonly maxPendingBytes: number
  private readonly onOverflow: (() => void) | undefined
  private queuedBytes = 0
  private flushing = false
  private closed = false
  private endAfterDrain = false

  constructor(
    private readonly socket: RawSocketSink,
    options?: SocketFrameWriterOptions,
  ) {
    this.maxPendingBytes = options?.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES
    this.onOverflow = options?.onOverflow
  }

  get pendingFrames() {
    return this.queue.length
  }

  get pendingBytes() {
    return this.queuedBytes
  }

  enqueue(data: Uint8Array, onFlushed?: () => void) {
    if (this.closed) {
      onFlushed?.()
      return
    }
    if (this.queue.length === 0 && !this.flushing) {
      let written: number
      try {
        written = this.socket.write(data)
      } catch {
        this.close()
        onFlushed?.()
        return
      }
      if (written >= data.byteLength) {
        onFlushed?.()
        return
      }
      const remainder = written > 0 ? data.subarray(written) : data
      this.pushQueued(remainder, onFlushed)
      return
    }
    this.pushQueued(data, onFlushed)
  }

  private pushQueued(data: Uint8Array, onFlushed?: () => void) {
    if (this.queuedBytes + data.byteLength > this.maxPendingBytes) {
      this.close()
      onFlushed?.()
      try {
        this.socket.end()
      } catch {}
      this.onOverflow?.()
      return
    }
    this.queue.push({ data, onFlushed })
    this.queuedBytes += data.byteLength
  }

  drain() {
    if (this.flushing) return
    if (this.closed) {
      this.dropQueue()
      return
    }
    this.flushing = true
    try {
      while (this.queue.length > 0 && !this.closed) {
        const head = this.queue[0]!
        let written: number
        try {
          written = this.socket.write(head.data)
        } catch {
          this.closed = true
          this.dropQueue()
          return
        }
        if (written <= 0) return
        if (written < head.data.byteLength) {
          this.queuedBytes -= written
          head.data = head.data.subarray(written)
          return
        }
        this.queuedBytes -= head.data.byteLength
        this.queue.shift()
        head.onFlushed?.()
      }
      if (!this.closed && this.queue.length === 0 && this.endAfterDrain) {
        this.endAfterDrain = false
        try {
          this.socket.end()
        } catch {}
      }
    } finally {
      this.flushing = false
    }
  }

  end() {
    if (this.closed) return
    if (this.queue.length === 0 && !this.flushing) {
      try {
        this.socket.end()
      } catch {}
      return
    }
    this.endAfterDrain = true
  }

  close() {
    this.closed = true
    this.endAfterDrain = false
    this.dropQueue()
  }

  private dropQueue() {
    this.queuedBytes = 0
    if (this.queue.length === 0) return
    const pending = this.queue.splice(0)
    for (const item of pending) item.onFlushed?.()
  }
}

/**
 * Resolves the Unix domain socket path shared between the thin native `mi` client and `mi ui`.
 * Must stay byte-for-byte identical to the resolution logic in `mi-client.zig`.
 */
export function resolveUiSocketPath(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  uid: number = process.getuid?.() ?? 0,
): string {
  if (env.MI_UI_SOCK) return env.MI_UI_SOCK
  if (env.MI_HOME) {
    const candidate = path.join(dataDir, "ui.sock")
    if (Buffer.byteLength(candidate) < 100) return candidate
    const hash16 = createHash("sha256").update(dataDir).digest("hex").slice(0, 16)
    return `/tmp/mi-${uid}/ui-${hash16}.sock`
  }
  const xdg = env.XDG_RUNTIME_DIR
  if (xdg && xdg.startsWith("/")) {
    const trimmed = xdg.replace(/\/+$/, "")
    const candidate = `${trimmed}/mi/ui.sock`
    if (Buffer.byteLength(candidate) < 100) return candidate
  }
  return `/tmp/mi-${uid}/ui.sock`
}

/** Stable `<ino>:<size>:<mtimeSec>` identity for detecting in-place binary upgrades. */
export function runtimeStatId(runtimePath: string): string | undefined {
  try {
    const st = statSync(runtimePath, { bigint: true })
    return `${st.ino}:${st.size}:${st.mtimeNs / 1_000_000_000n}`
  } catch {
    return undefined
  }
}
