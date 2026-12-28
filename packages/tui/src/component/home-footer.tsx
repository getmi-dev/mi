import { createMemo, Show } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { useTuiApp } from "../context/runtime"
import { useTheme } from "../context/theme"

export function homeFooterVisibility(width: number) {
  return {
    version: width >= 64,
  }
}

export function HomeFooter() {
  const dimensions = useTerminalDimensions()
  const theme = useTheme()
  const app = useTuiApp()
  const visibility = createMemo(() => homeFooterVisibility(dimensions().width))

  return (
    <Show when={dimensions().height >= 14 && dimensions().width >= 44}>
      <box
        width="100%"
        paddingTop={dimensions().height < 16 ? 0 : 1}
        paddingBottom={dimensions().height < 16 ? 0 : 1}
        paddingLeft={2}
        paddingRight={2}
        flexDirection="row"
        flexShrink={0}
        gap={2}
      >
        <box flexGrow={1} />
        <Show when={visibility().version}>
          <box flexShrink={0}>
            <text fg={theme.text.muted}>{app.version}</text>
          </box>
        </Show>
      </box>
    </Show>
  )
}
