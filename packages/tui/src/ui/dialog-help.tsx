import { TextAttributes } from "@opentui/core"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import { createMemo, For, Show } from "solid-js"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "./dialog"
import { Link, openLink } from "./link"
import { useToast } from "./toast"

const DOCS_URL = "https://getmi.dev"

const SHORTCUTS = [
  { id: "command.palette.show", label: "Command palette (all actions)" },
  { id: "session.new", label: "New session" },
  { id: "session.list", label: "List sessions" },
  { id: "model.list", label: "Switch model" },
  { id: "mode.cycle", label: "Toggle build / plan mode" },
  { id: "effort.cycle", label: "Cycle reasoning effort" },
  { id: "sidebar.toggle", label: "Move status bar (top/bottom)" },
  { id: "prompt.editor", label: "Edit prompt in $EDITOR" },
  { id: "prompt.queue", label: "Queue prompt while running" },
  { id: "session.interrupt", label: "Interrupt turn (press twice)" },
] as const

const PREFIXES = [
  { prefix: "/", label: "Slash commands & skills" },
  { prefix: "@", label: "Mention file, subagent, or skill" },
  { prefix: "!", label: "Run shell command ($SHELL -c)" },
] as const

export function DialogHelp() {
  const dialog = useDialog()
  const renderer = useRenderer()
  const dimensions = useTerminalDimensions()
  const theme = useTheme().surface("dialog")
  const toast = useToast()
  const shortcuts = Keymap.useShortcuts()

  dialog.setCentered(true)

  const openDocs = () => {
    void openLink(DOCS_URL, { remote: renderer.capabilities?.remote === true }).catch(toast.error)
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "d", title: "Open docs", group: "Dialog", run: openDocs },
      { bind: "return", title: "Close help", group: "Dialog", run: () => dialog.clear() },
      { bind: "escape", title: "Close help", group: "Dialog", run: () => dialog.clear() },
    ],
  }))

  const shortcutRows = createMemo(() =>
    SHORTCUTS.flatMap((item) => {
      const key = shortcuts.get(item.id)
      return key ? [{ key, label: item.label }] : []
    }),
  )

  const keyWidth = createMemo(() => {
    const longest = shortcutRows().reduce((max, row) => Math.max(max, row.key.length), 0)
    return Math.min(20, Math.max(14, longest))
  })

  const contentHeight = createMemo(() => {
    const shortcutLines = shortcutRows().length > 0 ? shortcutRows().length + 2 : 0
    const prefixLines = PREFIXES.length + 2
    return shortcutLines + prefixLines + 1
  })

  return (
    <DialogLayout
      header={<DialogHeader title="Help" closeLabel="esc/enter" />}
      footer={{
        actions: {
          secondary: [{ title: "open docs", key: "d", onTrigger: openDocs }],
          primary: [{ title: "close", key: "enter", onTrigger: () => dialog.clear() }],
        },
      }}
    >
      <scrollbox
        id="help-dialog-scroll"
        focused
        height={Math.max(1, Math.min(dimensions().height - 9, contentHeight()))}
        horizontalScrollbarOptions={{ visible: false }}
        verticalScrollbarOptions={{ visible: false }}
      >
        <box gap={1}>
          <Show when={shortcutRows().length > 0}>
            <box flexShrink={0}>
              <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                Shortcuts
              </text>
              <For each={shortcutRows()}>
                {(row) => (
                  <box flexDirection="row" gap={2}>
                    <text fg={theme.text.base} width={keyWidth()} flexShrink={0}>
                      {row.key}
                    </text>
                    <text fg={theme.text.muted} wrapMode="word">
                      {row.label}
                    </text>
                  </box>
                )}
              </For>
            </box>
          </Show>

          <box flexShrink={0}>
            <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
              Prompt prefixes
            </text>
            <For each={PREFIXES}>
              {(item) => (
                <box flexDirection="row" gap={2}>
                  <text fg={theme.text.base} width={keyWidth()} flexShrink={0}>
                    {item.prefix}
                  </text>
                  <text fg={theme.text.muted} wrapMode="word">
                    {item.label}
                  </text>
                </box>
              )}
            </For>
          </box>

          <box flexDirection="row" gap={2} flexShrink={0}>
            <text fg={theme.text.base} attributes={TextAttributes.BOLD} width={keyWidth()} flexShrink={0}>
              Docs
            </text>
            <Link href={DOCS_URL} fg={theme.markdown.link}>
              {DOCS_URL}
            </Link>
          </box>
        </box>
      </scrollbox>
    </DialogLayout>
  )
}
