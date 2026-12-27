// `/instructions` dialog: inspect and sync `~/.config/mi/AGENTS.md` and optional
// `~/.config/mi/AGENTS.<harness>.md` sidecars across every harness's global instructions path.
import os from "node:os"
import path from "node:path"
import { useKeyboard, useRenderer } from "@opentui/solid"
import { createMemo, createSignal, For, onMount, Show } from "solid-js"
import { useConfig } from "../config"
import { useClient } from "../context/client"
import { useTuiTerminalEnvironment } from "../context/runtime"
import { useTheme } from "../context/theme"
import { openFileInEditor } from "../editor"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { resolveUserConfigDisplay } from "../util/config-directories"

type InstructionTargetState =
  | "synced"
  | "stale"
  | "drifted"
  | "missing"
  | "unmanaged"
  | "foreign-symlink"
  | "broken-symlink"
  | "disabled"

interface InstructionTargetStatus {
  readonly id: string
  readonly name: string
  readonly builtin: boolean
  readonly installed: boolean
  readonly enabled: boolean
  readonly configured: "auto" | "enabled" | "disabled" | "custom-path"
  readonly targetPath: string
  readonly sidecarPath: string
  readonly hasSidecar: boolean
  readonly expectedMode: "direct" | "generated"
  readonly expectedLinkTarget: string
  readonly actualLinkTarget?: string
  readonly managed: boolean
  readonly state: InstructionTargetState
  readonly detail?: string
  readonly syncedAt?: number
}

interface InstructionsStatusReport {
  readonly sourcePath: string
  readonly sourceExists: boolean
  readonly generatedDir: string
  readonly sidecars: ReadonlyArray<{ readonly harness: string; readonly path: string; readonly empty: boolean }>
  readonly targets: ReadonlyArray<InstructionTargetStatus>
  readonly driftCount: number
  readonly staleCount: number
  readonly managedBrokenOrDrifted: ReadonlyArray<InstructionTargetStatus>
}

interface InstructionSyncResult {
  readonly actions: ReadonlyArray<{
    readonly id: string
    readonly action: string
    readonly backupPath?: string
    readonly reason?: string
  }>
  readonly status: InstructionsStatusReport
}

function shorten(filePath: string): string {
  const home = os.homedir()
  if (filePath === home) return "~"
  if (filePath.startsWith(home + path.sep)) return `~/${filePath.slice(home.length + 1)}`
  return filePath
}

function badgeLabel(target: InstructionTargetStatus): string {
  if (target.state === "synced") return target.expectedMode === "generated" ? "synced:gen" : "synced"
  if (!target.enabled && target.configured === "auto") return "not-installed"
  return target.state
}

export function DialogInstructions() {
  const client = useClient()
  const config = useConfig()
  const dialog = useDialog()
  const renderer = useRenderer()
  const env = useTuiTerminalEnvironment().variables ?? process.env
  const theme = useTheme().surface("dialog")
  const toast = useToast()

  const [report, setReport] = createSignal<InstructionsStatusReport | undefined>()
  const [selectedIndex, setSelectedIndex] = createSignal(0)
  const [showAll, setShowAll] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")

  const visibleTargets = createMemo(() => {
    const all = report()?.targets ?? []
    if (showAll()) return all
    const filtered = all.filter((t) => t.enabled || t.managed || t.configured === "disabled")
    return filtered.length > 0 ? filtered : all
  })

  const selectedTarget = createMemo(() => {
    const list = visibleTargets()
    if (list.length === 0) return undefined
    const idx = Math.max(0, Math.min(selectedIndex(), list.length - 1))
    return list[idx]
  })

  const loadStatus = async () => {
    setBusy(true)
    setError("")
    try {
      const res = await client.api.rpc.call({ rpcID: "mi.host", method: "instructions.status", input: {} as never })
      const next = res.output as InstructionsStatusReport
      setReport(next)
      const listLen = showAll()
        ? next.targets.length
        : Math.max(1, next.targets.filter((t) => t.enabled || t.managed || t.configured === "disabled").length)
      if (selectedIndex() >= listLen) setSelectedIndex(Math.max(0, listLen - 1))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const runSync = async (input: { harnesses?: string[]; backup?: boolean; force?: boolean }) => {
    setBusy(true)
    setError("")
    try {
      const res = await client.api.rpc.call({
        rpcID: "mi.host",
        method: "instructions.sync",
        input: input as never,
      })
      const result = res.output as InstructionSyncResult
      setReport(result.status)
      const linked = result.actions.filter((a) => a.action === "linked" || a.action === "updated").length
      const skipped = result.actions.filter((a) => a.action === "skipped").length
      if (linked > 0) {
        toast.show({
          variant: "success",
          title: "Instructions synced",
          message: `Synced ${linked} harness${linked === 1 ? "" : "es"}${skipped > 0 ? ` (${skipped} skipped)` : ""}`,
        })
      } else if (skipped > 0) {
        toast.show({
          variant: "warning",
          title: "Targets skipped",
          message: `${skipped} existing target${skipped === 1 ? "" : "s"} need backup & link (press b)`,
        })
      } else {
        toast.show({ variant: "info", message: "All safe targets are already synced" })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const runUnlink = async (harness: string) => {
    setBusy(true)
    setError("")
    try {
      const res = await client.api.rpc.call({
        rpcID: "mi.host",
        method: "instructions.unlink",
        input: { harnesses: [harness] } as never,
      })
      const result = res.output as InstructionSyncResult
      setReport(result.status)
      const removed = result.actions.some((a) => a.action === "unlinked")
      toast.show({
        variant: removed ? "info" : "warning",
        message: removed ? `Unlinked ${harness}` : `Nothing Mi-managed to unlink for ${harness}`,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const runAdopt = async (target: InstructionTargetStatus) => {
    setBusy(true)
    setError("")
    try {
      const res = await client.api.rpc.call({
        rpcID: "mi.host",
        method: "instructions.adopt",
        input: { from: target.id, backup: Boolean(report()?.sourceExists) } as never,
      })
      const adopted = res.output as { readonly sourcePath?: string } | undefined
      const destDisplay = adopted?.sourcePath
        ? shorten(adopted.sourcePath)
        : report()?.sourcePath
          ? shorten(report()!.sourcePath)
          : `${resolveUserConfigDisplay(config.path, env)}/AGENTS.md`
      toast.show({
        variant: "success",
        title: "Adopted instructions",
        message: `Copied ${target.name}'s file into ${destDisplay}`,
      })
      await loadStatus()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const editFile = async (filePath: string) => {
    setBusy(true)
    setError("")
    try {
      await openFileInEditor({ filePath, renderer, env })
      await loadStatus()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  onMount(() => {
    dialog.setSize("large")
    void loadStatus()
  })

  useKeyboard((event) => {
    if (busy()) return
    const list = visibleTargets()
    if (event.name === "escape") {
      event.preventDefault?.()
      dialog.clear()
      return
    }
    if (event.name === "up" || event.name === "k") {
      event.preventDefault?.()
      if (list.length > 0) setSelectedIndex((i) => (i - 1 + list.length) % list.length)
      return
    }
    if (event.name === "down" || event.name === "j") {
      event.preventDefault?.()
      if (list.length > 0) setSelectedIndex((i) => (i + 1) % list.length)
      return
    }
    if (event.name === "r") {
      event.preventDefault?.()
      void loadStatus()
      return
    }
    if (event.name === "a") {
      event.preventDefault?.()
      setShowAll((v) => !v)
      setSelectedIndex(0)
      return
    }
    if (event.name === "s") {
      event.preventDefault?.()
      void runSync({})
      return
    }
    const current = selectedTarget()
    if (event.name === "e" && report()) {
      event.preventDefault?.()
      void editFile(report()!.sourcePath)
      return
    }
    if (event.name === "o" && current) {
      event.preventDefault?.()
      void editFile(current.sidecarPath)
      return
    }
    if (!current) return
    if (event.name === "return" && current.enabled) {
      event.preventDefault?.()
      void runSync({ harnesses: [current.id] })
      return
    }
    if (event.name === "b" && current.enabled) {
      event.preventDefault?.()
      void runSync({ harnesses: [current.id], backup: true })
      return
    }
    if (event.name === "d" && (current.state === "unmanaged" || current.state === "foreign-symlink")) {
      event.preventDefault?.()
      void runAdopt(current)
      return
    }
    if (event.name === "u" && current.managed) {
      event.preventDefault?.()
      void runUnlink(current.id)
    }
  })

  const stateColor = (target: InstructionTargetStatus) => {
    if (target.state === "synced") return theme.text.formfield.selected
    if (target.state === "drifted" || target.state === "broken-symlink") return theme.text.feedback.error.base
    if (target.state === "stale" || target.state === "unmanaged" || target.state === "foreign-symlink") {
      return theme.text.feedback.warning.base
    }
    return theme.text.muted
  }

  const headerDescription = () => {
    const r = report()
    if (!r) return "Loading global AGENTS.md sync status…"
    const src = `${shorten(r.sourcePath)} (${r.sourceExists ? "present" : "missing"})`
    const sidecarNames = r.sidecars.map((s) => path.basename(s.path)).join(", ")
    return sidecarNames ? `Source: ${src} · Sidecars: ${sidecarNames}` : `Source: ${src} · Sidecars: none`
  }

  return (
    <DialogLayout
      header={<DialogHeader title="Global Instructions (AGENTS.md)" description={headerDescription()} onClose={() => dialog.clear()} />}
    >
      <box gap={1}>
        <Show when={error()}>
          <text fg={theme.text.feedback.error.base}>{error()}</text>
        </Show>

        <Show when={report() && !report()!.sourceExists}>
          <text fg={theme.text.feedback.warning.base}>
            {shorten(report()!.sourcePath)} does not exist yet. Press `e` to create it, or select an existing harness and press `d` to adopt it.
          </text>
        </Show>

        <Show
          when={visibleTargets().length > 0}
          fallback={<text fg={theme.text.muted}>{busy() ? "Loading…" : "No harnesses found."}</text>}
        >
          <box gap={0}>
            <For each={visibleTargets()}>
              {(target, idx) => {
                const selected = () => idx() === Math.min(selectedIndex(), visibleTargets().length - 1)
                const badge = () => `[${badgeLabel(target)}]`
                return (
                  <box gap={0}>
                    <box flexDirection="row" gap={1}>
                      <text fg={selected() ? theme.text.formfield.selected : theme.text.muted}>
                        {selected() ? "▸" : " "}
                      </text>
                      <text fg={stateColor(target)}>{badge().padEnd(17)}</text>
                      <text fg={selected() ? theme.text.base : theme.text.muted}>{target.id.padEnd(12)}</text>
                      <text fg={theme.text.muted}>{shorten(target.targetPath)}</text>
                    </box>
                    <Show when={selected() && target.detail}>
                      <text fg={theme.text.muted}>{"    "}{target.detail}</text>
                    </Show>
                  </box>
                )
              }}
            </For>
          </box>
        </Show>

        <box flexDirection="row" gap={2} paddingTop={1}>
          <text fg={theme.text.muted}>
            s sync · b backup+link · d adopt · u unlink · e edit AGENTS.md · o edit sidecar · a {showAll() ? "installed" : "all"} · r refresh
          </text>
        </box>
      </box>
    </DialogLayout>
  )
}
