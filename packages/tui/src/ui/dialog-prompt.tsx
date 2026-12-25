import { TextareaRenderable } from "@opentui/core"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DialogButtons, DialogHeader, DialogLayout, useDialog, type DialogSize } from "./dialog"
import { Show, createEffect, createSignal, onCleanup, onMount, type JSX } from "solid-js"
import { Spinner } from "../component/spinner"
import { useCursorStyle } from "../style/context"
import { useRenderer } from "@opentui/solid"
import { MaskedInput } from "./masked-input"

export type DialogPromptAction = {
  title: string
  /** Keymap command id, bound while the prompt input is focused and shown in the footer. */
  command: string
  /** Keymap command title, e.g. for help listings. Defaults to `title`. */
  commandTitle?: string
  onTrigger: (prompt: { setValue: (value: string) => void }) => void
}

export type DialogPromptProps = {
  title: string
  size?: DialogSize
  /** Muted line below the title. */
  subtitle?: string
  description?: () => JSX.Element
  placeholder?: string
  value?: string
  busy?: boolean
  /** Lines of the input, wrapped; one line, unwrapped, when unset. */
  height?: number
  /** Masks entered characters with bullets (`•`) and clears the buffer on unmount. */
  masked?: boolean
  busyText?: string
  actions?: DialogPromptAction[]
  onConfirm?: (value: string) => void
  onCancel?: () => void
}

export function DialogPrompt(props: DialogPromptProps) {
  const dialog = useDialog()
  const renderer = useRenderer()
  const theme = useTheme().surface("dialog")
  const cursorStyle = useCursorStyle()
  const [textareaTarget, setTextareaTarget] = createSignal<TextareaRenderable>()
  const [maskedValue, setMaskedValue] = createSignal(props.masked ? (props.value ?? "") : "")
  let textarea: TextareaRenderable | undefined

  onCleanup(() => {
    if (props.masked) setMaskedValue("")
  })

  function confirm() {
    if (props.busy) return
    if (props.masked) {
      const value = maskedValue()
      setMaskedValue("")
      props.onConfirm?.(value)
      return
    }
    props.onConfirm?.(textarea?.plainText ?? "")
  }

  const handle = {
    setValue(value: string) {
      if (props.masked) {
        setMaskedValue(value)
        return
      }
      textarea?.setText(value)
      textarea?.gotoLineEnd()
    },
  }

  const extraActions = () =>
    (props.actions ?? []).map((action) => ({
      title: action.title,
      command: action.command,
      disabled: props.busy,
      onTrigger: () => action.onTrigger(handle),
    }))

  Keymap.createLayer(() => ({
    mode: "modal",
    target: textareaTarget,
    enabled: textareaTarget() !== undefined && !props.busy,
    // Dialog form semantics must win over the global managed textarea input layer.
    priority: 1,
    commands: [
      {
        id: "dialog.prompt.submit",
        title: "Submit dialog prompt",
        group: "Dialog",
        run: confirm,
      },
      ...(props.actions ?? []).map((action) => ({
        id: action.command,
        title: action.commandTitle ?? action.title,
        group: "Dialog",
        run: () => action.onTrigger(handle),
      })),
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: props.onCancel !== undefined,
    priority: 1,
    commands: [
      {
        bind: "escape",
        title: "Back",
        group: "Dialog",
        run: () => {
          if (renderer.getSelection()) {
            renderer.clearSelection()
            return
          }
          if (!props.busy) props.onCancel?.()
        },
      },
    ],
  }))

  onMount(() => {
    dialog.setSize(props.size ?? "medium")
    if (props.masked) return
    setTimeout(() => {
      if (!textarea || textarea.isDestroyed) return
      if (props.busy) return
      textarea.focus()
    }, 1)
    textarea?.gotoLineEnd()
  })

  createEffect(() => {
    if (!textarea || textarea.isDestroyed) return
    const traits = props.busy
      ? {
          suspend: true,
          status: "BUSY",
        }
      : {}
    textarea.traits = traits
    if (props.busy) {
      textarea.blur()
      return
    }
    textarea.focus()
  })

  return (
    <DialogLayout
      header={
        <DialogHeader
          title={props.title}
          description={props.subtitle}
          onClose={() => {
            if (!props.busy) (props.onCancel ?? dialog.clear)()
          }}
        />
      }
      buttons={<DialogButtons buttons={[{ label: "Submit", run: confirm }]} active={0} hints={extraActions()} />}
    >
      <box gap={1}>
        {props.description?.()}
        <Show
          when={!props.masked}
          fallback={
            <MaskedInput
              value={maskedValue()}
              onChange={setMaskedValue}
              onSubmit={confirm}
              onCancel={() => {
                if (!props.busy) (props.onCancel ?? dialog.clear)()
              }}
              placeholder={props.placeholder ?? "Enter secret"}
              disabled={props.busy}
            />
          }
        >
          <textarea
            height={props.height ?? 1}
            wrapMode={props.height ? "word" : "none"}
            ref={(val: TextareaRenderable) => {
              textarea = val
              setTextareaTarget(val)
            }}
            initialValue={props.value}
            placeholder={props.placeholder ?? "Enter text"}
            placeholderColor={theme.text.muted}
            textColor={props.busy ? theme.text.formfield.disabled : theme.text.formfield.base}
            focusedTextColor={props.busy ? theme.text.formfield.disabled : theme.text.formfield.base}
            cursorColor={props.busy ? theme.background.formfield.disabled : theme.text.base}
            cursorStyle={cursorStyle()}
          />
        </Show>
        <Show when={props.busy}>
          <Spinner color={theme.text.muted}>{props.busyText ?? "Working…"}</Spinner>
        </Show>
      </box>
    </DialogLayout>
  )
}
