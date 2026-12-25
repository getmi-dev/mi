// Mi: picks the permission mode of the open session, or of the next new one.
import { useLocal } from "../context/local"
import { useRoute } from "../context/route"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { PermissionModes, type PermissionMode } from "../util/permission-mode"

export function DialogPermissionMode() {
  const local = useLocal()
  const route = useRoute()
  const dialog = useDialog()
  const toast = useToast()
  const sessionID = route.data.type === "session" ? route.data.sessionID : undefined

  return (
    <DialogSelect<PermissionMode>
      title="Select mode"
      flat={true}
      current={local.permissionMode.current(sessionID)}
      options={PermissionModes.map((mode) => ({ value: mode.id, title: mode.title, description: mode.description }))}
      onSelect={(option) => {
        dialog.clear()
        void local.permissionMode.set(option.value, sessionID).catch(toast.error)
      }}
    />
  )
}
