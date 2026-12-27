import type { MouseEvent } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { Match, Show, Switch } from "solid-js"
import { useTheme } from "../../context/theme"
import { mediaName, type MediaItem } from "./model"
import { createImageSource } from "./source"

/** A thumbnail for an image. A click calls `onOpen`. */
export function MediaTile(props: { item: MediaItem; width: number; height: number; onOpen?: () => void }) {
  const theme = useTheme()
  const click = createMediaClick(() => props.onOpen?.())

  return (
    <box
      width={props.width}
      height={props.height}
      flexShrink={0}
      position="relative"
      backgroundColor={theme.background.raised.base}
      {...click}
    >
      <Switch fallback={<TileLabel item={props.item} />}>
        <Match when={props.item.kind === "image"}>
          <TileImage item={props.item} />
        </Match>
      </Switch>
    </box>
  )
}

function TileLabel(props: { item: MediaItem; text?: string }) {
  const theme = useTheme()
  return (
    <box width="100%" height="100%" alignItems="center" justifyContent="center">
      <text fg={theme.text.muted} wrapMode="none" truncate selectable={false}>
        {props.text ?? (props.item.name ? `${props.item.kind} · ${mediaName(props.item)}` : props.item.kind)}
      </text>
    </box>
  )
}

export function TileImage(props: { item: MediaItem }) {
  const source = createImageSource(() => props.item)
  return (
    <Show when={!source.failed()} fallback={<TileLabel item={props.item} />}>
      <image source={source.source()} fit="cover" protocol="auto" width="100%" height="100%" onError={source.onError} />
    </Show>
  )
}

/**
 * Mouse handlers that call `run` on a left press and release over the same element. A release that ends a text
 * selection reaches copy-on-select instead, and a drag that started elsewhere, or left the element, clicks nothing.
 */
export function createMediaClick(run: () => void) {
  const renderer = useRenderer()
  let pressed = false
  return {
    onMouseDown: (event: MouseEvent) => (pressed = event.button === 0),
    onMouseUp: (event: MouseEvent) => {
      const press = pressed
      pressed = false
      if (!press || event.button !== 0 || event.isDragging || renderer.getSelection()?.getSelectedText()) return
      // The element that a drag started on gets its release wherever it ends.
      const element = event.currentTarget!
      if (event.x < element.x || event.x >= element.x + element.width) return
      if (event.y < element.y || event.y >= element.y + element.height) return
      event.stopPropagation()
      run()
    },
  }
}
