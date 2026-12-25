// Mi: a session's permission mode decides what happens to actions no permission rule matches (rules in
// config.json `permissions` and `.mi/permissions.json` always win). The bridge keeps it in
// `SessionInfo.metadata.permissionMode` and applies `metadata.permissionMode` on session create and update.
import type { SessionInfo } from "@opencode/client"

export const PermissionModes = [
  { id: "ask", title: "Ask", label: "ask", description: "Ask before commands, edits and web access; reads in the project are free" },
  { id: "accept-edits", title: "Accept edits", label: "accept edits", description: "Also allow edits in the project" },
  { id: "full-access", title: "Full access", label: "full access", description: "Allow everything no rule denies or asks for" },
] as const

export type PermissionMode = (typeof PermissionModes)[number]["id"]

export function permissionModeOf(value: unknown): PermissionMode | undefined {
  if (typeof value !== "string") return undefined
  return PermissionModes.find((mode) => mode.id === value)?.id
}

export function sessionPermissionMode(session: Pick<SessionInfo, "metadata"> | undefined): PermissionMode | undefined {
  return permissionModeOf(session?.metadata?.permissionMode)
}

export function permissionModeLabel(mode: PermissionMode | undefined) {
  return PermissionModes.find((item) => item.id === mode)?.label
}
