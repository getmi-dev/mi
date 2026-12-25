import { createData } from "@opencode/client/solid"
import { withMediaRefs, type LocationRef } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { createSimpleContext } from "./helper"
import { useClient } from "./client"
import { useConfig } from "../config"

export { locationKey } from "@opencode/client/solid"
export type { FormWithLocation } from "@opencode/client/solid"

export const { use: useData, provider: DataProvider, context: DataContext } = createSimpleContext({
  name: "Data",
  init: (props: { directory: string }) => {
    const client = useClient()
    const config = useConfig()
    const transcriptMedia = () => config.data.session?.imagePreview !== false
    const data = createData({
      // Only the transcript store reads stored media as `media:<hash>` refs; plugins and other callers keep inline bytes.
      api: () => withMediaRefs(client.api),
      event: client.event,
      connection: client.connection,
      directory: props.directory,
      // Live tool events carry screenshots as inline base64, which open tabs would otherwise hold for the whole run.
      // Read per event, so toggling previews applies to new results without a restart.
      omitToolFileData: () => !transcriptMedia(),
    })
    // Turning previews on brings back the screenshots dropped while they were off.
    createEffect(
      on(
        transcriptMedia,
        (preview) => {
          if (preview) void data.session.message.restoreFiles()
        },
        { defer: true },
      ),
    )
    // Mi scopes host/bridge transcript events to watched sessions, so sessions created outside
    // this window (subagents, other windows, CLI) emit `session.created` without their transcript
    // stream. Undo the optimistic `sync.complete` marks `@opencode/client` sets on `session.created`
    // so opening the session fetches its transcript and registers a bridge watch.
    onCleanup(
      client.event.on("session.created", (event) => {
        if (data.session.creating(event.data.sessionID)) return
        data.session.message.invalidate(event.data.sessionID)
        data.session.pending.invalidate(event.data.sessionID)
      }),
    )
    data satisfies Plugin.Context["data"]
    const [generatingTitles, setGeneratingTitles] = createStore<Record<string, boolean | undefined>>({})
    return {
      ...data,
      location: {
        ...data.location,
        async sync(ref?: LocationRef) {
          await data.location.syncInfo(ref)
          await Promise.all([data.location.sync(ref), data.location.config.sync(ref)])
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
                // The HTTP response can beat the renamed event. Keep pending until the new title is projected locally.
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
