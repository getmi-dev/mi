// `/skills` dialog: fast skill picker (`Pick` mode) plus one-key skill toggling & cross-harness sync (`Manage` mode).
import os from "node:os"
import path from "node:path"
import { TextAttributes } from "@opentui/core"
import { useKeyboard, useRenderer } from "@opentui/solid"
import { createMemo, createResource, createSignal, For, Match, onMount, Show, Switch } from "solid-js"
import type { LocationRef } from "@opencode/client"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useTuiTerminalEnvironment } from "../context/runtime"
import { useTheme } from "../context/theme"
import { openFileInEditor } from "../editor"
import { DIALOG_LIST_INSET, DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import type { SkillOrigin } from "../util/slash-commands"

export type DialogSkillMode = "pick" | "manage" | "harnesses"

export type DialogSkillProps = {
  location?: LocationRef
  initialMode?: DialogSkillMode
  onSelect: (skill: string) => void
}

interface ManagedSkillEntry {
  readonly name: string
  readonly kind: "builtin" | "user"
  readonly description?: string
  readonly enabled: boolean
  readonly path: string
  readonly sourceLinkPath: string
  readonly state: string
  readonly managed: boolean
  readonly detail?: string
}

interface SkillHarnessStatus {
  readonly id: string
  readonly name: string
  readonly builtin: boolean
  readonly installed: boolean
  readonly enabled: boolean
  readonly configured: "auto" | "enabled" | "disabled" | "custom-path"
  readonly mode: "native" | "via-claude" | "symlink" | "disabled"
  readonly targetDir: string
  readonly state: string
  readonly syncedCount: number
  readonly pendingCount: number
  readonly conflictCount: number
  readonly brokenCount: number
  readonly staleCount: number
  readonly localSkills: ReadonlyArray<{ readonly name: string; readonly path: string; readonly duplicate: boolean }>
  readonly detail?: string
}

interface SkillsStatusReport {
  readonly sourceDir: string
  readonly sourceExists: boolean
  readonly skills: ReadonlyArray<ManagedSkillEntry>
  readonly harnesses: ReadonlyArray<SkillHarnessStatus>
  readonly driftCount: number
  readonly staleCount: number
  readonly pendingCount: number
}

interface SkillSyncResult {
  readonly actions: ReadonlyArray<{ readonly target: string; readonly skill: string; readonly action: string; readonly reason?: string }>
  readonly status: SkillsStatusReport
}

interface SkillToggleResult {
  readonly name: string
  readonly kind: "builtin" | "user"
  readonly enabled: boolean
  readonly status: SkillsStatusReport
}

function shorten(filePath: string): string {
  const home = os.homedir()
  if (filePath === home) return "~"
  if (filePath.startsWith(home + path.sep)) return `~/${filePath.slice(home.length + 1)}`
  return filePath
}

function originTag(origin: SkillOrigin | undefined): string | undefined {
  switch (origin) {
    case "builtin":
      return "mi"
    case "shared":
      return "shared"
    case "project":
      return "project"
    case "harness":
      return "harness"
    default:
      return undefined
  }
}

export function DialogSkill(props: DialogSkillProps) {
  const dialog = useDialog()
  const client = useClient()
  const data = useData()
  const renderer = useRenderer()
  const env = useTuiTerminalEnvironment().variables ?? process.env
  const theme = useTheme()
  const surface = theme.surface("dialog")
  const toast = useToast()

  dialog.setSize("large")

  const [mode, setMode] = createSignal<DialogSkillMode>(props.initialMode ?? "pick")
  const [loadError, setLoadError] = createSignal<unknown>()
  const [report, setReport] = createSignal<SkillsStatusReport | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [manageError, setManageError] = createSignal("")
  const [selectedHarnessIndex, setSelectedHarnessIndex] = createSignal(0)
  const [showAllHarnesses, setShowAllHarnesses] = createSignal(false)

  const [skills, { refetch: refetchSkills }] = createResource(() =>
    Promise.resolve()
      .then(async () => {
        const current = data.location.skill.list(props.location)
        if (current) return current
        await data.location.skill.sync(props.location)
        return data.location.skill.list(props.location) ?? []
      })
      // Catch so the rejected resource never reaches the memo below: reading
      // skills() in an errored state re-throws and tears down the dialog.
      .catch((error) => {
        setLoadError(error)
        return undefined
      }),
  )

  const refreshCatalog = async () => {
    await data.location.skill.sync(props.location).catch(() => undefined)
    await refetchSkills()
  }

  const loadStatus = async () => {
    setBusy(true)
    setManageError("")
    try {
      const res = await client.api.rpc.call({ rpcID: "mi.host", method: "skills.status", input: {} as never })
      setReport(res.output as SkillsStatusReport)
    } catch (err) {
      setManageError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const switchMode = (next: DialogSkillMode) => {
    setMode(next)
    if (next !== "pick" && !report()) {
      void loadStatus()
    }
  }

  onMount(() => {
    if (mode() !== "pick") void loadStatus()
  })

  const runToggle = async (entry: ManagedSkillEntry) => {
    if (busy()) return
    setBusy(true)
    setManageError("")
    try {
      const res = await client.api.rpc.call({
        rpcID: "mi.host",
        method: "skills.toggle",
        input: { name: entry.name } as never,
      })
      const result = res.output as SkillToggleResult
      setReport(result.status)
      toast.show({
        variant: result.enabled ? "success" : "info",
        message: `${result.enabled ? "Enabled" : "Disabled"} ${result.name}`,
      })
      void refreshCatalog()
    } catch (err) {
      setManageError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const runSync = async (input: { harnesses?: string[]; backup?: boolean; force?: boolean }) => {
    if (busy()) return
    setBusy(true)
    setManageError("")
    try {
      const res = await client.api.rpc.call({
        rpcID: "mi.host",
        method: "skills.sync",
        input: input as never,
      })
      const result = res.output as SkillSyncResult
      setReport(result.status)
      const changed = result.actions.filter((a) => a.action === "linked" || a.action === "updated" || a.action === "pruned").length
      const skipped = result.actions.filter((a) => a.action === "skipped").length
      if (changed > 0) {
        toast.show({
          variant: "success",
          title: "Skills synced",
          message: `Updated ${changed} link${changed === 1 ? "" : "s"}${skipped > 0 ? ` (${skipped} skipped)` : ""}`,
        })
      } else if (skipped > 0) {
        toast.show({
          variant: "warning",
          title: "Skills skipped",
          message: `${skipped} existing target${skipped === 1 ? "" : "s"} need backup + link (press b in Harnesses)`,
        })
      } else {
        toast.show({ variant: "info", message: "All enabled skills and harnesses are already synced" })
      }
      void refreshCatalog()
    } catch (err) {
      setManageError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const runAdopt = async (harness: SkillHarnessStatus) => {
    if (busy()) return
    setBusy(true)
    setManageError("")
    try {
      const res = await client.api.rpc.call({
        rpcID: "mi.host",
        method: "skills.adopt",
        input: { from: harness.id, backup: true } as never,
      })
      const adopted = res.output as ReadonlyArray<{ name: string; status: SkillsStatusReport }>
      if (adopted.length > 0) setReport(adopted[adopted.length - 1]!.status)
      toast.show({
        variant: "success",
        title: "Adopted skills",
        message: `Adopted ${adopted.length} skill${adopted.length === 1 ? "" : "s"} from ${harness.name} into shared source`,
      })
      void refreshCatalog()
    } catch (err) {
      setManageError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const runUnlink = async (harness: SkillHarnessStatus) => {
    if (busy()) return
    setBusy(true)
    setManageError("")
    try {
      const res = await client.api.rpc.call({
        rpcID: "mi.host",
        method: "skills.unlink",
        input: { harnesses: [harness.id], includeBuiltins: false } as never,
      })
      const result = res.output as SkillSyncResult
      setReport(result.status)
      const removed = result.actions.filter((a) => a.action === "unlinked").length
      toast.show({
        variant: removed > 0 ? "info" : "warning",
        message: removed > 0 ? `Unlinked ${removed} Mi-managed skill${removed === 1 ? "" : "s"} from ${harness.name}` : `No Mi-managed symlinks in ${harness.name}`,
      })
      void refreshCatalog()
    } catch (err) {
      setManageError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const editSkill = async (entry: ManagedSkillEntry) => {
    if (busy()) return
    setBusy(true)
    setManageError("")
    try {
      const skillFile = path.join(entry.path, "SKILL.md")
      await openFileInEditor({ filePath: skillFile, renderer, env })
      await loadStatus()
      void refreshCatalog()
    } catch (err) {
      setManageError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  // ── Pick mode options ──────────────────────────────────────────────────────────────────────

  const showError = createMemo(() => Boolean(loadError()))

  const pickOptions = createMemo<DialogSelectOption<string>[]>(() => {
    if (showError()) return []
    const list = skills() ?? []
    const maxWidth = Math.max(0, ...list.map((s) => s.name.length))
    return list.map((skill) => {
      const tag = originTag((skill as { origin?: SkillOrigin }).origin)
      return {
        title: skill.name.padEnd(maxWidth),
        description: skill.description?.replace(/\s+/g, " ").trim(),
        ...(tag ? { footer: tag } : {}),
        value: skill.id,
        onSelect: () => {
          props.onSelect(skill.id)
          dialog.clear()
        },
      }
    })
  })

  // ── Manage -> Skills toggle options ────────────────────────────────────────────────────────

  const manageDescription = createMemo(() => {
    const r = report()
    if (!r) return "Loading skills & sync status…"
    const builtins = r.skills.filter((s) => s.kind === "builtin")
    const users = r.skills.filter((s) => s.kind === "user")
    const onBuiltins = builtins.filter((s) => s.enabled).length
    const onUsers = users.filter((s) => s.enabled).length
    const extra = r.pendingCount > 0 || r.staleCount > 0 || r.driftCount > 0 ? " · sync pending" : ""
    return `${shorten(r.sourceDir)} · ${onBuiltins}/${builtins.length} built-in · ${onUsers}/${users.length} shared${extra}`
  })

  const manageSkillOptions = createMemo<DialogSelectOption<ManagedSkillEntry>[]>(() => {
    const list = report()?.skills ?? []
    const maxWidth = Math.max(12, ...list.map((s) => s.name.length))
    return list.map((entry) => {
      const flag = entry.enabled ? "[on ]" : "[off]"
      const kind = entry.kind === "builtin" ? "mi" : "user"
      const stateSuffix =
        entry.state === "missing" || entry.state === "stale" || entry.state === "shadowed" ? ` · ${entry.state}` : ""
      return {
        title: `${flag} ${entry.name.padEnd(maxWidth)}`,
        description: entry.description?.replace(/\s+/g, " ").trim(),
        footer: `${kind}${stateSuffix}`,
        footerColor: entry.enabled ? surface.text.formfield.selected : surface.text.muted,
        fg: entry.enabled ? surface.text.base : surface.text.muted,
        category: entry.kind === "builtin" ? "Built-in Mi skills" : "Shared skills (~/.agents/skills)",
        searchText: `${entry.name} ${entry.kind} ${entry.enabled ? "enabled on" : "disabled off"} ${entry.description ?? ""}`,
        value: entry,
        onSelect: () => {
          void runToggle(entry)
        },
      }
    })
  })

  // ── Manage -> Harnesses view ───────────────────────────────────────────────────────────────

  const visibleHarnesses = createMemo(() => {
    const all = report()?.harnesses ?? []
    if (showAllHarnesses()) return all
    const filtered = all.filter((h) => h.enabled || h.configured === "disabled" || h.localSkills.length > 0)
    return filtered.length > 0 ? filtered : all
  })

  const selectedHarness = createMemo(() => {
    const list = visibleHarnesses()
    if (list.length === 0) return undefined
    const idx = Math.max(0, Math.min(selectedHarnessIndex(), list.length - 1))
    return list[idx]
  })

  useKeyboard((event) => {
    if (mode() !== "harnesses" || busy()) return
    const list = visibleHarnesses()
    if (event.name === "escape") {
      event.preventDefault?.()
      dialog.clear()
      return
    }
    if (event.name === "tab") {
      event.preventDefault?.()
      switchMode("pick")
      return
    }
    if (event.name === "h" || event.name === "left") {
      event.preventDefault?.()
      switchMode("manage")
      return
    }
    if (event.name === "up" || event.name === "k") {
      event.preventDefault?.()
      if (list.length > 0) setSelectedHarnessIndex((i) => (i - 1 + list.length) % list.length)
      return
    }
    if (event.name === "down" || event.name === "j") {
      event.preventDefault?.()
      if (list.length > 0) setSelectedHarnessIndex((i) => (i + 1) % list.length)
      return
    }
    if (event.name === "r") {
      event.preventDefault?.()
      void loadStatus()
      return
    }
    if (event.name === "a") {
      event.preventDefault?.()
      setShowAllHarnesses((v) => !v)
      setSelectedHarnessIndex(0)
      return
    }
    if (event.name === "s") {
      event.preventDefault?.()
      void runSync({})
      return
    }
    const current = selectedHarness()
    if (!current) return
    if (event.name === "return" && current.mode === "symlink") {
      event.preventDefault?.()
      void runSync({ harnesses: [current.id] })
      return
    }
    if (event.name === "b" && current.mode === "symlink") {
      event.preventDefault?.()
      void runSync({ harnesses: [current.id], backup: true })
      return
    }
    if (event.name === "d" && current.localSkills.some((s) => !s.duplicate)) {
      event.preventDefault?.()
      void runAdopt(current)
      return
    }
    if (event.name === "u" && current.mode === "symlink") {
      event.preventDefault?.()
      void runUnlink(current)
    }
  })

  const harnessStateColor = (harness: SkillHarnessStatus) => {
    if (harness.state === "synced" || harness.state === "native" || harness.state === "via-claude") {
      return surface.text.formfield.selected
    }
    if (harness.state === "broken-symlink" || harness.state === "drifted") return surface.text.feedback.error.base
    if (harness.state === "pending" || harness.state === "stale" || harness.state === "unmanaged") {
      return surface.text.feedback.warning.base
    }
    return surface.text.muted
  }

  return (
    <Switch>
      <Match when={mode() === "pick"}>
        <DialogSelect
          title="Skills"
          options={pickOptions()}
          renderFilter={!showError() && !skills.loading}
          locked={showError() || skills.loading}
          actions={[
            {
              command: "skills.manage",
              title: "manage & toggle",
              bind: "tab",
              selection: "none",
              group: "secondary",
              onTrigger: () => switchMode("manage"),
            },
          ]}
          emptyView={
            <Switch
              fallback={
                <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
                  <text fg={theme.text.muted}>No skills available (press Tab to manage & sync skills)</text>
                </box>
              }
            >
              <Match when={showError()}>
                <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
                  <text fg={theme.text.feedback.error.base} attributes={TextAttributes.BOLD}>
                    Could not load skills
                  </text>
                  <text fg={theme.text.muted}>{errorMessage(loadError())}</text>
                  <text fg={theme.text.muted}>Close and reopen Skills to try again.</text>
                </box>
              </Match>
              <Match when={skills.loading}>
                <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
                  <text fg={theme.text.muted}>Loading skills…</text>
                </box>
              </Match>
            </Switch>
          }
          noMatchView={
            <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
              <text fg={theme.text.muted}>No skills found</text>
            </box>
          }
        />
      </Match>

      <Match when={mode() === "manage"}>
        <DialogSelect
          title="Manage Skills"
          description={manageError() || manageDescription()}
          options={manageSkillOptions()}
          preserveSelection
          locked={busy() && !report()}
          actions={[
            {
              command: "skills.toggle",
              title: (opt) => (opt?.value.enabled ? "disable" : "enable"),
              bind: "space",
              selection: "required",
              group: "primary",
              onTrigger: (opt) => void runToggle(opt.value),
            },
            {
              command: "skills.sync",
              title: "sync",
              bind: "ctrl+s",
              selection: "none",
              group: "secondary",
              onTrigger: () => void runSync({}),
            },
            {
              command: "skills.edit",
              title: "edit",
              bind: "ctrl+e",
              selection: "required",
              group: "secondary",
              onTrigger: (opt) => void editSkill(opt.value),
            },
            {
              command: "skills.harnesses",
              title: "harnesses",
              bind: "ctrl+h",
              selection: "none",
              group: "secondary",
              onTrigger: () => switchMode("harnesses"),
            },
            {
              command: "skills.pick",
              title: "pick",
              bind: "tab",
              selection: "none",
              group: "secondary",
              onTrigger: () => switchMode("pick"),
            },
          ]}
          emptyView={
            <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
              <text fg={theme.text.muted}>{busy() ? "Loading skills…" : "No skills found"}</text>
            </box>
          }
          noMatchView={
            <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
              <text fg={theme.text.muted}>No matching skills</text>
            </box>
          }
        />
      </Match>

      <Match when={mode() === "harnesses"}>
        <DialogLayout
          header={
            <DialogHeader
              title="Skills · Harness Sync"
              description={manageDescription()}
              onClose={() => dialog.clear()}
            />
          }
        >
          <box gap={1}>
            <Show when={manageError()}>
              <text fg={surface.text.feedback.error.base}>{manageError()}</text>
            </Show>

            <Show
              when={visibleHarnesses().length > 0}
              fallback={<text fg={surface.text.muted}>{busy() ? "Loading…" : "No harnesses found."}</text>}
            >
              <box gap={0}>
                <For each={visibleHarnesses()}>
                  {(harness, idx) => {
                    const selected = () => idx() === Math.min(selectedHarnessIndex(), visibleHarnesses().length - 1)
                    const badge = () => `[${harness.state}]`
                    const adoptableCount = () => harness.localSkills.filter((s) => !s.duplicate).length
                    return (
                      <box gap={0}>
                        <box flexDirection="row" gap={1}>
                          <text fg={selected() ? surface.text.formfield.selected : surface.text.muted}>
                            {selected() ? "▸" : " "}
                          </text>
                          <text fg={harnessStateColor(harness)}>{badge().padEnd(16)}</text>
                          <text fg={selected() ? surface.text.base : surface.text.muted}>{harness.id.padEnd(12)}</text>
                          <text fg={surface.text.muted}>{shorten(harness.targetDir)}</text>
                        </box>
                        <Show when={selected() && (harness.detail || adoptableCount() > 0)}>
                          <text fg={surface.text.muted}>
                            {"    "}
                            {[
                              harness.detail,
                              adoptableCount() > 0
                                ? `${adoptableCount()} local skill${adoptableCount() === 1 ? "" : "s"} to adopt (press d)`
                                : undefined,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </text>
                        </Show>
                      </box>
                    )
                  }}
                </For>
              </box>
            </Show>

            <box flexDirection="row" gap={2} paddingTop={1}>
              <text fg={surface.text.muted}>
                s sync · b backup+link · d adopt · u unlink · a {showAllHarnesses() ? "installed" : "all"} · r refresh · h skills · tab pick
              </text>
            </box>
          </box>
        </DialogLayout>
      </Match>
    </Switch>
  )
}
