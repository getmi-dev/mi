// Built-in sudo authentication modal: pops when an agent calls Mi's `sudo` tool
// or when a command triggers Mi's transparent `SUDO_ASKPASS` helper.
// Passwords are masked, never persisted or logged, and wiped immediately on submit/cancel/unmount.
import { useKeyboard } from "@opentui/solid"
import { createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { useClient } from "../context/client"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { MaskedInput } from "../ui/masked-input"

export type SudoSource = "tool" | "askpass"

export interface SudoRequestPayload {
  readonly id: string
  readonly sessionID: string
  readonly source: SudoSource
  readonly command?: string
  readonly reason?: string
  readonly cwd?: string
  readonly harness?: string
  readonly authenticated?: boolean
  readonly error?: string
  readonly attempt?: number
}

export function DialogSudoRequest(props: { request: SudoRequestPayload; onDone?: () => void }) {
  const client = useClient()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")

  const needsPassword = () => !props.request.authenticated
  const [password, setPassword] = createSignal("")
  const [reveal, setReveal] = createSignal(false)
  const [localError, setLocalError] = createSignal("")
  const [submitting, setSubmitting] = createSignal(false)

  let replied = false
  let closed = false

  const displayCommand = createMemo(() => {
    const raw = props.request.command?.trim()
    if (!raw) return undefined
    return /^sudo(\s|$)/.test(raw) ? raw : `sudo ${raw}`
  })

  const displayError = () => localError() || props.request.error || ""

  const wipe = () => {
    setPassword("")
    setReveal(false)
  }

  const sendCancel = async () => {
    if (replied) return
    replied = true
    wipe()
    await client.api.rpc
      .call({
        rpcID: "mi.host",
        method: "sudo.reply",
        input: { id: props.request.id, reply: { action: "cancel" } } as never,
      })
      .catch(() => undefined)
    if (!closed) {
      dialog.clear()
      props.onDone?.()
    }
  }

  const submit = async () => {
    if (submitting() || replied) return
    const pwd = password()
    if (needsPassword() && !pwd) {
      setLocalError("Password cannot be empty")
      return
    }
    replied = true
    setSubmitting(true)
    wipe()
    try {
      await client.api.rpc.call({
        rpcID: "mi.host",
        method: "sudo.reply",
        input: {
          id: props.request.id,
          reply: {
            action: "approve",
            ...(needsPassword() ? { password: pwd } : {}),
          },
        } as never,
      })
      if (!closed) {
        dialog.clear()
        props.onDone?.()
      }
    } catch (err) {
      replied = false
      setSubmitting(false)
      setLocalError(err instanceof Error ? err.message : String(err))
    }
  }

  onMount(() => {
    dialog.setSize("medium")
    dialog.setCentered(true)
  })

  onCleanup(() => {
    closed = true
    wipe()
    if (!replied) {
      replied = true
      void client.api.rpc
        .call({
          rpcID: "mi.host",
          method: "sudo.reply",
          input: { id: props.request.id, reply: { action: "cancel" } } as never,
        })
        .catch(() => undefined)
    }
  })

  useKeyboard((event) => {
    if (submitting()) return
    if (needsPassword()) {
      if (event.ctrl && event.name === "r") {
        event.preventDefault?.()
        setReveal((prev) => !prev)
      }
      return
    }
    if (event.name === "return" || event.name === "enter") {
      event.preventDefault?.()
      void submit()
      return
    }
    if (event.name === "escape") {
      event.preventDefault?.()
      void sendCancel()
    }
  })

  const sourceLabel = () => {
    if (props.request.source === "tool") {
      return props.request.harness ? `[${props.request.harness}]` : "[agent]"
    }
    return props.request.harness ? `[${props.request.harness} · askpass]` : "[sudo askpass]"
  }

  return (
    <DialogLayout
      header={
        <DialogHeader
          title={needsPassword() ? "Sudo password required" : "Confirm sudo command"}
          description="Sent directly to sudo — never stored, logged, or exposed to the model."
          onClose={() => void sendCancel()}
        />
      }
    >
      <box gap={1}>
        <box flexDirection="row" gap={1}>
          <text fg={theme.text.feedback.warning.base}>{sourceLabel()}</text>
          <Show when={props.request.cwd}>
            <text fg={theme.text.muted}>{props.request.cwd}</text>
          </Show>
        </box>

        <Show when={displayCommand()}>
          {(cmd) => (
            <box paddingLeft={1} paddingRight={1} backgroundColor={theme.background.raised.base}>
              <text fg={theme.text.base}>$ {cmd()}</text>
            </box>
          )}
        </Show>

        <Show when={props.request.reason}>
          <text fg={theme.text.muted}>{props.request.reason}</text>
        </Show>

        <Show
          when={needsPassword()}
          fallback={
            <text fg={theme.text.feedback.success.base}>
              Sudo ticket is active — press Enter to run with sudo, or Esc to cancel.
            </text>
          }
        >
          <box gap={0}>
            <text fg={theme.text.formfield.focused}>
              Password {reveal() ? "(visible)" : "(masked)"}
            </text>
            <MaskedInput
              value={password()}
              onChange={(v) => {
                setPassword(v)
                setLocalError("")
              }}
              onSubmit={() => void submit()}
              onCancel={() => void sendCancel()}
              focused={true}
              reveal={reveal()}
              placeholder="Enter sudo password"
              disabled={submitting()}
            />
          </box>
        </Show>

        <Show when={displayError()}>
          <text fg={theme.text.feedback.error.base}>{displayError()}</text>
        </Show>
      </box>
    </DialogLayout>
  )
}
