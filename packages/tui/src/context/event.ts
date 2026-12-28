import type { MiEvent } from "../client"
import { useClient } from "./client"

type EventMetadata = {
  directory: string | undefined
}

export function useEvent() {
  const client = useClient()

  function subscribe(handler: (event: MiEvent, metadata: EventMetadata) => void) {
    return client.event.listen(({ details }) => {
      if (details.type === "server.connected") return
      handler(details, { directory: details.location?.directory })
    })
  }

  function on<E extends MiEvent = MiEvent>(type: string, handler: (event: E, metadata: EventMetadata) => void) {
    return client.event.on<E>(type, (event) => {
      handler(event, { directory: event.location?.directory })
    })
  }

  return {
    subscribe,
    on,
  }
}
