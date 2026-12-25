import { createSignal } from "solid-js"
import { useClipboard } from "../context/clipboard"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog, type DialogContext } from "./dialog"
import { useToast } from "./toast"

export function DialogExportResult(props: { path: string; onClose?: () => void }) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const clipboard = useClipboard()
  const toast = useToast()
  const [copied, setCopied] = createSignal(false)

  const close = () => {
    props.onClose?.()
    dialog.clear()
  }

  const copy = () => {
    void clipboard
      .write(props.path)
      .then(() => setCopied(true))
      .catch(toast.error)
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      {
        bind: "return",
        title: "Close export result",
        group: "Dialog",
        run: close,
      },
      { bind: "c", title: "Copy export path", group: "Dialog", run: copy },
    ],
  }))

  return (
    <DialogLayout
      header={<DialogHeader title="Session exported" onClose={close} />}
      footer={{
        actions: {
          primary: [
            copied()
              ? { title: "copied", key: "✓", color: theme.text.feedback.success.base, onTrigger: copy }
              : { title: "copy path", key: "c", onTrigger: copy },
          ],
        },
      }}
    >
      <text fg={theme.text.base}>
        Saved to <span style={{ fg: theme.text.muted, underline: true }}>{props.path}</span>
      </text>
    </DialogLayout>
  )
}

DialogExportResult.show = (dialog: DialogContext, path: string) =>
  new Promise<void>((resolve) => {
    dialog.replace(() => <DialogExportResult path={path} onClose={resolve} />, resolve)
  })
