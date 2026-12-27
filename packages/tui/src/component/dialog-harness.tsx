// Mi: harness status and checking. Lists every harness with its status and how to sign in with its own CLI.
// Progress arrives as `rpc.mi.harness.updated` events.
import { useTerminalDimensions } from "@opentui/solid"
import { Show, createSignal, onCleanup, onMount } from "solid-js"
import { useClient } from "../context/client"
import { useEvent } from "../context/event"
import { useTheme } from "../context/theme"
import { DIALOG_LIST_INSET, dialogWidth } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { HARNESS_UPDATED, harnessApi, harnessRowDisplay, type Harness } from "../util/harness"
import { stringWidth } from "../util/string-width"
import { Spinner } from "./spinner"

/** Follows the harness list: reloads it when harnesses change and merges live updates over in-flight list loads. */
export function useHarnesses() {
  const client = useClient()
  const event = useEvent()
  const api = harnessApi(client.api)
  const [list, setList] = createSignal<Harness[]>()
  const [error, setError] = createSignal<string>()
  let inflight = 0
  let loading = false
  const pending = new Map<string, Harness>()
  const load = () => {
    const request = ++inflight
    loading = true
    pending.clear()
    return api.list().then(
      (next) => {
        if (request !== inflight) return
        loading = false
        const merged = next.map((item) => pending.get(item.id) ?? item)
        for (const [id, harness] of pending) {
          if (!merged.some((item) => item.id === id)) merged.push(harness)
        }
        pending.clear()
        setList(merged)
        setError(undefined)
      },
      (cause) => {
        if (request !== inflight) return
        loading = false
        pending.clear()
        setError(errorMessage(cause))
      },
    )
  }
  void load()
  onCleanup(
    event.on(HARNESS_UPDATED, (evt) => {
      const harness = (evt.data as { harness?: Harness }).harness
      if (!harness) return
      if (loading) pending.set(harness.id, harness)
      setList((items) => items?.map((item) => (item.id === harness.id ? harness : item)))
    }),
  )
  onCleanup(event.on("provider.updated", () => void load()))
  return { api, list, error, load }
}

export function DialogHarnesses() {
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const dimensions = useTerminalDimensions()
  const { api, list, error } = useHarnesses()
  onMount(() => void api.refresh().catch((cause) => toast.error(cause)))

  const action = (harness: Harness) => {
    if (harness.status === "idle") return harness.idle?.checking ? undefined : "check"
    return undefined
  }

  function choose(harness: Harness) {
    if (harness.status === "idle") {
      if (!harness.idle?.checking) void api.refresh(harness.id).catch((cause) => toast.error(cause))
      toast.show({ variant: "info", message: `Checking ${harness.name}…` })
      return
    }
    toast.show({
      variant: "info",
      message:
        harness.status === "not-installed"
          ? `Install ${harness.name}'s CLI, then restart Mi.`
          : harness.status === "disabled"
            ? `${harness.name} is disabled.`
            : (harness.message ?? `${harness.name} signs in with its own CLI.`),
    })
  }

  const rowWidth = () => Math.max(20, Math.min(dialogWidth("medium"), dimensions().width) - DIALOG_LIST_INSET * 2)

  return (
    <DialogSelect<string>
      title="Harnesses"
      flat={true}
      options={(list() ?? []).map((harness) => {
        const footer = action(harness)
        const budget = Math.max(
          12,
          rowWidth() - stringWidth(harness.name) - 1 - (footer ? stringWidth(footer) + 1 : 0),
        )
        const display = harnessRowDisplay(harness, budget)
        return {
          value: harness.id,
          title: harness.name,
          description: display.description,
          ...(display.detail ? { detail: display.detail } : {}),
          footer,
          onSelect: () => choose(harness),
        }
      })}
      emptyView={
        <box paddingLeft={4} paddingRight={4}>
          <Show
            when={error()}
            fallback={<Spinner color={theme.text.muted}>{list() ? "No harnesses" : "Loading harnesses…"}</Spinner>}
          >
            <text fg={theme.text.feedback.error.base} wrapMode="word">
              {error()}
            </text>
          </Show>
        </box>
      }
    />
  )
}
