// The `/api/event` server-sent event stream the TUI subscribes to.
import type { CoreEvent } from "@mi-code/core"

type BridgeEvent = CoreEvent

const encoder = new TextEncoder()
const KEEPALIVE = encoder.encode(": keepalive\n\n")
// The TUI drops a stream that stays silent too long; comments keep a quiet session connected.
const KEEPALIVE_MS = 10_000

export class EventHub {
  private readonly controllers = new Set<ReadableStreamDefaultController<Uint8Array>>()
  private readonly cleanups = new Map<ReadableStreamDefaultController<Uint8Array>, () => void>()
  private sequence = 0
  private keepalive: ReturnType<typeof setInterval> | undefined

  private enqueue(controller: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array) {
    try {
      controller.enqueue(chunk)
    } catch {
      this.remove(controller)
    }
  }

  private remove(controller: ReadableStreamDefaultController<Uint8Array>) {
    this.controllers.delete(controller)
    this.cleanups.get(controller)?.()
    this.cleanups.delete(controller)
    if (this.controllers.size === 0 && this.keepalive) {
      clearInterval(this.keepalive)
      this.keepalive = undefined
    }
  }

  private startKeepalive() {
    if (this.keepalive) return
    this.keepalive = setInterval(() => {
      for (const controller of [...this.controllers]) this.enqueue(controller, KEEPALIVE)
    }, KEEPALIVE_MS)
    this.keepalive.unref?.()
  }

  emit(event: BridgeEvent) {
    if (this.controllers.size === 0) return
    const now = Date.now()
    const chunk = encoder.encode(
      `data: ${JSON.stringify({ ...event, id: event.id ?? `evt_${now}_${++this.sequence}`, created: now })}\n\n`,
    )
    if (this.controllers.size === 1) {
      for (const controller of this.controllers) this.enqueue(controller, chunk)
      return
    }
    for (const controller of [...this.controllers]) this.enqueue(controller, chunk)
  }

  response(source?: Request | AbortSignal): Response {
    const signal = source instanceof Request ? source.signal : source
    let current: ReadableStreamDefaultController<Uint8Array> | undefined
    const onAbort = () => {
      if (!current) return
      const controller = current
      current = undefined
      this.remove(controller)
      try {
        controller.close()
      } catch {
        // Stream may already be closed or errored.
      }
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        start: (controller) => {
          if (signal?.aborted) {
            try {
              controller.close()
            } catch {}
            return
          }
          current = controller
          this.controllers.add(controller)
          if (signal) {
            signal.addEventListener("abort", onAbort, { once: true })
            this.cleanups.set(controller, () => signal.removeEventListener("abort", onAbort))
          }
          this.startKeepalive()
          this.enqueue(
            controller,
            encoder.encode(`data: ${JSON.stringify({ id: "evt_connected", type: "server.connected", data: {} })}\n\n`),
          )
        },
        cancel: () => {
          if (current) {
            const controller = current
            current = undefined
            this.remove(controller)
          }
        },
      }),
      { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
    )
  }

  close() {
    if (this.keepalive) {
      clearInterval(this.keepalive)
      this.keepalive = undefined
    }
    for (const cleanup of this.cleanups.values()) cleanup()
    this.cleanups.clear()
    for (const controller of [...this.controllers]) {
      try {
        controller.close()
      } catch {}
    }
    this.controllers.clear()
  }
}
