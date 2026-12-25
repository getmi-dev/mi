import { createMemo } from "solid-js"
import { useData } from "../context/data"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useRoute } from "../context/route"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"

export function DialogAgent() {
  const data = useData()
  const local = useLocal()
  const location = useLocation()
  const route = useRoute()
  const dialog = useDialog()
  const toast = useToast()

  const presets = createMemo(() =>
    (data.location.agent.list(location.ref) ?? []).filter((item) => !item.hidden && item.mode !== "primary"),
  )

  const options = createMemo(() =>
    presets().map((item) => ({
      value: item.id,
      title: `@${item.id}`,
      description: item.description,
    })),
  )

  return (
    <DialogSelect
      title="Agents"
      searchInTitle
      titlePlaceholder="Search agents (enter starts new session; @name delegates)"
      options={options()}
      onSelect={(option) => {
        const picked = presets().find((item) => item.id === option.value)
        dialog.clear()
        if (!picked) return
        const created = data.session.create({
          location: location.ref ?? data.location.default(),
          agent: picked.id,
          ...(local.permissionMode.pending() ? { metadata: { permissionMode: local.permissionMode.pending() } } : {}),
        })
        void created.request.then(
          () => {
            route.navigate({ type: "session", sessionID: created.id })
          },
          (error) => {
            toast.show({
              title: `Could not start @${picked.id}`,
              message: error instanceof Error ? error.message : String(error),
              variant: "error",
            })
          },
        )
      }}
    />
  )
}
