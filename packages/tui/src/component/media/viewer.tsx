import {
  CliRenderEvents,
  RGBA,
  TextAttributes,
  type BoxRenderable,
  type MouseEvent,
  type Renderable,
  type TimerHandle,
} from "@opentui/core"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { Keymap } from "../../context/keymap"
import { MEDIA_VIEWER_Z_INDEX, useMedia, type MediaViewerRequest } from "../../context/media"
import { useTuiTerminalEnvironment } from "../../context/runtime"
import { useTheme } from "../../context/theme"
import { useDialog } from "../../ui/dialog"
import { usePathActions } from "../../ui/working-directory-actions"
import { Locale } from "../../util/locale"
import path from "node:path"
import { mediaName, mediaPath, type MediaItem } from "./model"
import { createImageSource } from "./source"
import { createMediaClick, TileImage } from "./tile"
import { actualZoom, fillZoom, initialView, layoutView, panBy, zoomAt, type Size, type ZoomView } from "./zoom"

const CARD_HEIGHT = 4
const CARD_GAP = 2
/** How long a message such as "Zoom 150%" stays on the picture. */
const OSD_MS = 1_200
const KEYS = [
  {
    title: "Navigate",
    keys: [
      ["← →", "Previous or next"],
      ["esc", "Close"],
    ],
  },
  {
    title: "View",
    keys: [
      ["+ -", "Zoom"],
      ["f", "Fit, fill, actual size"],
      ["r", "Reset zoom"],
      ["⇧← ⇧→", "Pan a zoomed picture"],
      ["drag", "Pan a zoomed picture"],
      ["i", "Details"],
      ["c", "Copy path"],
      ["?", "Keys"],
    ],
  },
]

/** The fullscreen viewer over an image gallery, shown while `useMedia().viewer()` holds a request. */
export function MediaViewer(props: { request: MediaViewerRequest }) {
  const media = useMedia()
  const dialog = useDialog()
  const keymap = Keymap.use()
  const renderer = useRenderer()
  const dimensions = useTerminalDimensions()
  const theme = useTheme()
  const closeClick = createMediaClick(media.closeViewer)
  // The name opens a menu to copy the file's path, and to open its folder when the file is on this machine.
  const localServer = useTuiTerminalEnvironment().localServer === true
  const fileActions = usePathActions({
    title: () => mediaName(current()),
    path: () => mediaPath(current()),
    folder: () => {
      const file = mediaPath(current())
      return file && (current().path || localServer) ? path.dirname(file) : undefined
    },
  })
  const nameClick = createMediaClick(fileActions.onMouseUp)
  const items = props.request.items

  const [index, setIndex] = createSignal(props.request.index)
  const [image, setImage] = createSignal<Size>()
  // A failure is its title and explanation lines.
  const [error, setError] = createSignal<string[]>()
  const [view, setView] = createSignal<ZoomView>()
  const [stage, setStage] = createSignal<Size>({ width: 0, height: 0 })
  const [info, setInfo] = createSignal(false)
  const [keys, setKeys] = createSignal(false)
  const [keyListHeight, setKeyListHeight] = createSignal(0)
  const [keyScroll, setKeyScroll] = createSignal(0)
  // The rows of the keys list that a short terminal cuts off: the panel fits the terminal less a row above and below,
  // and has a border and, when roomy, a padding row. Read against it, so a taller terminal shows more.
  const keyOverflow = () => Math.max(0, keyListHeight() - dimensions().height + 4 + (roomy() ? 1 : 0))
  const keyOffset = () => Math.min(keyScroll(), keyOverflow())
  const scrollKeys = (rows: number) => setKeyScroll(Math.max(0, Math.min(keyOverflow(), keyOffset() + rows)))

  const current = () => items[index()]!
  const failure = createMemo(() => error() ?? unsupported(current()))
  const geometry = createMemo(() => {
    const source = image()
    if (!source?.width || !source.height || stage().width < 1 || stage().height < 1) return undefined
    return { source, stage: stage(), cellAspect: media.cellAspect() }
  })
  const layout = createMemo(() => {
    const value = geometry()
    return value && layoutView(value, view() ?? initialView(value.source))
  })
  const zoomed = () => (layout()?.view.zoom ?? 1) > 1
  const percent = () => `${Math.round(layout()!.scale * media.cellPixels() * 100)}%`
  const roomy = () => dimensions().height >= 22

  // The viewer takes the keys: whatever takes focus while it is open, such as a dialog closing behind it giving focus
  // back to the prompt, is blurred and gets it back once the viewer closes.
  let focused = renderer.currentFocusedRenderable
  focused?.blur()
  const hold = (renderable: Renderable | null) => {
    if (!renderable || dialog.stack.length > 0) return
    focused = renderable
    renderable.blur()
  }
  renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, hold)
  onCleanup(() => {
    renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, hold)
    setTimeout(() => {
      if (!focused || focused.isDestroyed || dialog.stack.length > 0 || renderer.currentFocusedRenderable) return
      focused.focus()
    }, 1)
  })
  onCleanup(keymap.mode.push("modal"))

  const [osd, setOsd] = createSignal<string>()
  let osdTimer: TimerHandle | undefined
  function flash(message: string) {
    if (osdTimer) renderer.clock.clearTimeout(osdTimer)
    osdTimer = renderer.clock.setTimeout(() => setOsd(undefined), OSD_MS)
    setOsd(message)
  }
  onCleanup(() => osdTimer && renderer.clock.clearTimeout(osdTimer))

  function go(next: number) {
    const target = (next + items.length) % items.length
    if (target === index()) return
    batch(() => {
      setIndex(target)
      setImage(undefined)
      setError(undefined)
      setView(undefined)
    })
  }

  function zoom(next: (value: NonNullable<ReturnType<typeof geometry>>, view: ZoomView) => ZoomView, label?: string) {
    const value = geometry()
    if (!value) return
    setView(next(value, layout()!.view))
    flash(label ?? (zoomed() ? `Zoom ${percent()}` : "Fit"))
  }

  function arrow(dx: number, dy: number) {
    if (keys() && dy !== 0) return scrollKeys(dy)
    if (!zoomed()) return
    const area = stage()
    setView(
      panBy(geometry()!, layout()!.view, -dx * Math.ceil(area.width / 8), -dy * Math.ceil(area.height / 8)),
    )
  }

  // Another mode, such as a question form mounting behind the viewer, takes the keys.
  createEffect(
    on(
      keymap.mode.current,
      (mode) => {
        if (mode !== "modal") media.closeViewer()
      },
      { defer: true },
    ),
  )

  const command = (bind: string, title: string, run: () => void) => ({ bind, title, group: "Media", run })
  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: dialog.stack.length === 0,
    commands: [
      command("escape,q,ctrl+c", "Close keys, details or viewer", () => {
        if (keys() || info()) return batch(() => (setKeys(false), setInfo(false)))
        media.closeViewer()
      }),
      command("[,pageup", "Previous item", () => go(index() - 1)),
      command("],pagedown", "Next item", () => go(index() + 1)),
      command("left", "Previous item", () => go(index() - 1)),
      command("right", "Next item", () => go(index() + 1)),
      command("up", "Pan up", () => arrow(0, -1)),
      command("down", "Pan down", () => arrow(0, 1)),
      command("shift+left", "Pan left", () => arrow(-1, 0)),
      command("shift+right", "Pan right", () => arrow(1, 0)),
      command("shift+up", "Pan up", () => arrow(0, -1)),
      command("shift+down", "Pan down", () => arrow(0, 1)),
      command("+,=", "Zoom in", () => zoom((value, view) => zoomAt(value, view, 1.5))),
      command("-", "Zoom out", () => zoom((value, view) => zoomAt(value, view, 1 / 1.5))),
      command("r", "Reset zoom", () => zoom((value) => initialView(value.source), "Fit")),
      command("f", "Cycle fit, fill and actual size", () => {
        const value = geometry()
        if (!value) return
        const fill = fillZoom(value)
        const actual = actualZoom(value, media.cellPixels())
        const target = [fill, actual].sort((a, b) => a - b).find((target) => target > layout()!.view.zoom + 1e-3) ?? 1
        zoom((_, view) => ({ ...view, zoom: target }), target === 1 ? "Fit" : target === fill ? "Fill" : "Actual size")
      }),
      command("i", "Media details", () => setInfo((value) => !value)),
      command("c", "Copy path", () => (mediaPath(current()) ? fileActions.copy() : flash("No file to copy"))),
      command("?,shift+?,shift+/", "Keys", () => {
        setKeyScroll(0)
        setKeys((value) => !value)
      }),
    ],
  }))

  const filmstrip = () => items.length > 1 && dimensions().height >= 24
  // Cards share the width evenly, within bounds, and the window keeps the current item near its middle.
  const strip = createMemo(() => {
    const room = dimensions().width - 4 + CARD_GAP
    const width = Math.max(12, Math.min(18, Math.floor(room / items.length) - CARD_GAP))
    const count = Math.max(1, Math.min(items.length, Math.floor(room / (width + CARD_GAP))))
    const first = Math.max(0, Math.min(items.length - count, index() - Math.floor(count / 2)))
    return { width, items: items.slice(first, first + count) }
  })

  // OpenTUI reports the Kitty file transport's state without an event, and its probe or a fallback changes it, so read
  // it again every second while the details show.
  const [fileState, setFileState] = createSignal(renderer.kittyImageTransportStatus.fileState)
  createEffect(() => {
    if (!info()) return
    const read = () => setFileState(renderer.kittyImageTransportStatus.fileState)
    read()
    const timer = renderer.clock.setInterval(read, 1_000)
    onCleanup(() => renderer.clock.clearInterval(timer))
  })

  const infoRows = () => {
    const item = current()
    const area = layout()
    const bytes = item.path ? Bun.file(item.path).size : 0
    const rows = [
      ["Name", Locale.truncateMiddle(mediaName(item), 40)],
      ["Type", item.mime || item.kind],
      ["Resolution", image() ? `${image()!.width}×${image()!.height}` : "…"],
      bytes > 0 && ["Size", bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1e3)} KB`],
      [
        "Protocol",
        media.protocol() === "kitty"
          ? `kitty · ${fileState() === "ready" ? "file" : fileState() === "probing" ? "probing" : "raw"}`
          : media.protocol(),
      ],
      [
        "Zoom",
        area && zoomed()
          ? `${percent()} · ${area.crop.width}×${area.crop.height} at ${area.crop.left},${area.crop.top}`
          : "fit",
      ],
      mediaPath(item) && ["Path", Locale.truncateMiddle(mediaPath(item)!, 40)],
    ]
    return rows.filter((row): row is string[] => Array.isArray(row))
  }

  function ImageStage(stageProps: { item: MediaItem }) {
    const source = createImageSource(() => stageProps.item)
    createEffect(() => {
      if (source.failed()) setError(["Couldn't load this image"])
    })
    return (
      <image
        source={source.source()}
        fit="fit"
        crop={layout()?.crop}
        protocol="auto"
        width="100%"
        height="100%"
        onLoad={(loaded) => setImage({ width: loaded.width, height: loaded.height })}
        onError={source.onError}
      />
    )
  }

  let drag: { x: number; y: number; view?: ZoomView } | undefined

  return (
    <box
      id="media-viewer"
      position="absolute"
      left={0}
      top={0}
      width={dimensions().width}
      height={dimensions().height}
      zIndex={MEDIA_VIEWER_Z_INDEX}
      backgroundColor={opaque(theme.background.base)}
      flexDirection="column"
    >
      {/* The image preview dialog's header, whose esc ignores the release of a drag or selection over it. */}
      <box marginTop={roomy() ? 1 : 0} paddingX={2} flexDirection="row" justifyContent="space-between" gap={2}>
        <text
          attributes={fileActions.hovered() && mediaPath(current()) ? TextAttributes.UNDERLINE : TextAttributes.NONE}
          fg={theme.text.base}
          wrapMode="none"
          truncate
          flexShrink={1}
          selectable={false}
          onMouseOver={fileActions.onMouseOver}
          onMouseOut={fileActions.onMouseOut}
          {...nameClick}
        >
          {mediaName(current())}
        </text>
        <box flexDirection="row" gap={2} flexShrink={0}>
          <text fg={theme.text.muted} selectable={false}>
            {`${index() + 1} of ${items.length}`}
          </text>
          <text fg={theme.text.muted} selectable={false} {...closeClick}>
            esc
          </text>
        </box>
      </box>
      <box
        id="media-viewer-stage"
        flexGrow={1}
        minHeight={1}
        marginTop={roomy() ? 1 : 0}
        position="relative"
        onSizeChange={function (this: BoxRenderable) {
          setStage({ width: this.width, height: this.height })
        }}
        onMouseDown={(event: MouseEvent) => {
          if (event.button === 0)
            drag = { x: event.x, y: event.y, view: zoomed() ? layout()?.view : undefined }
        }}
        onMouseDrag={(event: MouseEvent) => {
          const value = geometry()
          if (!drag || !value) return
          if (drag.view) setView(panBy(value, drag.view, event.x - drag.x, event.y - drag.y))
        }}
        onMouseUp={() => {
          drag = undefined
        }}
        onMouseScroll={function (this: BoxRenderable, event: MouseEvent) {
          const direction = event.scroll?.direction
          if (!geometry() || (direction !== "up" && direction !== "down")) return
          event.stopPropagation()
          const point = { x: event.x - this.x, y: event.y - this.y }
          zoom((value, view) => zoomAt(value, view, direction === "up" ? 1.25 : 0.8, point))
        }}
      >
        <Show
          when={failure()}
          fallback={
            <Show when={current()} keyed>
              {(item) => <ImageStage item={item} />}
            </Show>
          }
        >
          {(value) => (
            <box width="100%" height="100%" alignItems="center" justifyContent="center" padding={1}>
              <box
                id="media-viewer-failure"
                maxWidth={64}
                border
                borderStyle="rounded"
                borderColor={theme.border.base}
                paddingX={2}
                paddingY={1}
                flexDirection="column"
                gap={1}
              >
                <For each={value()}>
                  {(line, index) => (
                    <text fg={index() === 0 ? theme.text.feedback.error.base : theme.text.muted} wrapMode="word">
                      {line}
                    </text>
                  )}
                </For>
              </box>
            </box>
          )}
        </Show>
        <Show when={osd()}>
          {(message) => (
            <box position="absolute" top={1} left={0} width="100%" zIndex={6} alignItems="center">
              <box id="media-viewer-osd" paddingX={2} backgroundColor={theme.background.raised.high}>
                <text fg={theme.text.base} wrapMode="none" selectable={false}>
                  {message()}
                </text>
              </box>
            </box>
          )}
        </Show>
        <Show when={info()}>
          <box
            id="media-viewer-info"
            position="absolute"
            top={0}
            right={2}
            zIndex={5}
            maxWidth={Math.max(4, stage().width - 4)}
            maxHeight={stage().height}
            overflow="hidden"
            border
            borderStyle="rounded"
            borderColor={theme.border.base}
            title=" Details "
            titleColor={theme.text.base}
            paddingX={1}
            flexDirection="column"
            backgroundColor={theme.background.raised.base}
          >
            <For each={infoRows()}>
              {(row) => (
                <text wrapMode="none" truncate flexShrink={0} selectable={false}>
                  <span style={{ fg: theme.text.muted }}>{row[0]!.padEnd(12)}</span>
                  <span style={{ fg: theme.text.base }}>{row[1]}</span>
                </text>
              )}
            </For>
          </box>
        </Show>
      </box>
      <box id="media-viewer-controls" flexShrink={0} paddingBottom={roomy() ? 1 : 0}>
        <Show when={filmstrip()}>
          <box
            id="media-viewer-filmstrip"
            height={CARD_HEIGHT + 1}
            marginTop={1}
            flexDirection="row"
            justifyContent="center"
            gap={CARD_GAP}
          >
            <For each={strip().items}>
              {(item) => (
                <Card
                  item={item}
                  width={strip().width}
                  current={items.indexOf(item) === index()}
                  onOpen={() => go(items.indexOf(item))}
                />
              )}
            </For>
          </box>
        </Show>
      </box>
      <Show when={keys()}>
        <box
          position="absolute"
          left={0}
          top={0}
          width="100%"
          height="100%"
          zIndex={10}
          alignItems="center"
          justifyContent="center"
        >
          <box
            id="media-viewer-keys"
            maxWidth={dimensions().width - 2}
            maxHeight={dimensions().height - 2}
            overflow="hidden"
            onMouseScroll={(event: MouseEvent) => scrollKeys(event.scroll?.direction === "up" ? -1 : 1)}
            border
            borderStyle="rounded"
            borderColor={theme.border.base}
            title=" Keys "
            titleColor={theme.text.base}
            backgroundColor={theme.background.raised.base}
            paddingX={2}
            paddingTop={roomy() ? 1 : 0}
          >
            {/* A short terminal scrolls the list with the up and down keys or the wheel. */}
            <box
              onSizeChange={function (this: BoxRenderable) {
                setKeyListHeight(this.height)
              }}
              marginTop={-keyOffset()}
              flexShrink={0}
              flexDirection="row"
              flexWrap="wrap"
              columnGap={4}
            >
              <For each={KEYS}>
                {(group) => (
                  <box flexDirection="column" paddingBottom={1}>
                    <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none" selectable={false}>
                      {group.title}
                    </text>
                    <For each={group.keys}>
                      {(key) => (
                        <text wrapMode="none" selectable={false}>
                          <span style={{ fg: theme.text.base }}>{key[0]!.padEnd(7)}</span>
                          <span style={{ fg: theme.text.muted }}>{key[1]}</span>
                        </text>
                      )}
                    </For>
                  </box>
                )}
              </For>
            </box>
          </box>
        </box>
      </Show>
    </box>
  )
}

/** A filmstrip card: an image's thumbnail with its name under it. The current item has a heavy border in the accent. */
function Card(props: { item: MediaItem; width: number; current: boolean; onOpen: () => void }) {
  const theme = useTheme()
  const click = createMediaClick(() => props.onOpen())
  const [hovered, setHovered] = createSignal(false)
  const formfield = theme.text.formfield
  return (
    <box width={props.width} flexShrink={0} flexDirection="column">
      <box
        height={CARD_HEIGHT}
        border
        borderStyle={props.current ? "heavy" : "rounded"}
        borderColor={props.current ? formfield.selected : hovered() ? formfield.hovered : theme.border.base}
        alignItems="center"
        justifyContent="center"
        onMouseOver={() => setHovered(true)}
        onMouseOut={() => setHovered(false)}
        {...click}
      >
        <TileImage item={props.item} />
      </box>
      <text
        fg={props.current ? theme.text.base : theme.text.muted}
        alignSelf="center"
        wrapMode="none"
        selectable={false}
      >
        {Locale.truncateMiddle(mediaName(props.item), props.width)}
      </text>
    </box>
  )
}

function unsupported(item: MediaItem) {
  if (item.kind === "other") return ["No preview for this file", item.mime]
  return undefined
}

// A theme that follows the terminal's background leaves it transparent, which would show the screen underneath.
function opaque(color: RGBA) {
  return color.a === 1 ? color : RGBA.fromValues(color.r, color.g, color.b, 1)
}
