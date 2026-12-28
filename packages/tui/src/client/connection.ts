// Direct reactive connection wrapper around `MiClient.subscribe` with 10ms SolidJS batching (no SSE/HTTP).
import { batch, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import type { MiClient, MiEvent } from "./types"

export type ConnectionStatus = "connecting" | "connected" | "reconnecting"

type ConnectionHistoryEntry = {
  type: "client.connection"
  created: number
  data: { status: ConnectionStatus | "disconnected"; attempt: number; error?: string }
}

const HISTORY_LIMIT = 50

export interface ClientConnectionOptions {
  readonly onEvent: (event: MiEvent) => void
  readonly flushInterval?: number
  readonly reconnectDelay?: number
  readonly reconnect?: (signal: AbortSignal) => Promise<MiClient | undefined>
  readonly log?: {
    info?: (message: string, tags?: Record<string, unknown>) => void
    debug?: (message: string, tags?: Record<string, unknown>) => void
  }
}

export function createClientConnection(initialClient: MiClient, options: ClientConnectionOptions) {
  const [state, setState] = createStore<{ status: ConnectionStatus; attempt: number; error?: string }>({
    status: "connecting",
    attempt: 0,
  })
  const history: ConnectionHistoryEntry[] = []
  let client = initialClient
  let unsubscribe: (() => void) | undefined
  let pending: MiEvent[] = []
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectAbort: AbortController | undefined
  let started = false
  let connectedAt: number | undefined

  function record(status: ConnectionStatus | "disconnected", attempt: number, error?: string) {
    history.push({ type: "client.connection", created: Date.now(), data: { status, attempt, ...(error ? { error } : {}) } })
    if (history.length > HISTORY_LIMIT) history.shift()
  }

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
    if (pending.length === 0) return
    const events = pending
    pending = []
    batch(() => {
      for (const event of events) options.onEvent(event)
    })
  }

  function publish(event: MiEvent) {
    pending.push(event)
    if (flushTimer) return
    flushTimer = setTimeout(flush, options.flushInterval ?? 10)
  }

  function attach(target: MiClient, attempt: number) {
    unsubscribe?.()
    record(attempt === 0 ? "connecting" : "reconnecting", attempt)
    setState({ status: attempt === 0 ? "connecting" : "reconnecting", attempt, error: undefined })
    unsubscribe = target.subscribe((event) => {
      if (event.type === "server.connected") {
        connectedAt = Date.now()
        record("connected", attempt)
        batch(() => {
          options.onEvent(event)
          setState({ status: "connected", attempt: 0, error: undefined })
        })
        return
      } else if (event.type === "server.disconnected") {
        const reason = typeof event.data?.error === "string" ? event.data.error : "Disconnected"
        void handleDisconnect(reason, attempt)
        return
      }
      const durable = (event as { durable?: { aggregateID?: string; seq?: number } }).durable
      if (durable) {
        options.log?.debug?.("event", {
          type: event.type,
          aggregateID: durable.aggregateID,
          seq: durable.seq,
        })
      }
      publish(event)
    })
  }

  async function handleDisconnect(reason: string, prevAttempt: number) {
    if (!started) return
    const delay = options.reconnectDelay ?? 1000
    const nextAttempt =
      connectedAt !== undefined && Date.now() - connectedAt >= delay ? 1 : prevAttempt + 1
    connectedAt = undefined
    record("disconnected", nextAttempt, reason)
    setState({ status: "reconnecting", attempt: nextAttempt, error: reason })

    clearTimeout(reconnectTimer)
    reconnectAbort?.abort()

    let immediate = false
    if (options.reconnect) {
      const abort = new AbortController()
      reconnectAbort = abort
      try {
        const next = await options.reconnect(abort.signal)
        if (!started || abort.signal.aborted) return
        if (next) {
          client = next
          if (nextAttempt === 1) immediate = true
        }
      } catch (error) {
        if (!started || abort.signal.aborted) return
        options.log?.info?.("server resolution failed", {
          attempt: nextAttempt,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    if (!started) return
    if (immediate) {
      attach(client, nextAttempt)
      return
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (!started) return
      attach(client, nextAttempt)
    }, delay)
  }

  function start() {
    if (started) return
    started = true
    attach(client, 0)
  }

  function stop() {
    started = false
    clearTimeout(flushTimer)
    flushTimer = undefined
    clearTimeout(reconnectTimer)
    reconnectTimer = undefined
    reconnectAbort?.abort()
    reconnectAbort = undefined
    pending = []
    unsubscribe?.()
    unsubscribe = undefined
  }

  function reconnect() {
    if (!started) return
    void handleDisconnect("Reconnecting", state.attempt)
  }

  onCleanup(stop)
  start()

  return {
    status: () => state.status,
    attempt: () => state.attempt,
    error: () => state.error,
    start,
    stop,
    reconnect,
    notifyForeground() {},
    internal: {
      history: () => [...history],
    },
  }
}
