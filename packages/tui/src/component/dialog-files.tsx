import type { FileDiffInfo } from "@opencode/client"
import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, For, Show } from "solid-js"
import { useConfig } from "../config"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useTheme } from "../context/theme"
import { DIALOG_INSET, DialogHeader, DialogLayout, dialogWidth } from "../ui/dialog"
import { FilePath } from "../ui/file-path"
import { getScrollAcceleration } from "../util/scroll"
import { useSessionDiffSummary } from "../util/sidebar"

function fileStatusLabel(status?: FileDiffInfo["status"]) {
  if (status === "added") return "A"
  if (status === "deleted") return "D"
  return "M"
}

function deltaWidth(file: FileDiffInfo) {
  const parts = [file.additions > 0 ? `+${file.additions}` : "", file.deletions > 0 ? `-${file.deletions}` : ""].filter(
    Boolean,
  )
  return parts.join(" ").length + 2
}

export function DialogFiles(props: { sessionID: string; initial?: readonly FileDiffInfo[] }) {
  const data = useData()
  const client = useClient()
  const theme = useTheme().surface("dialog")
  const config = useConfig().data
  const dimensions = useTerminalDimensions()

  const summary = useSessionDiffSummary(client.api, data, () => props.sessionID)
  const files = createMemo(() => (summary().files.length > 0 ? summary().files : (props.initial ?? [])))
  const totals = createMemo(() => {
    let additions = 0
    let deletions = 0
    for (const file of files()) {
      additions += file.additions
      deletions += file.deletions
    }
    return { additions, deletions }
  })

  const scrollAcceleration = createMemo(() => getScrollAcceleration(config))
  const height = createMemo(() => Math.max(1, Math.min(files().length, Math.max(4, dimensions().height - 10), 16)))
  const fileNameWidth = createMemo(() => {
    const maxDelta = files().reduce((max, item) => Math.max(max, deltaWidth(item)), 7)
    return Math.max(4, Math.min(dialogWidth("medium"), dimensions().width - 2) - DIALOG_INSET * 2 - 2 - maxDelta)
  })

  return (
    <DialogLayout
      id="dialog.files"
      header={
        <DialogHeader
          titleView={
            <box flexDirection="row" gap={1}>
              <text fg={theme.text.base}>Modified files</text>
              <Show when={files().length > 0}>
                <text fg={theme.text.muted}>({files().length})</text>
              </Show>
              <Show when={totals().additions > 0 || totals().deletions > 0}>
                <text>
                  <Show when={totals().additions > 0}>
                    <span style={{ fg: theme.diff.text.added }}>+{totals().additions}</span>
                  </Show>
                  <Show when={totals().additions > 0 && totals().deletions > 0}> </Show>
                  <Show when={totals().deletions > 0}>
                    <span style={{ fg: theme.diff.text.removed }}>-{totals().deletions}</span>
                  </Show>
                </text>
              </Show>
            </box>
          }
        />
      }
    >
      <Show when={files().length > 0} fallback={<text fg={theme.text.muted}>No modified files in this session.</text>}>
        <scrollbox
          focused
          height={height()}
          scrollAcceleration={scrollAcceleration()}
          horizontalScrollbarOptions={{ visible: false }}
          verticalScrollbarOptions={{ visible: false }}
        >
          <box flexDirection="column">
            <For each={files()}>
              {(item) => (
                <box flexDirection="row" justifyContent="space-between" gap={1}>
                  <box flexDirection="row" minWidth={0} flexShrink={1}>
                    <box width={2} flexShrink={0}>
                      <text fg={theme.text.muted}>{fileStatusLabel(item.status)}</text>
                    </box>
                    <FilePath
                      value={item.file}
                      maxWidth={fileNameWidth()}
                      fg={theme.text.muted}
                      basenameFg={theme.text.base}
                    />
                  </box>
                  <Show when={item.additions > 0 || item.deletions > 0}>
                    <text flexShrink={0} wrapMode="none">
                      <Show when={item.additions > 0}>
                        <span style={{ fg: theme.diff.text.added }}>+{item.additions}</span>
                      </Show>
                      <Show when={item.additions > 0 && item.deletions > 0}> </Show>
                      <Show when={item.deletions > 0}>
                        <span style={{ fg: theme.diff.text.removed }}>-{item.deletions}</span>
                      </Show>
                    </text>
                  </Show>
                </box>
              )}
            </For>
          </box>
        </scrollbox>
      </Show>
    </DialogLayout>
  )
}
