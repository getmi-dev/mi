// Built-in Blind Secrets Vault modals:
// - DialogSecretRequest: pops when an agent calls `secrets_request` (masked input, scope picker, never echoed/saved).
// - DialogSecrets: `/secrets` manager to view names/TTLs, add secrets proactively, or clear the session vault.
import { useKeyboard } from "@opentui/solid"
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { useClient } from "../context/client"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { MaskedInput } from "../ui/masked-input"
import { useToast } from "../ui/toast"

export type SecretScope = "session" | "once" | "10m" | "1h"
export type SecretKind = "secret" | "login"

export interface SecretRequestPayload {
  readonly id: string
  readonly sessionID: string
  readonly name: string
  readonly kind: SecretKind
  readonly reason: string
  readonly suggestedScope: SecretScope
  readonly harness?: string
}

export interface SecretMetadata {
  readonly name: string
  readonly kind: SecretKind
  readonly scope: SecretScope
  readonly createdAt: number
  readonly expiresAt?: number
  readonly hasUsername: boolean
}

const SCOPES: ReadonlyArray<SecretScope> = ["session", "once", "10m", "1h"]
const SCOPE_LABEL: Record<SecretScope, string> = {
  session: "session",
  once: "once",
  "10m": "10m",
  "1h": "1h",
}

function nextScope(current: SecretScope, delta = 1): SecretScope {
  const idx = SCOPES.indexOf(current)
  return SCOPES[(idx + delta + SCOPES.length) % SCOPES.length]!
}

function ScopePicker(props: { value: SecretScope; onChange: (scope: SecretScope) => void }) {
  const theme = useTheme().surface("dialog")
  return (
    <box flexDirection="row" gap={1}>
      <text fg={theme.text.muted}>Scope</text>
      <box flexDirection="row">
        <For each={SCOPES}>
          {(item) => {
            const active = () => props.value === item
            return (
              <box
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={active() ? theme.background.selection : undefined}
                onMouseUp={() => props.onChange(item)}
              >
                <text fg={active() ? theme.text.selection : theme.text.muted}>{SCOPE_LABEL[item]}</text>
              </box>
            )
          }}
        </For>
      </box>
    </box>
  )
}

export function DialogSecretRequest(props: { request: SecretRequestPayload; onDone?: () => void }) {
  const client = useClient()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const toast = useToast()

  const isLogin = () => props.request.kind === "login"
  const [field, setField] = createSignal<"username" | "secret">(isLogin() ? "username" : "secret")
  const [username, setUsername] = createSignal("")
  const [value, setValue] = createSignal("")
  const [scope, setScope] = createSignal<SecretScope>(props.request.suggestedScope ?? "session")
  const [reveal, setReveal] = createSignal(false)
  const [error, setError] = createSignal("")
  const [submitting, setSubmitting] = createSignal(false)

  let replied = false

  const reasonLine = () => {
    const reason = props.request.reason?.trim()
    const harness = props.request.harness?.trim()
    if (harness && reason) return `${harness} · ${reason}`
    return reason || harness || undefined
  }

  const wipe = () => {
    setValue("")
    setUsername("")
    setReveal(false)
  }

  const sendCancel = async () => {
    if (replied) return
    replied = true
    wipe()
    await client.api.rpc
      .call({
        rpcID: "mi.host",
        method: "secret.reply",
        input: { id: props.request.id, reply: { action: "cancel" } } as never,
      })
      .catch(() => undefined)
    dialog.clear()
    props.onDone?.()
  }

  const submit = async () => {
    if (submitting() || replied) return
    if (isLogin() && field() === "username") {
      setField("secret")
      return
    }
    const secretVal = value()
    if (!secretVal) {
      setError("Enter a value")
      return
    }
    replied = true
    setSubmitting(true)
    const userVal = username().trim()
    const chosenScope = scope()
    wipe()
    try {
      await client.api.rpc.call({
        rpcID: "mi.host",
        method: "secret.reply",
        input: {
          id: props.request.id,
          reply: {
            action: "submit",
            value: secretVal,
            ...(userVal ? { username: userVal } : {}),
            scope: chosenScope,
          },
        } as never,
      })
      toast.show({ title: "Secret stored", message: `${props.request.name} (${SCOPE_LABEL[chosenScope]})`, variant: "success" })
      dialog.clear()
      props.onDone?.()
    } catch (err) {
      replied = false
      setSubmitting(false)
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  onMount(() => {
    dialog.setSize("medium")
    dialog.setCentered(true)
  })

  onCleanup(() => {
    wipe()
    if (!replied) {
      replied = true
      void client.api.rpc
        .call({
          rpcID: "mi.host",
          method: "secret.reply",
          input: { id: props.request.id, reply: { action: "cancel" } } as never,
        })
        .catch(() => undefined)
    }
  })

  useKeyboard((event) => {
    if (submitting()) return
    if (event.name === "tab") {
      event.preventDefault?.()
      if (isLogin()) {
        if (!event.shift && field() === "username") {
          setField("secret")
          return
        }
        if (event.shift && field() === "secret") {
          setField("username")
          return
        }
      }
      setScope((prev) => nextScope(prev, event.shift ? -1 : 1))
      return
    }
    if (event.ctrl && event.name === "r") {
      event.preventDefault?.()
      setReveal((prev) => !prev)
      return
    }
    if (isLogin() && (event.name === "up" || event.name === "down")) {
      event.preventDefault?.()
      setField((prev) => (prev === "username" ? "secret" : "username"))
    }
  })

  return (
    <DialogLayout
      header={
        <DialogHeader
          titleView={
            <text fg={theme.text.base}>
              <span style={{ fg: theme.text.muted }}>{isLogin() ? "Login › " : "Secret › "}</span>
              {props.request.name}
            </text>
          }
          description={reasonLine()}
          onClose={() => void sendCancel()}
        />
      }
      footer={{
        actions: {
          secondary: [
            isLogin() && field() === "username"
              ? { title: "next field", key: "tab", onTrigger: () => setField("secret") }
              : { title: "scope", key: "tab", onTrigger: () => setScope((prev) => nextScope(prev)) },
            { title: reveal() ? "hide" : "peek", key: "ctrl+r", onTrigger: () => setReveal((prev) => !prev) },
          ],
          primary: [
            {
              title: isLogin() && field() === "username" ? "next" : "save",
              key: "enter",
              onTrigger: () => void submit(),
            },
          ],
        },
      }}
    >
      <box gap={1}>
        <Show when={isLogin()}>
          <box gap={0}>
            <text fg={field() === "username" ? theme.text.formfield.focused : theme.text.muted}>Username</text>
            <MaskedInput
              value={username()}
              onChange={(v) => {
                setUsername(v)
                setError("")
              }}
              onSubmit={() => setField("secret")}
              onCancel={() => void sendCancel()}
              focused={field() === "username"}
              reveal={true}
              placeholder="Username"
              disabled={submitting()}
            />
          </box>
        </Show>
        <box gap={0}>
          <Show when={isLogin()}>
            <text fg={field() === "secret" ? theme.text.formfield.focused : theme.text.muted}>Password</text>
          </Show>
          <MaskedInput
            value={value()}
            onChange={(v) => {
              setValue(v)
              setError("")
            }}
            onSubmit={() => void submit()}
            onCancel={() => void sendCancel()}
            focused={field() === "secret"}
            reveal={reveal()}
            placeholder={isLogin() ? "Password" : "Enter secret"}
            disabled={submitting()}
          />
        </box>
        <ScopePicker value={scope()} onChange={setScope} />
        <Show when={error()}>
          <text fg={theme.text.feedback.error.base}>{error()}</text>
        </Show>
      </box>
    </DialogLayout>
  )
}

export function DialogSecrets(props: { sessionID?: string }) {
  const client = useClient()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const toast = useToast()

  const [items, setItems] = createSignal<SecretMetadata[]>([])
  const [selected, setSelected] = createSignal(0)
  const [adding, setAdding] = createSignal(false)
  const [addField, setAddField] = createSignal<"name" | "value">("name")
  const [newName, setNewName] = createSignal("")
  const [newValue, setNewValue] = createSignal("")
  const [newScope, setNewScope] = createSignal<SecretScope>("session")
  const [reveal, setReveal] = createSignal(false)
  const [error, setError] = createSignal("")

  const refresh = async () => {
    if (!props.sessionID) {
      setItems([])
      return
    }
    const res = await client.api.rpc
      .call({ rpcID: "mi.host", method: "secret.list", input: { session: props.sessionID } as never })
      .then((r) => (Array.isArray(r.output) ? (r.output as SecretMetadata[]) : []))
      .catch(() => [])
    setItems(res)
    if (selected() >= res.length) setSelected(Math.max(0, res.length - 1))
  }

  onMount(() => {
    dialog.setSize("medium")
    void refresh()
  })

  onCleanup(() => {
    setNewValue("")
    setNewName("")
    setReveal(false)
  })

  const openAdd = () => {
    setAdding(true)
    setAddField("name")
    setNewName("")
    setNewValue("")
    setNewScope("session")
    setReveal(false)
    setError("")
  }

  const closeAdd = () => {
    setAdding(false)
    setNewValue("")
    setNewScope("session")
    setReveal(false)
    setError("")
  }

  const saveAdded = async () => {
    if (!props.sessionID) return
    const name = newName().trim()
    const val = newValue()
    if (!name || !val) {
      setError("Name and value are required")
      return
    }
    const chosenScope = newScope()
    try {
      await client.api.rpc.call({
        rpcID: "mi.host",
        method: "secret.set",
        input: { session: props.sessionID, name, value: val, scope: chosenScope } as never,
      })
      setNewName("")
      setNewValue("")
      setNewScope("session")
      setReveal(false)
      setAdding(false)
      setError("")
      toast.show({ title: "Secret stored", message: `${name} (${SCOPE_LABEL[chosenScope]})`, variant: "success" })
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const removeSelected = async () => {
    if (!props.sessionID) return
    const current = items()[selected()]
    if (!current) return
    await client.api.rpc
      .call({ rpcID: "mi.host", method: "secret.delete", input: { session: props.sessionID, name: current.name } as never })
      .catch(() => undefined)
    toast.show({ message: `Removed ${current.name}`, variant: "info" })
    await refresh()
  }

  const clearAll = async () => {
    if (!props.sessionID || items().length === 0) return
    await client.api.rpc
      .call({ rpcID: "mi.host", method: "secret.clear", input: { session: props.sessionID } as never })
      .catch(() => undefined)
    toast.show({ message: "Cleared session secrets", variant: "info" })
    await refresh()
  }

  useKeyboard((event) => {
    if (adding()) {
      if (event.name === "tab") {
        event.preventDefault?.()
        if (!event.shift && addField() === "name") {
          setAddField("value")
          return
        }
        if (event.shift && addField() === "value") {
          setAddField("name")
          return
        }
        setNewScope((prev) => nextScope(prev, event.shift ? -1 : 1))
        return
      }
      if (event.ctrl && event.name === "r") {
        event.preventDefault?.()
        setReveal((prev) => !prev)
        return
      }
      if (event.name === "up" || event.name === "down") {
        event.preventDefault?.()
        setAddField((prev) => (prev === "name" ? "value" : "name"))
      }
      return
    }
    if (event.name === "escape") {
      event.preventDefault?.()
      dialog.clear()
      return
    }
    if (event.name === "up" || event.name === "k") {
      event.preventDefault?.()
      setSelected((i) => Math.max(0, i - 1))
      return
    }
    if (event.name === "down" || event.name === "j") {
      event.preventDefault?.()
      setSelected((i) => Math.min(Math.max(0, items().length - 1), i + 1))
      return
    }
    if (event.name === "a" && props.sessionID) {
      event.preventDefault?.()
      openAdd()
      return
    }
    if (event.name === "d") {
      event.preventDefault?.()
      void removeSelected()
      return
    }
    if (event.name === "c") {
      event.preventDefault?.()
      void clearAll()
    }
  })

  return (
    <DialogLayout
      header={<DialogHeader title={adding() ? "Add secret" : "Secrets"} onClose={() => (adding() ? closeAdd() : dialog.clear())} />}
      footer={{
        actions: adding()
          ? {
              secondary: [
                addField() === "name"
                  ? { title: "next field", key: "tab", onTrigger: () => setAddField("value") }
                  : { title: "scope", key: "tab", onTrigger: () => setNewScope((prev) => nextScope(prev)) },
                { title: reveal() ? "hide" : "peek", key: "ctrl+r", onTrigger: () => setReveal((prev) => !prev) },
              ],
              primary: [
                {
                  title: addField() === "name" ? "next" : "save",
                  key: "enter",
                  onTrigger: () => (addField() === "name" ? setAddField("value") : void saveAdded()),
                },
              ],
            }
          : {
              secondary: items().length
                ? [
                    { title: "delete", key: "d", onTrigger: () => void removeSelected() },
                    { title: "clear", key: "c", onTrigger: () => void clearAll() },
                  ]
                : [],
              primary: props.sessionID ? [{ title: "add", key: "a", onTrigger: openAdd }] : [],
            },
      }}
    >
      <Show when={props.sessionID} fallback={<text fg={theme.text.muted}>Open a session to manage secrets.</text>}>
        <Show
          when={!adding()}
          fallback={
            <box gap={1}>
              <box gap={0}>
                <text fg={addField() === "name" ? theme.text.formfield.focused : theme.text.muted}>Name</text>
                <MaskedInput
                  value={newName()}
                  onChange={(v) => {
                    setNewName(v)
                    setError("")
                  }}
                  onSubmit={() => setAddField("value")}
                  onCancel={closeAdd}
                  focused={addField() === "name"}
                  reveal={true}
                  placeholder="STRIPE_API_KEY"
                />
              </box>
              <box gap={0}>
                <text fg={addField() === "value" ? theme.text.formfield.focused : theme.text.muted}>Value</text>
                <MaskedInput
                  value={newValue()}
                  onChange={(v) => {
                    setNewValue(v)
                    setError("")
                  }}
                  onSubmit={() => void saveAdded()}
                  onCancel={closeAdd}
                  focused={addField() === "value"}
                  reveal={reveal()}
                  placeholder="Enter secret"
                />
              </box>
              <ScopePicker value={newScope()} onChange={setNewScope} />
              <Show when={error()}>
                <text fg={theme.text.feedback.error.base}>{error()}</text>
              </Show>
            </box>
          }
        >
          <Show when={items().length > 0} fallback={<text fg={theme.text.muted}>No secrets in this session.</text>}>
            <box gap={0}>
              <For each={items()}>
                {(item, index) => {
                  const isCurrent = () => selected() === index()
                  const meta = () => {
                    const parts = [
                      ...(item.kind === "login" ? ["login"] : []),
                      SCOPE_LABEL[item.scope],
                      ...(item.expiresAt ? [`${Math.max(0, Math.round((item.expiresAt - Date.now()) / 60_000))}m left`] : []),
                    ]
                    return parts.join(" · ")
                  }
                  return (
                    <box flexDirection="row" gap={1}>
                      <text fg={isCurrent() ? theme.text.formfield.focused : theme.text.muted}>{isCurrent() ? "›" : " "}</text>
                      <text fg={isCurrent() ? theme.text.base : theme.text.formfield.base}>{item.name}</text>
                      <text fg={theme.text.muted}>{meta()}</text>
                    </box>
                  )
                }}
              </For>
            </box>
          </Show>
        </Show>
      </Show>
    </DialogLayout>
  )
}
