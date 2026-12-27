// `/plugins` (and `/trust`) dialog: inspect loaded plugins, drop-in custom tools, and manage
// content-hash-pinned repository trust for `.mi/plugins/` and `.mi/tools/`.
import { useKeyboard } from "@opentui/solid"
import { createSignal, For, onMount, Show } from "solid-js"
import { useConfig } from "../config"
import { useClient } from "../context/client"
import { useTuiTerminalEnvironment } from "../context/runtime"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { resolveUserConfigDisplay } from "../util/config-directories"

interface TrustChange {
  readonly path: string
  readonly reason: "added" | "modified" | "removed"
}

interface ProjectTrustStatus {
  readonly project: string
  readonly state: "none" | "trusted" | "untrusted" | "changed"
  readonly files: ReadonlyArray<string>
  readonly changes: ReadonlyArray<TrustChange>
  readonly trustedAt?: number
}

interface PluginSummary {
  readonly id: string
  readonly name: string
  readonly version?: string
  readonly description?: string
  readonly scope: "user" | "project"
  readonly kind: "plugin" | "tool"
  readonly path: string
  readonly status: "active" | "untrusted" | "disabled" | "failed"
  readonly error?: string
  readonly features: { readonly host: boolean; readonly tui: boolean }
  readonly tools: ReadonlyArray<{ readonly name: string; readonly title?: string; readonly description: string }>
}

interface PluginInventory {
  readonly project?: string
  readonly trust: ProjectTrustStatus
  readonly plugins: ReadonlyArray<PluginSummary>
}

export function DialogPlugins() {
  const client = useClient()
  const config = useConfig()
  const dialog = useDialog()
  const env = useTuiTerminalEnvironment().variables ?? process.env
  const theme = useTheme().surface("dialog")
  const toast = useToast()
  const userConfigDir = () => resolveUserConfigDisplay(config.path, env)

  const [inventory, setInventory] = createSignal<PluginInventory | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")

  const refresh = async (method: "plugin.list" | "plugin.reload" | "plugin.trust.approve" | "plugin.trust.revoke" = "plugin.list") => {
    setBusy(true)
    setError("")
    try {
      const res = await client.api.rpc.call({ rpcID: "mi.host", method, input: {} as never })
      setInventory(res.output as PluginInventory)
      if (method === "plugin.trust.approve") toast.show({ title: "Project trusted", message: "Approved .mi/plugins and .mi/tools hashes", variant: "success" })
      if (method === "plugin.trust.revoke") toast.show({ title: "Trust revoked", message: "Project plugins and tools are now disabled", variant: "warning" })
      if (method === "plugin.reload") toast.show({ title: "Plugins reloaded", message: "Host plugins and tools refreshed", variant: "info" })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  onMount(() => {
    dialog.setSize("large")
    void refresh("plugin.list")
  })

  const trust = () => inventory()?.trust
  const canApprove = () => trust()?.state === "untrusted" || trust()?.state === "changed"
  const canRevoke = () => trust()?.state === "trusted"

  useKeyboard((event) => {
    if (busy()) return
    if (event.name === "escape") {
      event.preventDefault?.()
      dialog.clear()
      return
    }
    if (event.name === "a" && canApprove()) {
      event.preventDefault?.()
      void refresh("plugin.trust.approve")
      return
    }
    if (event.name === "x" && canRevoke()) {
      event.preventDefault?.()
      void refresh("plugin.trust.revoke")
      return
    }
    if (event.name === "r") {
      event.preventDefault?.()
      void refresh("plugin.reload")
    }
  })

  return (
    <DialogLayout
      header={
        <DialogHeader
          title="Plugins, Custom Tools & Project Trust"
          description={`User: ${userConfigDir()}/{plugins,tools} · Project: .mi/{plugins,tools} (hash-pinned trust)`}
          onClose={() => dialog.clear()}
        />
      }
    >
      <box gap={1}>
        <Show when={error()}>
          <text fg={theme.text.feedback.error.base}>{error()}</text>
        </Show>

        <Show when={trust() && trust()!.state !== "none"}>
          <box gap={0} paddingLeft={1} borderColor={canApprove() ? theme.text.feedback.warning.base : theme.border.base}>
            <text fg={canApprove() ? theme.text.feedback.warning.base : theme.text.formfield.selected}>
              Project code trust: {trust()!.state.toUpperCase()} ({trust()!.files.length} file{trust()!.files.length === 1 ? "" : "s"})
            </text>
            <Show when={trust()!.changes.length > 0}>
              <For each={trust()!.changes.slice(0, 8)}>
                {(change) => (
                  <text fg={theme.text.muted}>
                    {"  "}[{change.reason}] {change.path}
                  </text>
                )}
              </For>
              <text fg={theme.text.feedback.warning.base}>Press `a` to approve these exact file hashes and enable project plugins/tools.</text>
            </Show>
          </box>
        </Show>

        <Show
          when={(inventory()?.plugins.length ?? 0) > 0}
          fallback={
            <text fg={theme.text.muted}>
              {busy()
                ? "Loading plugins…"
                : `No custom tools or plugins found. Drop a .ts file in ${userConfigDir()}/tools/ or a plugin folder in ${userConfigDir()}/plugins/.`}
            </text>
          }
        >
          <box gap={1}>
            <For each={inventory()!.plugins}>
              {(plugin) => {
                const badgeColor = () =>
                  plugin.status === "active"
                    ? theme.text.formfield.selected
                    : plugin.status === "failed"
                      ? theme.text.feedback.error.base
                      : theme.text.feedback.warning.base
                const features = [plugin.features.host ? "host" : "", plugin.features.tui ? "tui" : ""].filter(Boolean).join("+")
                return (
                  <box gap={0}>
                    <box flexDirection="row" gap={1}>
                      <text fg={badgeColor()}>[{plugin.status}]</text>
                      <text fg={theme.text.base}>{plugin.name}</text>
                      <text fg={theme.text.muted}>
                        ({plugin.kind} · {plugin.scope}
                        {features ? ` · ${features}` : ""})
                      </text>
                    </box>
                    <Show when={plugin.description}>
                      <text fg={theme.text.muted}>{"  "}{plugin.description}</text>
                    </Show>
                    <Show when={plugin.tools.length > 0}>
                      <text fg={theme.text.muted}>
                        {"  "}tools: {plugin.tools.map((t) => `mi_${t.name}`).join(", ")}
                      </text>
                    </Show>
                    <Show when={plugin.error}>
                      <text fg={theme.text.feedback.error.base}>{"  "}error: {plugin.error}</text>
                    </Show>
                  </box>
                )
              }}
            </For>
          </box>
        </Show>
      </box>
    </DialogLayout>
  )
}
