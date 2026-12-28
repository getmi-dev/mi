import { createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { createData, locationKey, type FormWithLocation, type LocationRef } from "../client"
import { createSimpleContext } from "./helper"
import { useClient } from "./client"
import { useConfig } from "../config"

export { locationKey, type FormWithLocation }

export const { use: useData, provider: DataProvider, context: DataContext } = createSimpleContext({
  name: "Data",
  init: (props: { directory: string }) => {
    const client = useClient()
    const config = useConfig()
    const transcriptMedia = () => config.data.session?.imagePreview !== false
    const data = createData({
      api: () => client.api,
      event: client.event,
      connection: client.connection,
      directory: props.directory,
      omitToolFileData: () => !transcriptMedia(),
    })

    createEffect(
      on(
        transcriptMedia,
        (preview) => {
          if (preview) void data.session.message.restoreFiles()
        },
        { defer: true },
      ),
    )

    // Mi scopes host transcript events to watched sessions, so sessions created outside this
    // window (subagents, other windows, CLI) emit `session.created` without their transcript stream.
    onCleanup(
      client.event.on("session.created", (event) => {
        if (data.session.creating(event.data.sessionID)) return
        data.session.message.invalidate(event.data.sessionID)
        data.session.pending.invalidate(event.data.sessionID)
      }),
    )

    const [generatingTitles, setGeneratingTitles] = createStore<Record<string, boolean | undefined>>({})
    return {
      ...data,
      location: {
        ...data.location,
        async sync(ref?: LocationRef) {
          await data.location.syncInfo(ref)
          await data.location.sync(ref)
        },
      },
      session: {
        ...data.session,
        title: {
          pending: (sessionID: string) => generatingTitles[sessionID] === true,
          async generate(sessionID: string) {
            if (generatingTitles[sessionID]) return
            setGeneratingTitles(sessionID, true)
            await client.api.session
              .update({ sessionID, title: "" })
              .then(() => {
                data.session.invalidate(sessionID)
                return data.session.sync(sessionID)
              })
              .finally(() => setGeneratingTitles(sessionID, undefined))
          },
        },
      },
    }
  },
})
