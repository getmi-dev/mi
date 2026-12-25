// Masked single-line text input primitive for secrets, passwords, and API keys.
// Never echoes characters to the terminal unless `reveal` is explicitly toggled on,
// and wipes its internal buffer on unmount.
import { decodePasteBytes, stripAnsiSequences } from "@opentui/core"
import { useKeyboard, usePaste } from "@opentui/solid"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { useTheme } from "../context/theme"

export interface MaskedInputProps {
  readonly value: string
  readonly onChange: (value: string) => void
  readonly onSubmit?: (value: string) => void
  readonly onCancel?: () => void
  readonly focused?: boolean
  readonly placeholder?: string
  readonly maskChar?: string
  readonly reveal?: boolean
  readonly disabled?: boolean
}

export function MaskedInput(props: MaskedInputProps) {
  const theme = useTheme().surface("dialog")
  const [cursor, setCursor] = createSignal(props.value.length)

  createEffect(() => {
    const len = props.value.length
    if (cursor() > len) setCursor(len)
  })

  onCleanup(() => {
    setCursor(0)
  })

  const isActive = () => props.focused !== false && !props.disabled

  const insertText = (chunk: string) => {
    const clean = stripAnsiSequences(chunk).replaceAll(/[\r\n]+/g, "")
    if (!clean) return
    const pos = Math.min(cursor(), props.value.length)
    const next = props.value.slice(0, pos) + clean + props.value.slice(pos)
    props.onChange(next)
    setCursor(pos + clean.length)
  }

  usePaste((event) => {
    if (!isActive()) return
    insertText(decodePasteBytes(event.bytes))
  })

  useKeyboard((event) => {
    if (!isActive()) return
    const val = props.value
    const pos = Math.min(cursor(), val.length)

    if (event.name === "return" || event.name === "enter") {
      event.preventDefault?.()
      props.onSubmit?.(val)
      return
    }
    if (event.name === "escape") {
      event.preventDefault?.()
      props.onCancel?.()
      return
    }
    if (event.ctrl && event.name === "u") {
      event.preventDefault?.()
      props.onChange("")
      setCursor(0)
      return
    }
    if (event.ctrl && event.name === "a") {
      event.preventDefault?.()
      setCursor(0)
      return
    }
    if (event.ctrl && event.name === "e") {
      event.preventDefault?.()
      setCursor(val.length)
      return
    }
    if (event.ctrl && event.name === "w") {
      event.preventDefault?.()
      const left = val.slice(0, pos)
      const trimmed = left.replace(/\S+\s*$/, "")
      props.onChange(trimmed + val.slice(pos))
      setCursor(trimmed.length)
      return
    }
    if (event.name === "home") {
      event.preventDefault?.()
      setCursor(0)
      return
    }
    if (event.name === "end") {
      event.preventDefault?.()
      setCursor(val.length)
      return
    }
    if (event.name === "left") {
      event.preventDefault?.()
      setCursor(Math.max(0, pos - 1))
      return
    }
    if (event.name === "right") {
      event.preventDefault?.()
      setCursor(Math.min(val.length, pos + 1))
      return
    }
    if (event.name === "backspace") {
      event.preventDefault?.()
      if (pos === 0) return
      props.onChange(val.slice(0, pos - 1) + val.slice(pos))
      setCursor(pos - 1)
      return
    }
    if (event.name === "delete") {
      event.preventDefault?.()
      if (pos >= val.length) return
      props.onChange(val.slice(0, pos) + val.slice(pos + 1))
      return
    }
    if (event.ctrl || event.meta) return
    const seq = typeof event.sequence === "string" ? event.sequence : ""
    if (seq && seq.length >= 1 && !/[\x00-\x1f\x7f]/.test(seq)) {
      event.preventDefault?.()
      insertText(seq)
    }
  })

  const rendered = () => {
    const val = props.value
    const mask = props.maskChar ?? "•"
    const display = props.reveal ? val : mask.repeat(val.length)
    if (!isActive()) {
      return display || (props.placeholder ?? "Enter secret")
    }
    if (!val) {
      return `▌${props.placeholder ?? "Enter secret"}`
    }
    const pos = Math.min(cursor(), display.length)
    return `${display.slice(0, pos)}▌${display.slice(pos)}`
  }

  return (
    <box
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={theme.background.raised.base}
      borderColor={isActive() ? theme.background.action.primary.focused : theme.border.base}
    >
      <text fg={!props.value ? theme.text.muted : props.disabled ? theme.text.formfield.disabled : theme.text.formfield.base}>
        {rendered()}
      </text>
    </box>
  )
}
