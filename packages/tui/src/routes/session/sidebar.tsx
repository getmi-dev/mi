import { createMemo, Show } from "solid-js"
import { useConfig } from "../../config"
import { useData } from "../../context/data"
import { useTheme } from "../../context/theme"
import { Slot } from "../../plugin/render"
import { borderProps } from "../../style/border"
import { useStyle } from "../../style/context"
import { tint } from "../../theme/color"
import { SplitBorder } from "../../ui/border"
import { getScrollAcceleration } from "../../util/scroll"
import { sidebarHairline, SidebarWidthContext } from "../../util/sidebar"

/**
 * Compact session inspector: active work (Todos, Subagents, Files) in the upper
 * scrollable region, with telemetry (Context, Limits) and workspace docked at the bottom.
 */
export function SessionInspector(props: { sessionID: string; width: number; embedded?: boolean }) {
  const data = useData()
  const theme = useTheme()
  const config = useConfig().data
  const session = createMemo(() => data.session.get(props.sessionID))
  const scrollAcceleration = createMemo(() => getScrollAcceleration(config))
  const innerWidth = createMemo(() => Math.max(12, props.width - 2))
  const ruleColor = createMemo(() => tint(theme.border.base, theme.background.raised.base, 0.35))

  return (
    <Show when={session()}>
      <SidebarWidthContext.Provider value={innerWidth}>
        <box flexGrow={1} minHeight={0} flexDirection="column">
          <scrollbox
            flexGrow={1}
            minHeight={0}
            scrollAcceleration={scrollAcceleration()}
            horizontalScrollbarOptions={{ visible: false }}
            verticalScrollbarOptions={{
              position: "absolute",
              right: 0,
              top: 0,
              width: 1,
              height: "100%",
              trackOptions: {
                backgroundColor: theme.background.raised.base,
                foregroundColor: theme.scrollbar.base,
              },
            }}
          >
            <box
              flexShrink={0}
              flexDirection="column"
              gap={1}
              paddingTop={props.embedded ? 1 : 0}
              paddingLeft={1}
              paddingRight={1}
            >
              <Slot path="sidebar.content" input={{ sessionID: props.sessionID }} />
            </box>
          </scrollbox>
          <box flexShrink={0} flexDirection="column" paddingLeft={1} paddingRight={1} paddingBottom={1}>
            <box flexShrink={0} height={1}>
              <text fg={ruleColor()} selectable={false} wrapMode="none">
                {sidebarHairline(innerWidth())}
              </text>
            </box>
            <box flexShrink={0} flexDirection="column" gap={1}>
              <Slot path="sidebar.footer" input={{ sessionID: props.sessionID }} />
            </box>
          </box>
        </box>
      </SidebarWidthContext.Provider>
    </Show>
  )
}

/** Standalone session inspector sidebar docked on the left or right, or shown as an overlay drawer. */
export function Sidebar(props: { sessionID: string; width?: number; side?: "left" | "right" }) {
  const data = useData()
  const theme = useTheme()
  const style = useStyle().style
  const session = createMemo(() => data.session.get(props.sessionID))
  const sidebarWidth = createMemo(() => props.width ?? style.spacing.sidebar_width)
  const borderWidth = createMemo(() => (style.borders.sidebar === "none" ? 0 : 1))
  const borderSide = createMemo(() => (props.side === "right" ? (["left"] as const) : (["right"] as const)))

  return (
    <Show when={session()}>
      <box
        backgroundColor={theme.background.raised.base}
        width={sidebarWidth()}
        {...borderProps(style.borders.sidebar, {
          border: [...borderSide()],
          customBorderChars: SplitBorder.customBorderChars,
        })}
        borderColor={theme.border.base}
        height="100%"
        paddingTop={1}
        flexShrink={0}
        flexDirection="column"
        position="relative"
      >
        <SessionInspector sessionID={props.sessionID} width={Math.max(12, sidebarWidth() - borderWidth())} />
      </box>
    </Show>
  )
}
