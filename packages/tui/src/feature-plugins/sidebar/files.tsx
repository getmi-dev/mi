import { Plugin } from "@opencode/plugin/tui"
import { createMemo, For, Show } from "solid-js"
import { formatSidebarFilePath, useSessionDiffSummary, useSidebarWidth } from "../../util/sidebar"
import { stringWidth } from "../../util/string-width"

const MAX_VISIBLE = 6

export function SidebarFiles(props: {
  context: Plugin.Context
  sessionID: string
}) {
  const theme = props.context.theme
  const width = useSidebarWidth()
  const summary = useSessionDiffSummary(props.context.client, props.context.data, () => props.sessionID)

  const visible = createMemo(() => summary().files.slice(0, MAX_VISIBLE))
  const visiblePaths = createMemo(() => visible().map((item) => item.file))
  const overflow = createMemo(() => Math.max(0, summary().files.length - MAX_VISIBLE))

  const addedColor = () => theme.diff?.text?.added ?? theme.text.feedback?.success?.base ?? theme.text.base
  const removedColor = () => theme.diff?.text?.removed ?? theme.text.feedback?.error?.base ?? theme.text.base

  return (
    <Show when={summary().files.length > 0}>
      <box flexDirection="column">
        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={theme.text.muted} flexShrink={0}>
            FILES
          </text>
          <text flexShrink={0} wrapMode="none">
            <Show when={summary().additions > 0}>
              <span style={{ fg: addedColor() }}>+{summary().additions}</span>
            </Show>
            <Show when={summary().additions > 0 && summary().deletions > 0}> </Show>
            <Show when={summary().deletions > 0}>
              <span style={{ fg: removedColor() }}>-{summary().deletions}</span>
            </Show>
          </text>
        </box>
        <For each={visible()}>
          {(file) => {
            const deltaText = [
              file.additions > 0 ? `+${file.additions}` : "",
              file.deletions > 0 ? `-${file.deletions}` : "",
            ]
              .filter(Boolean)
              .join(" ")
            const pathWidth = () => Math.max(6, width() - (deltaText ? stringWidth(deltaText) + 1 : 0))
            return (
              <box flexDirection="row" justifyContent="space-between" gap={1}>
                <text fg={theme.text.muted} wrapMode="none">
                  {formatSidebarFilePath(file.file, visiblePaths(), pathWidth())}
                </text>
                <Show when={deltaText}>
                  <text flexShrink={0} wrapMode="none">
                    <Show when={file.additions > 0}>
                      <span style={{ fg: addedColor() }}>+{file.additions}</span>
                    </Show>
                    <Show when={file.additions > 0 && file.deletions > 0}> </Show>
                    <Show when={file.deletions > 0}>
                      <span style={{ fg: removedColor() }}>-{file.deletions}</span>
                    </Show>
                  </text>
                </Show>
              </box>
            )
          }}
        </For>
        <Show when={overflow() > 0}>
          <text fg={theme.text.muted}>+{overflow()} more</text>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "mi.sidebar.files",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <SidebarFiles context={context} sessionID={props.sessionID} />,
    })
  },
})
