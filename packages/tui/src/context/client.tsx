import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { onCleanup } from "solid-js"
import { createClientConnection, type MiClient, type MiEvent } from "../client"
import { createSimpleContext } from "./helper"
import { createMediaCache } from "../util/media"
import { useLog } from "./log"

type ManagedService = {
  reconnect: (signal: AbortSignal) => Promise<{ api: MiClient; url?: string; headers?: Record<string, string> }>
  restart: () => Promise<void>
}

export const {
  use: useClient,
  provider: ClientProvider,
  context: ClientContext,
} = createSimpleContext({
  name: "Client",
  init: (props: {
    api: MiClient
    url?: string
    headers?: Record<string, string>
    service?: ManagedService
    reconnectDelay?: number
  }) => {
    const log = useLog({ component: "client" })
    const service = props.service
    const events = createGlobalEmitter<Record<string, MiEvent>>()
    let api = props.api
    let url = props.url
    let headers = props.headers
    const media = createMediaCache(() => api)

    const connection = createClientConnection(api, {
      reconnectDelay: props.reconnectDelay,
      reconnect: service
        ? async (signal) => {
            const next = await service.reconnect(signal)
            api = next.api
            if (next.url) url = next.url
            headers = next.headers
            return api
          }
        : undefined,
      onEvent(event) {
        events.emit(event.type, event)
      },
      log,
    })

    onCleanup(() => {
      events.clear()
    })

    return {
      get api() {
        return api
      },
      get url() {
        return url
      },
      get headers() {
        return headers
      },
      event: {
        on: events.on as <E extends MiEvent = MiEvent>(type: string, handler: (event: E) => void) => () => void,
        listen: events.listen,
      },
      connection,
      media,
      restart: service?.restart,
    }
  },
})
