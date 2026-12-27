import { CliRenderEvents, resolveImageRenderProtocol, type TimerHandle } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createContext, createSignal, onCleanup, Show, useContext, type JSX } from "solid-js"
import type { MediaItem } from "../component/media/model"
import { MediaViewer } from "../component/media/viewer"

export type MediaViewerRequest = Readonly<{ items: readonly MediaItem[]; index: number }>

/** The viewer draws below dialogs (3000). */
export const MEDIA_VIEWER_Z_INDEX = 2500

const MediaContext = createContext<ReturnType<typeof init>>()

function init() {
  const renderer = useRenderer()
  const [viewer, setViewer] = createSignal<MediaViewerRequest>()
  const [linkOpener, setLinkOpener] = createSignal<(href: string) => boolean>()
  const read = () => {
    const resolution = renderer.resolution
    const protocol = resolveImageRenderProtocol("auto", renderer.capabilities, resolution !== null)
    const cellWidth =
      resolution && resolution.width > 0 && resolution.height > 0 ? resolution.width / renderer.width : 0
    return { protocol, cellWidth, cellAspect: cellWidth ? resolution!.height / renderer.height / cellWidth : 2 }
  }
  const [terminal, setTerminal] = createSignal(read(), {
    equals: (a, b) => a.protocol === b.protocol && a.cellAspect === b.cellAspect && a.cellWidth === b.cellWidth,
  })
  // OpenTUI learns the pixel resolution after startup and after every resize, without an event. Some terminals never
  // report it, so stop asking 10 seconds after startup or a resize.
  let poll: TimerHandle | undefined
  let polls = 0
  const stop = () => {
    if (poll) renderer.clock.clearTimeout(poll)
    poll = undefined
  }
  const update = () => {
    stop()
    setTerminal(read())
    if (renderer.resolution || polls++ >= 40) return
    poll = renderer.clock.setTimeout(update, 250)
  }
  const restart = () => {
    polls = 0
    update()
  }
  restart()
  renderer.on(CliRenderEvents.CAPABILITIES, restart)
  renderer.on(CliRenderEvents.RESIZE, restart)
  onCleanup(() => {
    renderer.off(CliRenderEvents.CAPABILITIES, restart)
    renderer.off(CliRenderEvents.RESIZE, restart)
    stop()
  })

  // Kitty frames pass through temporary files instead of base64 in the output. OpenTUI keeps sending them inline
  // until a probe shows the terminal reads the files, and always in a remote session or a multiplexer.
  const transport = renderer.kittyImageTransport
  renderer.kittyImageTransport = "file"
  onCleanup(() => (renderer.kittyImageTransport = transport))

  return {
    protocol: () => terminal().protocol,
    /** How many times taller than wide a cell is; twice as tall without a known pixel resolution. */
    cellAspect: () => terminal().cellAspect,
    /** Terminal pixels across a cell. Blocks draw two per cell; a pixel protocol without a resolution guesses 10. */
    cellPixels: () => (terminal().protocol === "blocks" ? 2 : terminal().cellWidth || 10),
    viewer,
    /** Opens the viewer over an image gallery at `index`. */
    openViewer(items: readonly MediaItem[], index: number) {
      setViewer({ items, index })
    },
    closeViewer: () => setViewer(undefined),
    /**
     * Opens a clicked link's file in the viewer when the shown session has it as media, so a local image link
     * expands instead of going to the browser. The session sets the opener while it is shown.
     */
    openLink: (href: string) => linkOpener()?.(href) ?? false,
    setLinkOpener: (opener: ((href: string) => boolean) | undefined) => setLinkOpener(() => opener),
  }
}

/** Media coordination for the app. */
export function MediaProvider(props: { children: JSX.Element }) {
  return <MediaContext.Provider value={init()}>{props.children}</MediaContext.Provider>
}

export function useMedia() {
  const value = useContext(MediaContext)
  if (!value) throw new Error("MediaProvider is missing")
  return value
}

/** Renders the image viewer. Mount it once, inside the dialog provider and above the routes. */
export function MediaHost() {
  const media = useMedia()
  return (
    <Show when={media.viewer()} keyed>
      {(request) => <MediaViewer request={request} />}
    </Show>
  )
}
