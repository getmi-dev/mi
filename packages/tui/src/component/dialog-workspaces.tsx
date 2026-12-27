import { useTerminalDimensions } from "@opentui/solid"
import { TextAttributes } from "@opentui/core"
import { createMemo, createResource, createSignal, onCleanup, onMount, Show } from "solid-js"
import path from "path"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { DIALOG_LIST_INSET, useDialog } from "../ui/dialog"
import { useClient } from "../context/client"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { abbreviateHome } from "../runtime"
import { useTuiPaths } from "../context/runtime"
import { errorMessage } from "../util/error"
import { isRecord } from "../util/record"
import { useToast } from "../ui/toast"
import { Spinner } from "./spinner"
import { DialogWorkspaceFileChanges } from "./dialog-workspace-file-changes"
import { DialogConfirm } from "../ui/dialog-confirm"

/** What the host returns for each linked worktree (`mi.worktree` `list`). */
export type WorktreeItem = {
  directory: string
  repo: string
  branch?: string
  managed: boolean
  dirty: boolean
  unpushed: boolean
  merged: boolean
  busy: boolean
  created?: number
}

/** What the host's worktree cleanup removes, keeps, and did (`mi.worktree` `cleanup`). */
export type WorktreeCleanup = {
  remove: Array<{ directory: string; branch: string; reason: "merged" | "inactive"; deleteBranch: boolean }>
  kept: Array<{ directory: string; reason: "dirty" | "unpushed" | "busy" }>
  removed: string[]
  failed: Array<{ directory: string; error: string }>
}

type WorktreeRow = { type: "worktree"; item: WorktreeItem }
/** The "Clean up" row: removes what `worktrees.cleanup` would (merged branches when it is "never"). */
type CleanupRow = { type: "cleanup" }
type Row = WorktreeRow | CleanupRow

type DialogWorkspacesProps = {
  projectID: string
  initialWorktrees?: ReadonlyArray<WorktreeItem>
  fixture?: boolean
  initialRemoving?: string
}

function statusLabel(item: WorktreeItem): string {
  const flags: string[] = []
  if (item.busy) flags.push("active")
  if (item.dirty) flags.push("dirty")
  if (item.unpushed) flags.push("unpushed")
  if (item.merged) flags.push("merged")
  if (flags.length === 0) flags.push("clean")
  if (!item.managed) flags.push("manual")
  return flags.join(" · ")
}

export function DialogWorkspaces(props: DialogWorkspacesProps) {
  const dialog = useDialog()
  const client = useClient()
  const dimensions = useTerminalDimensions()
  const theme = useTheme().surface("dialog")
  const toast = useToast()
  const paths = useTuiPaths()
  const shortcuts = Keymap.useShortcuts()
  const [working, setWorking] = createSignal(Boolean(props.initialRemoving))
  const [toDelete, setToDelete] = createSignal<string>()
  const [removing, setRemoving] = createSignal(props.initialRemoving)
  const [loadError, setLoadError] = createSignal<unknown>()
  const [cleanup, setCleanup] = createSignal<WorktreeCleanup>()
  onMount(() => dialog.setSize("xlarge"))

  function runCleanup(input: { apply: boolean; manual?: boolean }) {
    return client.api.rpc
      .call({ rpcID: "mi.worktree", method: "cleanup", input: input as never })
      .then((response) => response.output as WorktreeCleanup)
  }

  function reportCleanup(result: WorktreeCleanup) {
    if (result.removed.length)
      toast.show({
        variant: "success",
        message: `Removed ${result.removed.length} ${result.removed.length === 1 ? "worktree" : "worktrees"}`,
      })
    for (const failure of result.failed)
      toast.show({ variant: "error", title: "Failed to remove worktree", message: failure.error })
  }

  function refreshCleanupPreview() {
    return runCleanup({ apply: false, manual: true })
      .then(setCleanup)
      .catch(() => undefined)
  }

  // Opening the dialog runs safe auto-cleanup per `worktrees.cleanup`, then previews what bulk cleanup can remove.
  onMount(() => {
    if (props.fixture || props.initialRemoving) return
    void runCleanup({ apply: true })
      .then((result) => {
        reportCleanup(result)
        if (result.removed.length) void refetch()
      })
      .then(() => refreshCleanupPreview())
      .catch(() => undefined)
  })

  function confirmCleanup() {
    const plan = cleanup()
    if (!plan?.remove.length) return
    const reason = {
      merged: "merged",
      inactive: "unused",
      dirty: "uncommitted changes",
      unpushed: "unpushed commits",
      busy: "session working",
    }
    const lines = [
      ...plan.remove.map(
        (item) =>
          `- ${abbreviateHome(item.directory, paths.home)} (${reason[item.reason]}${item.deleteBranch ? `, deletes ${item.branch}` : ""})`,
      ),
      ...(plan.kept.length
        ? ["", "Kept:", ...plan.kept.map((item) => `- ${abbreviateHome(item.directory, paths.home)} (${reason[item.reason]})`)]
        : []),
    ]
    dialog.replace(() => (
      <DialogConfirm
        title={`Remove ${plan.remove.length} ${plan.remove.length === 1 ? "worktree" : "worktrees"}?`}
        message={lines.join("\n")}
        label={{ confirm: "remove" }}
        onConfirm={() =>
          void runCleanup({ apply: true, manual: true })
            .then(reportCleanup)
            .catch(toast.error)
            .finally(() => dialog.replace(() => <DialogWorkspaces {...props} />))
        }
        onCancel={() => setTimeout(() => dialog.replace(() => <DialogWorkspaces {...props} />))}
      />
    ))
  }

  function reopen(initialRemoving?: string) {
    dialog.replace(() => (
      <DialogWorkspaces {...props} initialWorktrees={worktreeData()} initialRemoving={initialRemoving} />
    ))
  }

  const [worktrees, { refetch }] = createResource(
    () => (props.fixture || props.initialRemoving ? undefined : props.projectID),
    async (_projectID, info): Promise<ReadonlyArray<WorktreeItem> | undefined> => {
      try {
        const response = await client.api.rpc.call({ rpcID: "mi.worktree", method: "list", input: {} as never })
        setLoadError(undefined)
        return (response.output as WorktreeItem[]) ?? []
      } catch (error) {
        setLoadError(error)
        return info.value
      }
    },
  )

  onCleanup(
    client.event.on("worktree.updated", (event) => {
      if (event.data.projectID === props.projectID) {
        void refetch()
        void refreshCleanupPreview()
      }
    }),
  )

  async function refresh() {
    await client.api.worktree.refresh({ projectID: props.projectID })
    await Promise.all([refetch(), refreshCleanupPreview()])
  }

  const worktreeData = createMemo(() => worktrees.latest ?? props.initialWorktrees)
  const showError = createMemo(() => Boolean(loadError()) && !worktreeData())

  const cleanupOptions = createMemo<DialogSelectOption<Row>[]>(() => {
    const count = cleanup()?.remove.length ?? 0
    if (!count || showError()) return []
    return [
      {
        title: `Clean up ${count} ${count === 1 ? "worktree" : "worktrees"}`,
        value: { type: "cleanup" },
        category: "Clean up",
        searchText: "cleanup remove merged prune",
      },
    ]
  })

  const options = createMemo<DialogSelectOption<Row>[]>(() => {
    if (showError()) return []
    const items = worktreeData()
    if (!items?.length) return []

    return items.map((item) => {
      const displayPath = abbreviateHome(item.directory, paths.home)
      const label = item.branch ?? path.basename(item.directory)
      const status = statusLabel(item)
      const deleting = toDelete() === item.directory
      const isRemoving = removing() === item.directory
      const statusColor =
        item.busy || item.dirty
          ? theme.text.feedback.warning.base
          : item.merged
            ? theme.text.feedback.success.base
            : theme.text.muted
      return {
        title: label,
        titleView: isRemoving ? (
          <span style={{ fg: theme.text.feedback.error.base }}>Deleting {displayPath}</span>
        ) : deleting ? (
          <span style={{ fg: theme.text.action.destructive.base }}>
            Press {shortcuts.get("dialog.worktrees.delete")} again to confirm
          </span>
        ) : undefined,
        description: deleting || isRemoving ? undefined : displayPath,
        footer: deleting || isRemoving ? undefined : status,
        footerColor: statusColor,
        bg: deleting ? theme.background.action.destructive.base : undefined,
        value: { type: "worktree", item } as const,
        category: item.managed ? "Mi worktrees" : "Linked worktrees",
        searchText: `${label} ${item.directory} ${status}`,
      }
    })
  })

  async function remove(option: DialogSelectOption<Row>) {
    if (!option.value || option.value.type !== "worktree" || removing()) return
    const target = option.value.item.directory
    if (toDelete() !== target) {
      setToDelete(target)
      return
    }
    setToDelete(undefined)
    setRemoving(target)
    setWorking(true)
    const request = {
      directory: target,
      projectID: props.projectID,
    }
    const error = await client.api.worktree
      .remove({
        ...request,
        force: false,
      })
      .then(
        () => undefined,
        (error) => error,
      )
    if (error) {
      setRemoving(undefined)
      setWorking(false)
      if (isRecord(error) && isRecord(error.data) && error.data.forceRequired === true) {
        const status = await client.api.vcs
          .status({ location: { directory: target } })
          .catch(() => undefined)
        const choice = await DialogWorkspaceFileChanges.show(dialog, status?.data ?? [], {
          title: "Delete worktree?",
          message: "This worktree has file changes. Do you want to delete it anyway?",
          confirm: { title: "delete", key: "d" },
        })
        if (choice !== "yes") {
          reopen()
          return
        }
        reopen(target)
        const forcedError = await client.api.worktree
          .remove({
            ...request,
            force: true,
          })
          .then(
            () => undefined,
            (error) => error,
          )
        if (forcedError) {
          toast.show({
            variant: "error",
            title: "Failed to delete worktree",
            message: errorMessage(forcedError),
          })
          reopen()
          return
        }
        setRemoving(undefined)
        setWorking(false)
        reopen()
        return
      }
      toast.show({
        variant: "error",
        title: "Failed to delete worktree",
        message: errorMessage(error),
      })
      return
    }
    await Promise.all([refetch(), refreshCleanupPreview()])
    setRemoving(undefined)
    setWorking(false)
  }

  const fullHeight = createMemo(() =>
    Math.max(8, Math.min(16, dimensions().height - Math.floor(dimensions().height / 4) - 2)),
  )

  return (
    <box minHeight={showError() ? 5 : fullHeight()}>
      <DialogSelect
        grow
        title="Worktrees"
        titleView={
          <box flexDirection="row" gap={1}>
            <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
              Worktrees
            </text>
            <Show when={working() || worktrees.loading}>
              <Spinner />
            </Show>
          </box>
        }
        renderFilter={!showError()}
        flat={true}
        options={[...options(), ...cleanupOptions()]}
        emptyView={
          showError() ? (
            <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
              <text fg={theme.text.feedback.error.base} attributes={TextAttributes.BOLD}>
                Could not load worktrees
              </text>
              <text fg={theme.text.muted}>{errorMessage(loadError())}</text>
              <text fg={theme.text.muted}>Close and reopen Worktrees to try again.</text>
            </box>
          ) : worktrees.loading ? (
            <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
              <text fg={theme.text.muted}>Loading worktrees…</text>
            </box>
          ) : (
            <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
              <text fg={theme.text.muted}>No linked worktrees</text>
            </box>
          )
        }
        noMatchView={
          <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
            <text fg={theme.text.muted}>No worktrees found</text>
          </box>
        }
        locked={showError() || worktrees.loading || Boolean(removing())}
        onSelect={(option) => {
          if (option.value?.type === "cleanup") confirmCleanup()
        }}
        onMove={() => setToDelete(undefined)}
        actions={
          showError() || props.fixture
            ? []
            : [
                {
                  command: "dialog.worktrees.delete",
                  title: "delete",
                  disabled: (option) => option?.value?.type !== "worktree",
                  onTrigger: remove,
                },
                {
                  command: "dialog.worktrees.refresh",
                  title: "refresh",
                  selection: "none",
                  onTrigger: () => void refresh().catch(toast.error),
                },
              ]
        }
      />
    </box>
  )
}
