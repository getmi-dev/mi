/** @jsxImportSource @opentui/solid */
import type { FileDiffInfo, LocationRef } from "@opencode/client"
import type { Vcs } from "@opencode/schema/vcs"
import { Plugin } from "@opencode/plugin/tui"
import type { KeymapCommand, PanelInput, Route } from "@opencode/plugin/tui/context"
import {
  MouseButton,
  TextAttributes,
  type BoxRenderable,
  type RGBA,
  type MouseEvent,
  type ScrollBoxRenderable,
} from "@opentui/core"
import { filetype } from "../../util/filetype"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js"
import { DiffViewerFileTree } from "./diff-viewer-file-tree"
import { DiffFileMenu } from "./diff-viewer-file-menu"
import { DiffViewerImage, isDiffImageFile } from "./diff-viewer-image"
import { DIALOG_LIST_INSET, DialogHeader, DialogLayout } from "../../ui/dialog"
import { DialogPrompt } from "../../ui/dialog-prompt"
import { DialogSelect } from "../../ui/dialog-select"
import { EmptyBorder } from "../../ui/border"
import { SESSION_PANEL_SPLIT_MIN_WIDTH } from "../../ui/layout"
import { FilePath } from "../../ui/file-path"
import { getScrollAcceleration } from "../../util/scroll"
import { createDebouncedSignal } from "../../util/signal"
import { type DiffSource, useConfig } from "../../config"
import { locationKey } from "../../context/data"
import { useTheme, useThemes } from "../../context/theme"
import { PatchDiff, type PatchDiffRef } from "../../component/patch-diff"
import {
  buildFileCursorRows,
  commentLocationKey,
  cursorRowMatchesKey,
  formatCommentRef,
  formatLineLabel,
  formatReviewCommentsPrompt,
  parsePatchLines,
  patchAnchorKeys,
  resolveCursorRowLine,
  resolvePatchLineAtRow,
  sortReviewComments,
  type DiffCommentLine,
  type DiffCursorRow,
  type DiffReviewComment,
} from "./diff-viewer-comments"
import {
  DiffViewerCommentsOverview,
  InlineCommentCard,
  InlineCommentComposer,
} from "./diff-viewer-comment-ui"
import {
  allExpandedFileTreeDirectories,
  buildFileTree,
  fileTreeFileSelection,
  type FileTreeRow,
  flattenFileTree,
  movePatchFileIndex,
  orderedPatchFileIndexes,
  showDiffViewerFileTree,
  singlePatchFileIndex,
  toggleFileTreeDirectory,
} from "./diff-viewer-file-tree-utils"

const ROUTE = "diff"
const MIN_SPLIT_WIDTH = 100
const FILE_TREE_MIN_WIDTH = 30
const FILE_TREE_MAX_WIDTH = 40
const FULL_INSET = 2
// The full layout keeps its file tree and inset cards only while its patches stay as wide as the narrowest docked
// panel, an equal split at the host's split threshold. Narrower full screens use the compact panel layout.
const FULL_LAYOUT_MIN_WIDTH = FILE_TREE_MIN_WIDTH + FULL_INSET * 2 + Math.floor(SESSION_PANEL_SPLIT_MIN_WIDTH / 2)
const FILE_HEADER_HEIGHT = 2
const VCS_DIFF_CONTEXT_LINES = 12
type DiffMode = DiffSource
type DiffView = "split" | "unified"
type SelectedHunk = { readonly fileIndex: number; readonly hunkIndex: number; readonly scrollTop: number }
type FileMenuState = { readonly fileIndex: number; readonly x: number; readonly y: number }

export type DiffFile = {
  readonly file: string
  readonly patch?: string
  readonly additions: number
  readonly deletions: number
  readonly status: "added" | "deleted" | "modified"
}

const normalizeDiffs = (diffs: readonly FileDiffInfo[]): DiffFile[] =>
  diffs.map((item) => ({
    file: item.file,
    patch: item.patch,
    additions: item.additions,
    deletions: item.deletions,
    status: item.status,
  }))

function storedView(value: unknown): DiffView | undefined {
  if (value === "split" || value === "unified") return value
}

const DIFF_SOURCES = {
  branch: { label: "All", description: "Branch + local changes" },
  committed: { label: "Committed", description: "Branch commits only" },
  working: { label: "Uncommitted", description: "Local changes only" },
  turn: { label: "Last turn", description: "Latest session turn" },
} satisfies Record<DiffMode, { label: string; description: string }>

const VCS_SOURCES = ["branch", "committed", "working"] as const

const needsBase = (mode: DiffMode) => mode === "branch" || mode === "committed"

function DiffViewer(props: {
  context: Plugin.Context
  sessionID?: string
  initialMode?: DiffMode
  panel?: PanelInput
  onClose: () => void
}) {
  const config = useConfig()
  const [memory, updateMemory] = props.context.storage.memory<{
    source?: DiffMode
    bases: Record<string, string>
    comments?: Record<string, DiffReviewComment[]>
  }>("review", { initial: { bases: {}, comments: {} } })
  const sessionID = () => props.sessionID
  const sources = (): readonly DiffMode[] => (sessionID() ? [...VCS_SOURCES, "turn"] : VCS_SOURCES)
  const initialMode = props.initialMode ?? memory.source ?? config.data.diffs?.source ?? "branch"
  const [mode, setMode] = createSignal(sources().includes(initialMode) ? initialMode : "branch")
  const location = createMemo(
    () => {
      const id = sessionID()
      return id
        ? (props.context.data.session.get(id)?.location ?? props.context.data.location.default())
        : props.context.data.location.default()
    },
    undefined,
    { equals: (a, b) => a.directory === b.directory },
  )
  const commentScope = () => sessionID() ?? locationKey(location())
  const reviewComments = createMemo<readonly DiffReviewComment[]>(() => memory.comments?.[commentScope()] ?? [])
  const setReviewComments = (updater: (current: readonly DiffReviewComment[]) => DiffReviewComment[]) => {
    const scope = commentScope()
    updateMemory((draft) => {
      draft.comments ??= {}
      draft.comments[scope] = updater(draft.comments[scope] ?? [])
    })
  }
  const submitReviewComments = async (comments: readonly DiffReviewComment[], fileOrder: readonly string[]) => {
    const targetSession = sessionID()
    if (!targetSession) {
      props.context.ui.toast.show({
        variant: "warning",
        message: "Open /diff inside a session to send review comments to the agent.",
      })
      return false
    }
    const text = formatReviewCommentsPrompt(comments, fileOrder)
    const dataSession = props.context.data.session as unknown as {
      prompt?: (input: { sessionID: string; text: string }) => Promise<unknown>
    }
    try {
      if (typeof dataSession.prompt === "function") {
        await dataSession.prompt({ sessionID: targetSession, text })
      } else {
        await props.context.client.session.prompt({ sessionID: targetSession, text })
      }
      setReviewComments(() => [])
      props.context.ui.toast.show({
        variant: "success",
        message: `Sent ${comments.length} review ${comments.length === 1 ? "comment" : "comments"} to agent`,
      })
      return true
    } catch (cause) {
      props.context.ui.toast.show({
        variant: "error",
        message: `Failed to send review comments: ${cause instanceof Error ? cause.message : String(cause)}`,
      })
      return false
    }
  }
  const baseKey = createMemo(() =>
    JSON.stringify([locationKey(location()), props.context.data.location.vcs.info(location())?.branch.current]),
  )
  const selectedBase = () => memory.bases[baseKey()]
  // Mode changes share the same lazy base lookup until this viewer is closed.
  const bases = new Map<string, ReturnType<Plugin.Context["client"]["vcs"]["base"]>>()
  const [reportedBases, setReportedBases] = createSignal<ReadonlyMap<string, Vcs.Base | null>>(new Map())
  const loadBase = (location: LocationRef, key: string) => {
    const cached = bases.get(key)
    if (cached) return cached
    const pending = props.context.client.vcs.base({ location }).then((result) => {
      setReportedBases((known) => new Map(known).set(key, result.data))
      return result
    })
    bases.set(key, pending)
    return pending
  }
  const diffInput = createMemo(() => {
    const current = mode()
    const id = sessionID()
    if (current === "turn" && id) return { mode: current, sessionID: id }
    const vcs = current === "turn" ? "branch" : current
    return {
      mode: vcs,
      location: location(),
      key: baseKey(),
      selected: needsBase(vcs) ? selectedBase() : undefined,
    }
  })
  const [diff, { refetch }] = createResource(diffInput, async (input) => {
    if (input.mode === "turn") {
      return {
        base: null,
        files: normalizeDiffs(
          await props.context.client.session.diff({ sessionID: input.sessionID, context: VCS_DIFF_CONTEXT_LINES }),
        ),
      }
    }
    const base = !needsBase(input.mode)
      ? undefined
      : input.selected
        ? { name: input.selected, ref: input.selected }
        : (await loadBase(input.location, input.key)).data
    if (input !== diffInput() || (input.mode === "committed" && !base)) {
      return { base: null, files: [] }
    }
    const result = await props.context.client.vcs.diff({
      location: input.location,
      mode: input.mode,
      ...(base ? { base: base.ref } : {}),
      ...(input.mode === "branch" || input.mode === "working" ? { untracked: "files" } : {}),
      context: VCS_DIFF_CONTEXT_LINES,
    })
    return { base, files: normalizeDiffs(result.data ?? []) }
  })
  // Each completed turn replaces the last one.
  createEffect((previous) => {
    if (mode() !== "turn") return undefined
    const id = sessionID()
    const status = id ? props.context.data.session.status(id) : undefined
    if (previous === "running" && status === "idle") void refetch()
    return status
  })
  const sourceBase = () => {
    const ref = selectedBase()
    return ref ? { name: ref, ref } : reportedBases().get(baseKey())
  }
  const result = () => (diff.error || diff.loading ? undefined : diff())
  const sourceDetail = () => {
    if (mode() === "turn") return diff.error ? "Diff unavailable" : undefined
    if (mode() === "working") return "vs HEAD"
    if (diff.error) return "Base or diff unavailable"
    if (!result()) return "Resolving diff…"
    const base = result()?.base
    if (!base) return "Base not reported"
    return `vs ${base.name}`
  }
  return (
    <DiffViewerContent
      context={props.context}
      files={result()?.files ?? []}
      loading={diff.loading}
      error={diff.error}
      mode={mode()}
      sources={sources()}
      sourceDetail={sourceDetail()}
      sourceBase={sourceBase()}
      unavailable={mode() === "committed" && !!result() && !result()?.base}
      preferences={config.data.diffs}
      panel={props.panel}
      comments={reviewComments()}
      canSendReview={Boolean(sessionID())}
      onSaveComment={(comment) => {
        setReviewComments((current) => {
          const index = current.findIndex((item) => item.id === comment.id)
          if (index === -1) return [...current, comment]
          return current.map((item, i) => (i === index ? comment : item))
        })
      }}
      onDeleteComment={(id) => {
        setReviewComments((current) => current.filter((item) => item.id !== id))
      }}
      onSendReview={submitReviewComments}
      loadImage={(file, signal) => props.context.client.file.read({ path: file, location: location() }, { signal })}
      onPreferencesChange={(value) => {
        void config
          .update((draft) => {
            draft.diffs = { ...draft.diffs, ...value }
          })
          .catch(() => {})
      }}
      onClose={props.onClose}
      onSwitchSource={(mode) => {
        updateMemory((draft) => {
          draft.source = mode
        })
        setMode(mode)
      }}
      onChooseBase={() => {
        const target = { ...location() }
        const key = baseKey()
        if (!memory.bases[key]) void loadBase(target, key).catch(() => {})
        props.context.ui.dialog.show(() => (
          <DiffBaseDialog
            context={props.context}
            location={target}
            current={memory.bases[key] ?? reportedBases().get(key)?.ref}
            onSelect={(ref) =>
              updateMemory((draft) => {
                draft.bases[key] = ref
              })
            }
          />
        ))
      }}
    />
  )
}

function DiffRoute(props: {
  context: Plugin.Context
  data?: { mode?: DiffMode; sessionID?: string; returnRoute?: Route }
}) {
  const dimensions = useTerminalDimensions()
  return (
    <box position="absolute" zIndex={2500} left={0} top={0} width={dimensions().width} height={dimensions().height}>
      <DiffViewer
        context={props.context}
        sessionID={props.data?.sessionID}
        initialMode={props.data?.mode}
        onClose={() => props.context.ui.router.navigate(props.data?.returnRoute ?? { type: "home" })}
      />
    </box>
  )
}

function DiffBaseDialog(props: {
  context: Plugin.Context
  location: LocationRef
  current?: string
  onSelect: (ref: string) => void
}) {
  const theme = props.context.theme.surface("dialog")
  const [search, setSearch] = createDebouncedSignal("", 150)
  const [branches] = createResource(search, (search) =>
    props.context.client.vcs.branch.list({ location: props.location, search, limit: 100 }),
  )
  const Empty = () => (
    <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
      <text fg={branches.error ? theme.text.feedback.error.base : theme.text.muted}>
        {branches.loading
          ? "Loading branches…"
          : branches.error
            ? "Could not load branches. Reopen the picker to try again."
            : "No branches found"}
      </text>
    </box>
  )

  return (
    <DialogSelect
      title="Base branch"
      placeholder="Search local and remote branches"
      skipFilter
      current={props.current?.replace(/^refs\/(heads|remotes)\//, "")}
      onFilter={setSearch}
      emptyView={<Empty />}
      noMatchView={<Empty />}
      footer={<text fg={theme.text.muted}>Remembered until the TUI exits</text>}
      options={(branches.loading || branches.error ? [] : (branches()?.data ?? [])).map((name) => ({
        title: name,
        value: name,
        onSelect() {
          props.onSelect(name)
          props.context.ui.dialog.clear()
        },
      }))}
    />
  )
}

type DiffPreferences = { tree?: boolean; single?: boolean; view?: "auto" | DiffView; fullscreen?: boolean }

export function DiffViewerContent(props: {
  context: Plugin.Context
  files: readonly DiffFile[]
  loading?: boolean
  error?: unknown
  mode: DiffMode
  sources: readonly DiffMode[]
  sourceDetail?: string
  sourceBase?: Pick<Vcs.Base, "name" | "ref"> | null
  unavailable?: boolean
  loadImage?: (file: string, signal: AbortSignal) => Promise<Uint8Array>
  preferences?: DiffPreferences
  panel?: PanelInput
  comments?: readonly DiffReviewComment[]
  canSendReview?: boolean
  onSaveComment?: (comment: DiffReviewComment) => void
  onDeleteComment?: (id: string) => void
  onSendReview?: (comments: readonly DiffReviewComment[], fileOrder: readonly string[]) => Promise<boolean>
  onPreferencesChange?: (value: DiffPreferences) => void
  onClose: () => void
  onSwitchSource: (mode: DiffMode) => void
  onChooseBase?: () => void
}) {
  const renderer = useRenderer()
  const dimensions = useTerminalDimensions()
  const config = useConfig()
  const dialog = props.context.ui.dialog
  const theme = useTheme()
  const currentSyntax = useThemes().currentSyntax
  const files = () => props.files
  const docked = () => props.panel?.presentation === "panel"
  const width = () => props.panel?.width ?? dimensions().width
  // Docked panels and narrow full screens share the compact layout: no file tree, flush cards, and a footer.
  const compact = () => docked() || width() < FULL_LAYOUT_MIN_WIDTH
  // Full screen has no pane beside it to focus, and is always the active input scope.
  const focused = () => !docked() || props.panel?.focused === true
  // The side panel sits on the slot's raised surface; full screen keeps the base background.
  const surface = () => (docked() ? theme.background.raised.base : theme.background.base)
  // Cards are inset from the pane edges; the gaps between them run edge to edge.
  const inset = () => (compact() ? 0 : FULL_INSET)
  const mode = () => props.mode
  const [fileTreeEnabled, setFileTreeEnabled] = createSignal(props.preferences?.tree ?? true)
  const showFileTree = createMemo(() => !compact() && showDiffViewerFileTree(fileTreeEnabled(), files().length))
  const [singlePatch, setSinglePatch] = createSignal(props.preferences?.single ?? false)
  const fileTreeWidth = createMemo(() =>
    Math.max(FILE_TREE_MIN_WIDTH, Math.min(FILE_TREE_MAX_WIDTH, Math.floor(width() / 4))),
  )
  const patchPaneWidth = createMemo(() => width() - (showFileTree() ? fileTreeWidth() : 0) - inset() * 2)
  const splitAvailable = createMemo(() => patchPaneWidth() >= MIN_SPLIT_WIDTH)
  const [viewOverride, setViewOverride] = createSignal<DiffView | undefined>(storedView(props.preferences?.view))
  const view = createMemo(() =>
    splitAvailable() ? (viewOverride() ?? storedView(props.preferences?.view) ?? "split") : "unified",
  )
  const fileTree = createMemo(() => buildFileTree(files()))
  const [expandedFileNodes, setExpandedFileNodes] = createSignal<ReadonlySet<number>>(new Set())
  const [selectedFileIndex, setSelectedFileIndex] = createSignal<number | undefined>()
  const [reviewedFileNames, setReviewedFileNames] = createSignal<ReadonlySet<string>>(new Set())
  const [exhaustedFileIndex, setExhaustedFileIndex] = createSignal<number | undefined>()
  const [fileMenu, setFileMenu] = createSignal<FileMenuState>()
  const patchScrollAcceleration = createMemo(() => getScrollAcceleration(config.data))
  const patchFileIndexes = createMemo(() => orderedPatchFileIndexes(flattenFileTree(fileTree())))
  const helpShortcut = () => props.context.keymap.shortcuts("diff.help")[0]
  const commentShortcut = () => props.context.keymap.shortcuts("diff.comment")[0]
  const commentsShortcut = () => props.context.keymap.shortcuts("diff.comments")[0]
  const sendReviewShortcut = () => props.context.keymap.shortcuts("diff.send_review")[0]
  const comments = () => props.comments ?? []
  const commentsByFile = createMemo(() => {
    const map = new Map<string, DiffReviewComment[]>()
    for (const item of comments()) {
      const list = map.get(item.file)
      if (list) list.push(item)
      else map.set(item.file, [item])
    }
    return map
  })
  const commentCounts = createMemo(() => {
    const map = new Map<string, number>()
    for (const [file, list] of commentsByFile()) map.set(file, list.length)
    return map
  })
  const commentByLocation = createMemo(() => {
    const map = new Map<string, DiffReviewComment>()
    for (const item of comments()) map.set(commentLocationKey(item), item)
    return map
  })
  const [sendingReview, setSendingReview] = createSignal(false)
  const [composer, setComposer] = createSignal<{ line: DiffCommentLine; existing?: DiffReviewComment } | undefined>()
  const [sidebarTab, setSidebarTab] = createSignal<"files" | "comments">("files")
  const [commentsDrawerOpen, setCommentsDrawerOpen] = createSignal(false)
  const [highlightedCommentId, setHighlightedCommentId] = createSignal<string | undefined>()
  const [cursorIndex, setCursorIndex] = createSignal(0)
  const [cursorPreferredSide, setCursorPreferredSide] = createSignal<"left" | "right">("right")
  const inDiffFiles = createMemo(() => new Set(files().map((file) => file.file)))
  const fileOrder = createMemo(() => files().map((file) => file.file))
  const patchAnchorsByFile = createMemo(() => {
    const map = new Map<string, ReadonlySet<string>>()
    for (const file of files()) {
      if (file.patch) map.set(file.file, patchAnchorKeys(file.file, file.patch))
    }
    return map
  })
  let scroll: ScrollBoxRenderable | undefined
  const patchNodeByFileIndex = new Map<number, BoxRenderable>()
  const patchDiffByFileIndex = new Map<number, PatchDiffRef>()
  const commentNodeById = new Map<string, BoxRenderable>()
  let composerNode: BoxRenderable | undefined
  const [selectedHunk, setSelectedHunk] = createSignal<SelectedHunk | undefined>()
  const [pendingPatchScrollFileIndex, setPendingPatchScrollFileIndex] = createSignal<number | undefined>()

  createEffect(() => {
    setExpandedFileNodes(allExpandedFileTreeDirectories(fileTree()))
    setSelectedFileIndex(undefined)
    setSelectedHunk(undefined)
    setReviewedFileNames(new Set<string>())
    setExhaustedFileIndex(undefined)
    setFileMenu(undefined)
    setCursorIndex(0)
  })

  createEffect(() => {
    if (comments().length === 0) {
      setCommentsDrawerOpen(false)
      if (sidebarTab() === "comments") setSidebarTab("files")
    }
  })

  const clearPatchSelection = () => {
    setPendingPatchScrollFileIndex(undefined)
    setSelectedHunk(undefined)
    if (!singlePatch()) setSelectedFileIndex(undefined)
  }

  const currentPatchFileIndex = () => {
    if (!scroll) return undefined
    const viewportContentY = scroll.scrollTop + 1
    const entries = patchFileIndexes()
      .map((fileIndex) => ({
        fileIndex,
        node: patchNodeByFileIndex.get(fileIndex),
      }))
      .filter((entry): entry is { fileIndex: number; node: BoxRenderable } => Boolean(entry.node))
      .map((entry) => ({
        ...entry,
        contentY: scroll!.scrollTop + entry.node.y - scroll!.viewport.y,
      }))
      .sort((left, right) => left.contentY - right.contentY)
    return entries.findLast((entry) => entry.contentY <= viewportContentY)?.fileIndex ?? entries[0]?.fileIndex
  }

  const firstPatchFileIndex = () => patchFileIndexes()[0]
  const visiblePatchFiles = createMemo(() => {
    if (!singlePatch()) {
      return patchFileIndexes().flatMap((fileIndex) => {
        const file = files()[fileIndex]
        return file ? [{ file, fileIndex }] : []
      })
    }
    const fileIndex = singlePatchFileIndex(selectedFileIndex(), currentPatchFileIndex(), firstPatchFileIndex())
    const file = fileIndex === undefined ? undefined : files()[fileIndex]
    return file && fileIndex !== undefined ? [{ file, fileIndex }] : []
  })

  type CursorEntry = { readonly fileIndex: number; readonly row: DiffCursorRow }
  const cursorEntries = createMemo<readonly CursorEntry[]>(() => {
    const out: CursorEntry[] = []
    for (const entry of visiblePatchFiles()) {
      if (reviewedFileNames().has(entry.file.file)) continue
      if (!entry.file.patch || (mode() === "committed" && isDiffImageFile(entry.file.file))) continue
      const activeView: DiffView = entry.file.status === "modified" ? view() : "unified"
      for (const row of buildFileCursorRows(entry.file.file, entry.file.patch, activeView)) {
        out.push({ fileIndex: entry.fileIndex, row })
      }
    }
    return out
  })

  const activeCursorEntry = createMemo(() => {
    const entries = cursorEntries()
    if (entries.length === 0) return undefined
    const index = Math.max(0, Math.min(cursorIndex(), entries.length - 1))
    return entries[index]
  })

  const activeCursor = createMemo(() => {
    const entry = activeCursorEntry()
    if (!entry) return undefined
    const resolved = resolveCursorRowLine(entry.row, cursorPreferredSide())
    if (!resolved) return undefined
    return { fileIndex: entry.fileIndex, line: resolved.line, splitSide: resolved.splitSide }
  })

  const cursorAccent = () => theme.hue?.accent?.[200] ?? theme.text.action.secondary.base

  const getCursorRect = (entry = activeCursorEntry()) => {
    if (!entry) return undefined
    return patchDiffByFileIndex.get(entry.fileIndex)?.cursorRect()
  }

  const isCursorVisible = () => {
    if (!scroll) return false
    const rect = getCursorRect()
    if (!rect) return false
    const top = scroll.viewport.y + FILE_HEADER_HEIGHT
    const bottom = scroll.viewport.y + scroll.viewport.height
    return rect.y + rect.height > top && rect.y < bottom
  }

  const findCursorIndexForKey = (key: string) =>
    cursorEntries().findIndex((entry) => cursorRowMatchesKey(entry.row, key))

  const findCursorIndexForFile = (fileIndex: number, hunkIndex?: number) => {
    const entries = cursorEntries()
    if (hunkIndex !== undefined) {
      const exact = entries.findIndex((entry) => entry.fileIndex === fileIndex && entry.row.hunkIndex === hunkIndex)
      if (exact !== -1) return exact
    }
    return entries.findIndex((entry) => entry.fileIndex === fileIndex)
  }

  const findCursorIndexNearScreenY = (screenY: number, direction: -1 | 1): number | undefined => {
    const entries = cursorEntries()
    if (entries.length === 0 || !scroll) return undefined
    const top = scroll.viewport.y + FILE_HEADER_HEIGHT
    const bottom = scroll.viewport.y + scroll.viewport.height - 1
    const preferred = cursorPreferredSide()
    // Probe outward from screenY within the visible viewport to find a mounted diff row.
    const maxSteps = Math.max(1, bottom - top + 1)
    for (let step = 0; step < maxSteps; step++) {
      const y = screenY + step * direction
      if (y < top || y > bottom) break
      for (const entry of visiblePatchFiles()) {
        const line = patchDiffByFileIndex.get(entry.fileIndex)?.lineAtScreenY(y, preferred)
        if (!line) continue
        const idx = findCursorIndexForKey(commentLocationKey(line))
        if (idx !== -1) return idx
      }
    }
    return undefined
  }

  const scrollCursorIntoView = (targetEntry?: CursorEntry, direction?: -1 | 1) => {
    const apply = () => {
      if (!scroll) return
      const entry = targetEntry ?? activeCursorEntry()
      if (!entry) return
      const rect = getCursorRect(entry)
      if (!rect) return
      const contentY = scroll.scrollTop + (rect.y - scroll.viewport.y)
      const margin = Math.min(4, Math.max(0, Math.floor((scroll.viewport.height - FILE_HEADER_HEIGHT) / 4)))
      const topLimit = scroll.scrollTop + FILE_HEADER_HEIGHT + (direction === 1 ? 0 : margin)
      const bottomLimit = scroll.scrollTop + scroll.viewport.height - (direction === -1 ? 0 : margin)
      if (contentY < topLimit) {
        const pad = direction === 1 ? 0 : margin
        scroll.scrollTo(Math.max(0, contentY - FILE_HEADER_HEIGHT - pad))
      } else if (contentY + rect.height > bottomLimit) {
        const pad = direction === -1 ? 0 : margin
        scroll.scrollTo(Math.max(0, contentY + rect.height - scroll.viewport.height + pad))
      }
    }
    apply()
    renderer.requestAnimationFrame(apply)
  }

  const moveCursor = (delta: -1 | 1) => {
    clearPatchSelection()
    const entries = cursorEntries()
    if (entries.length === 0) {
      scroll?.scrollBy(delta)
      return
    }
    // If the user scrolled the cursor off-screen (e.g. mouse wheel), snap into the visible viewport first.
    if (scroll && !isCursorVisible()) {
      const probeY =
        delta === 1
          ? scroll.viewport.y + FILE_HEADER_HEIGHT
          : scroll.viewport.y + scroll.viewport.height - 1
      const snapped = findCursorIndexNearScreenY(probeY, delta === 1 ? 1 : -1)
      if (snapped !== undefined) {
        setCursorIndex(snapped)
        scrollCursorIntoView(entries[snapped], delta)
        return
      }
    }
    const current = Math.max(0, Math.min(cursorIndex(), entries.length - 1))
    const next = Math.max(0, Math.min(entries.length - 1, current + delta))
    setCursorIndex(next)
    scrollCursorIntoView(entries[next], delta)
  }

  const setCursorToLine = (line: DiffCommentLine, preferredSide?: "left" | "right") => {
    if (preferredSide) setCursorPreferredSide(preferredSide)
    else if (line.side === "old") setCursorPreferredSide("left")
    else if (line.kind === "added") setCursorPreferredSide("right")
    const idx = findCursorIndexForKey(commentLocationKey(line))
    if (idx !== -1) setCursorIndex(idx)
  }

  const setCursorToFile = (fileIndex: number | undefined, hunkIndex?: number) => {
    if (fileIndex === undefined) return
    const idx = findCursorIndexForFile(fileIndex, hunkIndex)
    if (idx !== -1) setCursorIndex(idx)
  }

  const scrollPage = (direction: -1 | 1, divisor: 1 | 2) => {
    clearPatchSelection()
    if (!scroll) return
    scroll.scrollBy(direction * Math.max(1, Math.floor(scroll.viewport.height / divisor)))
    const syncAfterScroll = () => {
      if (!scroll) return
      const probeY =
        direction === 1
          ? scroll.viewport.y + FILE_HEADER_HEIGHT + 2
          : scroll.viewport.y + Math.max(FILE_HEADER_HEIGHT, scroll.viewport.height - 3)
      const snapped = findCursorIndexNearScreenY(probeY, direction === 1 ? 1 : -1)
      if (snapped !== undefined) setCursorIndex(snapped)
    }
    renderer.requestAnimationFrame(syncAfterScroll)
  }

  const scrollPatchNodeToTop = (patchNode: BoxRenderable, offset?: number) => {
    if (!scroll || patchNode.isDestroyed) return
    const contentY = patchNode.y - scroll.content.y
    // The fixed pane edge replaces the leading separator when jumping to a later file.
    scroll.scrollTo(contentY + (offset ?? (contentY > 0 ? 1 : 0)))
  }

  const revealFileTreeFile = (fileIndex: number) => {
    const selection = fileTreeFileSelection(fileTree(), fileIndex)
    if (!selection) return
    setExpandedFileNodes((expanded) => {
      if ([...selection.expandedNodes].every((node) => expanded.has(node))) return expanded
      const next = new Set(expanded)
      selection.expandedNodes.forEach((node) => next.add(node))
      return next
    })
  }

  const selectPatchFile = (fileIndex: number) => {
    setPendingPatchScrollFileIndex(undefined)
    setExhaustedFileIndex(undefined)
    revealFileTreeFile(fileIndex)
    setSelectedFileIndex(fileIndex)
  }

  const scrollToFileIndex = (fileIndex: number | undefined) => {
    if (fileIndex === undefined) return
    selectPatchFile(fileIndex)
    setCursorToFile(fileIndex)
    const patchNode = patchNodeByFileIndex.get(fileIndex)
    if (patchNode) scrollPatchNodeToTop(patchNode)
  }

  const jumpToFileIndex = (fileIndex: number | undefined) => {
    if (fileIndex === undefined) return
    setSelectedHunk(undefined)
    scrollToFileIndex(fileIndex)
    if (singlePatch()) scrollSinglePatchToTop()
  }

  const jumpRelativePatchFile = (offset: number) => {
    setSelectedHunk(undefined)
    const next = movePatchFileIndex(patchFileIndexes(), selectedFileIndex() ?? currentPatchFileIndex(), offset)
    if (singlePatch()) {
      if (next === undefined) return
      selectPatchFile(next)
      setCursorToFile(next)
      scrollSinglePatchToTop()
      return
    }
    scrollToFileIndex(next)
  }

  const jumpRelativeHunk = (offset: -1 | 1) => {
    const patchScroll = scroll
    if (!patchScroll) return
    const hunks = visiblePatchFiles()
      .flatMap((entry) => {
        return (
          patchDiffByFileIndex
            .get(entry.fileIndex)
            ?.hunks()
            .map((node, hunkIndex) => ({
              fileIndex: entry.fileIndex,
              hunkIndex,
              contentY: patchScroll.scrollTop + node.y - patchScroll.viewport.y - (hunkIndex > 0 ? 1 : 0),
            })) ?? []
        )
      })
      .sort((left, right) => left.contentY - right.contentY)
    const selected = selectedHunk()
    const selectedIndex =
      selected?.scrollTop === patchScroll.scrollTop
        ? hunks.findIndex((hunk) => hunk.fileIndex === selected.fileIndex && hunk.hunkIndex === selected.hunkIndex)
        : -1
    const contentTop = patchScroll.scrollTop + FILE_HEADER_HEIGHT
    const next =
      selectedIndex !== -1
        ? hunks[selectedIndex + offset]
        : offset === 1
          ? hunks.find((hunk) => hunk.contentY > contentTop)
          : hunks.findLast((hunk) => hunk.contentY < contentTop)
    if (!next) return
    selectPatchFile(next.fileIndex)
    setCursorToFile(next.fileIndex, next.hunkIndex)
    patchScroll.scrollTo(Math.max(0, next.contentY - FILE_HEADER_HEIGHT))
    setSelectedHunk({ fileIndex: next.fileIndex, hunkIndex: next.hunkIndex, scrollTop: patchScroll.scrollTop })
  }

  const ensureHighlightedPatchFile = () => {
    const fileIndex = currentPatchFileIndex() ?? selectedFileIndex() ?? firstPatchFileIndex()
    if (fileIndex === undefined) return
    selectPatchFile(fileIndex)
  }

  const scrollToPatchFileIndexAfterRender = (fileIndex: number, offset?: number) => {
    setPendingPatchScrollFileIndex(fileIndex)
    renderer.requestAnimationFrame(() => {
      if (pendingPatchScrollFileIndex() !== fileIndex) return
      const patchNode = patchNodeByFileIndex.get(fileIndex)
      if (patchNode) scrollPatchNodeToTop(patchNode, offset)
      renderer.requestAnimationFrame(() => {
        if (pendingPatchScrollFileIndex() !== fileIndex) return
        const patchNode = patchNodeByFileIndex.get(fileIndex)
        if (patchNode) scrollPatchNodeToTop(patchNode, offset)
        setPendingPatchScrollFileIndex(undefined)
      })
    })
  }

  const scrollSinglePatchToTop = () => {
    renderer.requestAnimationFrame(() => {
      scroll?.scrollTo(0)
      renderer.requestAnimationFrame(() => scroll?.scrollTo(0))
    })
  }

  const registerPatchNode = (fileIndex: number, element: BoxRenderable) => {
    patchNodeByFileIndex.set(fileIndex, element)
    if (pendingPatchScrollFileIndex() !== fileIndex) return
    scrollToPatchFileIndexAfterRender(fileIndex)
  }

  const clickFileTreeRow = (row: FileTreeRow) => {
    if (row.fileIndex !== undefined) {
      jumpToFileIndex(row.fileIndex)
      return
    }
    setExpandedFileNodes((expanded) => toggleFileTreeDirectory(fileTree(), expanded, row.id))
  }

  const toggleFileReviewed = (fileIndex: number | undefined) => {
    if (fileIndex === undefined) return
    const file = files()[fileIndex]?.file
    if (!file) return
    const prevCursorKey = activeCursor() ? commentLocationKey(activeCursor()!.line) : undefined
    const current = selectedFileIndex() ?? currentPatchFileIndex()
    const anchor = current === undefined ? undefined : patchNodeByFileIndex.get(current)
    const offset = anchor && scroll ? scroll.viewport.y - anchor.y : undefined
    const reviewed = reviewedFileNames().has(file)
    setReviewedFileNames((reviewed) => {
      const next = new Set(reviewed)
      if (next.has(file)) next.delete(file)
      else next.add(file)
      return next
    })
    // Completing another file from its menu must not navigate away from the current file.
    if (fileIndex !== current) {
      if (prevCursorKey) {
        const preserved = findCursorIndexForKey(prevCursorKey)
        if (preserved !== -1) setCursorIndex(preserved)
      }
      if (current !== undefined && offset !== undefined && !singlePatch())
        scrollToPatchFileIndexAfterRender(current, offset)
      return
    }
    const nextFileIndex =
      singlePatch() && !reviewed ? (movePatchFileIndex(patchFileIndexes(), fileIndex, 1) ?? fileIndex) : fileIndex
    selectPatchFile(nextFileIndex)
    setCursorToFile(nextFileIndex)
    if (singlePatch() && !reviewed && nextFileIndex === fileIndex) setExhaustedFileIndex(fileIndex)
    setSelectedHunk(undefined)
    scrollToPatchFileIndexAfterRender(nextFileIndex)
  }

  const openFileMenu = (fileIndex: number, event: MouseEvent) => {
    if (event.button !== MouseButton.RIGHT) return
    event.preventDefault()
    event.stopPropagation()
    props.panel?.focus()
    setFileMenu({ fileIndex, x: event.x, y: event.y })
  }

  const close = () => {
    setComposer(undefined)
    setCommentsDrawerOpen(false)
    dialog.clear()
    props.onClose()
  }

  const restoreViewerFocus = () => {
    if (renderer.currentFocusedRenderable) renderer.currentFocusedRenderable.blur()
    if (docked()) props.panel?.focus()
  }

  const closeComposer = () => {
    setComposer(undefined)
    restoreViewerFocus()
  }

  const scrollNodeIntoView = (node: BoxRenderable | undefined, centerTop = false) => {
    if (!scroll || !node || node.isDestroyed) return
    const contentY = node.y - scroll.content.y
    if (centerTop) {
      scroll.scrollTo(Math.max(0, contentY - FILE_HEADER_HEIGHT - 3))
      return
    }
    const viewTop = scroll.scrollTop + FILE_HEADER_HEIGHT
    const viewBottom = scroll.scrollTop + scroll.viewport.height
    if (contentY < viewTop) {
      scroll.scrollTo(Math.max(0, contentY - FILE_HEADER_HEIGHT - 2))
    } else if (contentY + node.height > viewBottom) {
      const target = contentY + node.height - scroll.viewport.height + 1
      scroll.scrollTo(Math.max(0, Math.min(target, contentY - FILE_HEADER_HEIGHT - 1)))
    }
  }

  const scrollToAnchorAfterRender = (getNode: () => BoxRenderable | undefined, centerTop = false) => {
    renderer.requestAnimationFrame(() => {
      scrollNodeIntoView(getNode(), centerTop)
      renderer.requestAnimationFrame(() => {
        scrollNodeIntoView(getNode(), centerTop)
      })
    })
  }

  const ensureFileVisible = (file: string): number => {
    const fileIndex = files().findIndex((item) => item.file === file)
    if (fileIndex === -1) return -1
    if (reviewedFileNames().has(file)) {
      setReviewedFileNames((reviewed) => {
        const next = new Set(reviewed)
        next.delete(file)
        return next
      })
    }
    if (singlePatch()) selectPatchFile(fileIndex)
    return fileIndex
  }

  const saveComment = (line: DiffCommentLine, value: string, existing?: DiffReviewComment) => {
    const body = value.trim()
    if (!body) {
      if (existing) props.onDeleteComment?.(existing.id)
      return
    }
    const id = existing?.id ?? commentLocationKey(line)
    props.onSaveComment?.({
      id,
      file: line.file,
      line: line.line,
      side: line.side,
      kind: line.kind,
      code: line.text,
      body,
    })
    setHighlightedCommentId(id)
  }

  const openModalCommentEditor = (line: DiffCommentLine, current?: DiffReviewComment) => {
    const codePreview = line.text.trimEnd()
    const sign = line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "
    const signColor =
      line.kind === "added"
        ? theme.diff.text.added
        : line.kind === "removed"
          ? theme.diff.text.removed
          : theme.text.muted
    const refLabel = formatCommentRef(line)
    dialog.show(() => (
      <DialogPrompt
        title={current ? `Edit comment · ${refLabel}` : `Comment · ${refLabel}`}
        subtitle="Saved locally until you send the review to the agent"
        description={() => (
          <box backgroundColor={theme.background.raised.base} paddingLeft={1} paddingRight={1}>
            <text wrapMode="none" truncate>
              <span style={{ fg: signColor }}>{`${sign} `}</span>
              <span style={{ fg: theme.text.base }}>{codePreview || " "}</span>
            </text>
          </box>
        )}
        placeholder="Describe the change or feedback for the agent…"
        value={current?.body ?? ""}
        height={4}
        actions={
          current
            ? [
                {
                  title: "delete",
                  command: "diff.comment_delete",
                  commandTitle: "Delete diff review comment",
                  onTrigger() {
                    props.onDeleteComment?.(current.id)
                    dialog.clear()
                  },
                },
              ]
            : undefined
        }
        onConfirm={(value) => {
          saveComment(line, value, current)
          dialog.clear()
        }}
        onCancel={() => dialog.clear()}
      />
    ))
  }

  const openCommentEditor = (line: DiffCommentLine, existing?: DiffReviewComment) => {
    const current = existing ?? commentByLocation().get(commentLocationKey(line))
    const key = commentLocationKey(line)
    const anchoredInPatch = patchAnchorsByFile().get(line.file)?.has(key) ?? false
    if (!anchoredInPatch) {
      openModalCommentEditor(line, current)
      return
    }
    setCommentsDrawerOpen(false)
    ensureFileVisible(line.file)
    setHighlightedCommentId(current?.id)
    setComposer({ line, existing: current })
    scrollToAnchorAfterRender(() => composerNode)
  }

  const jumpToComment = (comment: DiffReviewComment) => {
    setHighlightedCommentId(comment.id)
    const fileIndex = ensureFileVisible(comment.file)
    if (fileIndex === -1) return
    setCursorToLine({
      file: comment.file,
      line: comment.line,
      side: comment.side,
      kind: comment.kind,
      text: comment.code,
    })
    scrollToAnchorAfterRender(
      () => commentNodeById.get(comment.id) ?? patchNodeByFileIndex.get(fileIndex),
      true,
    )
  }

  const deleteComment = (id: string) => {
    if (composer()?.existing?.id === id) closeComposer()
    if (highlightedCommentId() === id) setHighlightedCommentId(undefined)
    props.onDeleteComment?.(id)
  }

  const openLineCommentPicker = () => {
    const fileIndex = selectedFileIndex() ?? currentPatchFileIndex() ?? firstPatchFileIndex()
    const file = fileIndex === undefined ? undefined : files()[fileIndex]
    if (!file || !file.patch) {
      props.context.ui.toast.show({ variant: "info", message: "No patch lines available to comment on." })
      return
    }
    const lines = parsePatchLines(file.file, file.patch)
    if (lines.length === 0) {
      props.context.ui.toast.show({ variant: "info", message: "No patch lines available to comment on." })
      return
    }
    const byLoc = commentByLocation()
    dialog.show(() => (
      <DialogSelect<DiffCommentLine>
        title={`Comment on ${file.file}`}
        placeholder="Filter by line number or code…"
        options={lines.map((line) => {
          const sign = line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "
          const existing = byLoc.get(commentLocationKey(line))
          const label = `${formatLineLabel(line).padEnd(9)} ${sign} ${line.text.trimEnd()}`
          return {
            value: line,
            title: label,
            description: existing ? `● ${existing.body}` : undefined,
            onSelect() {
              dialog.clear()
              openCommentEditor(line, existing)
            },
          }
        })}
      />
    ))
  }

  const sendReview = async () => {
    if (sendingReview()) return
    const list = comments()
    if (list.length === 0) {
      props.context.ui.toast.show({ variant: "info", message: "No review comments to send. Click a diff line or press c." })
      return
    }
    if (!props.onSendReview) return
    setComposer(undefined)
    setCommentsDrawerOpen(false)
    setSendingReview(true)
    try {
      const sent = await props.onSendReview(
        list,
        fileOrder(),
      )
      if (sent && !docked()) close()
    } finally {
      setSendingReview(false)
    }
  }

  const openCommentsOverview = (focusComment?: DiffReviewComment) => {
    const list = comments()
    if (showFileTree()) {
      if (focusComment) {
        setSidebarTab("comments")
        jumpToComment(focusComment)
        return
      }
      if (sidebarTab() === "comments") {
        setSidebarTab("files")
        return
      }
      if (list.length === 0) {
        props.context.ui.toast.show({
          variant: "info",
          message: "No review comments yet. Click any diff line or press c to add one.",
        })
        return
      }
      setSidebarTab("comments")
      const target = sortReviewComments(list, fileOrder())[0]
      if (target) jumpToComment(target)
      return
    }

    if (commentsDrawerOpen() && !focusComment) {
      setCommentsDrawerOpen(false)
      return
    }
    if (list.length === 0) {
      props.context.ui.toast.show({
        variant: "info",
        message: "No review comments yet. Click any diff line or press c to add one.",
      })
      return
    }
    setComposer(undefined)
    setCommentsDrawerOpen(true)
    const target = focusComment ?? sortReviewComments(list, fileOrder())[0]
    if (target) jumpToComment(target)
  }

  const openCommentsDialog = () => openCommentsOverview()

  const handlePatchLineClick = (file: DiffFile, hunkPatch: string, rowOffset: number, side: "left" | "right") => {
    const activeView: DiffView = file.status === "modified" ? view() : "unified"
    const line = resolvePatchLineAtRow(file.file, hunkPatch, activeView, rowOffset, side)
    if (!line) return
    setCursorToLine(line, side)
    openCommentEditor(line)
  }

  const commands: KeymapCommand[] = [
    {
      id: "diff.close",
      title: "Close diff viewer",
      group: "VCS",
      run: close,
    },
    {
      id: "diff.down",
      title: "Move diff viewer down",
      group: "VCS",
      run() {
        moveCursor(1)
      },
    },
    {
      id: "diff.up",
      title: "Move diff viewer up",
      group: "VCS",
      run() {
        moveCursor(-1)
      },
    },
    {
      bind: "h,left",
      title: "Focus left side in split diff",
      group: "VCS",
      enabled: () => view() === "split",
      run() {
        setCursorPreferredSide("left")
      },
    },
    {
      bind: "l,right",
      title: "Focus right side in split diff",
      group: "VCS",
      enabled: () => view() === "split",
      run() {
        setCursorPreferredSide("right")
      },
    },
    {
      id: "diff.page.down",
      title: "Page diff viewer down",
      group: "VCS",
      run: () => scrollPage(1, 1),
    },
    {
      id: "diff.page.up",
      title: "Page diff viewer up",
      group: "VCS",
      run: () => scrollPage(-1, 1),
    },
    {
      id: "diff.half_page.down",
      title: "Scroll down half a page",
      group: "VCS",
      run: () => scrollPage(1, 2),
    },
    {
      id: "diff.half_page.up",
      title: "Scroll up half a page",
      group: "VCS",
      run: () => scrollPage(-1, 2),
    },
    {
      id: "diff.first",
      title: "Go to the start of the diff",
      group: "VCS",
      run() {
        clearPatchSelection()
        setCursorIndex(0)
        scroll?.scrollTo(0)
      },
    },
    {
      id: "diff.last",
      title: "Go to the end of the diff",
      group: "VCS",
      run() {
        clearPatchSelection()
        setCursorIndex(Math.max(0, cursorEntries().length - 1))
        if (scroll) scroll.scrollTo(scroll.scrollHeight)
      },
    },
    {
      id: "diff.next_hunk",
      title: "Jump to next diff hunk",
      group: "VCS",
      run() {
        jumpRelativeHunk(1)
      },
    },
    {
      id: "diff.previous_hunk",
      title: "Jump to previous diff hunk",
      group: "VCS",
      run() {
        jumpRelativeHunk(-1)
      },
    },
    {
      id: "diff.next_file",
      title: "Jump to next diff file",
      group: "VCS",
      run() {
        jumpRelativePatchFile(1)
      },
    },
    {
      id: "diff.previous_file",
      title: "Jump to previous diff file",
      group: "VCS",
      run() {
        jumpRelativePatchFile(-1)
      },
    },
    {
      id: "diff.mark_reviewed",
      title: "Toggle selected diff file reviewed",
      group: "VCS",
      run() {
        const fileIndex =
          selectedFileIndex() ?? (isCursorVisible() ? activeCursor()?.fileIndex : undefined) ?? currentPatchFileIndex()
        if (fileIndex !== undefined && fileIndex === exhaustedFileIndex()) return
        toggleFileReviewed(fileIndex)
      },
    },
    {
      id: "diff.comment",
      title: "Comment on a diff line",
      group: "VCS",
      run() {
        const cursor = activeCursor()
        if (cursor) {
          openCommentEditor(cursor.line)
          return
        }
        openLineCommentPicker()
      },
    },
    {
      id: "diff.comments",
      title: "List diff review comments",
      group: "VCS",
      run() {
        openCommentsDialog()
      },
    },
    {
      id: "diff.send_review",
      title: "Send review comments to agent",
      group: "VCS",
      run() {
        void sendReview()
      },
    },
    {
      id: "diff.toggle_file_tree",
      title: "Toggle diff viewer file tree",
      group: "VCS",
      enabled: () => !compact(),
      run() {
        if (compact()) return
        const next = !fileTreeEnabled()
        setFileTreeEnabled(next)
        props.onPreferencesChange?.({ tree: next })
      },
    },
    {
      id: "diff.single_patch",
      title: "Toggle single patch view",
      group: "VCS",
      run() {
        setSelectedHunk(undefined)
        if (!singlePatch()) {
          ensureHighlightedPatchFile()
          setSinglePatch(true)
          props.onPreferencesChange?.({ single: true })
          scrollSinglePatchToTop()
          return
        }
        const fileIndex =
          visiblePatchFiles()[0]?.fileIndex ??
          singlePatchFileIndex(selectedFileIndex(), currentPatchFileIndex(), firstPatchFileIndex())
        if (fileIndex !== undefined) selectPatchFile(fileIndex)
        setSinglePatch(false)
        props.onPreferencesChange?.({ single: false })
        if (fileIndex !== undefined) scrollToPatchFileIndexAfterRender(fileIndex)
      },
    },
    {
      id: "diff.switch_source",
      title: "Switch diff viewer source",
      group: "VCS",
      run() {
        openSwitchDiffDialog()
      },
    },
    {
      id: "diff.toggle_view",
      title: "Toggle diff viewer split or unified view",
      group: "VCS",
      run() {
        if (!splitAvailable()) return
        const currentKey = activeCursor() ? commentLocationKey(activeCursor()!.line) : undefined
        setSelectedHunk(undefined)
        const next = view() === "split" ? "unified" : "split"
        setViewOverride(next)
        props.onPreferencesChange?.({ view: next })
        if (currentKey) {
          const idx = findCursorIndexForKey(currentKey)
          if (idx !== -1) setCursorIndex(idx)
        }
      },
    },
    {
      id: "diff.toggle_fullscreen",
      title: "Toggle diff viewer full screen",
      group: "VCS",
      enabled: () => props.panel !== undefined,
      run: () => {
        const panel = props.panel
        if (!panel) return
        const before = panel.presentation
        panel.toggleFullscreen()
        // A narrow terminal forces full screen and ignores the toggle; only a real toggle is remembered.
        if (panel.presentation === before) return
        props.onPreferencesChange?.({ fullscreen: panel.presentation === "fullscreen" })
      },
    },
    {
      id: "diff.help",
      title: "Show more diff viewer shortcuts",
      group: "VCS",
      run() {
        openHelpDialog()
      },
    },
    // Specific diff bindings take precedence over app.exit's Ctrl+D binding.
    {
      id: "app.exit",
      title: "Close diff viewer",
      group: "VCS",
      run: close,
    },
  ]

  const openSwitchDiffDialog = () => {
    dialog.show(() => (
      <DialogSelect<DiffMode | "base">
        title="Diff source"
        skipFilter={true}
        renderFilter={false}
        current={mode()}
        options={[
          ...props.sources.map((source) => ({
            value: source,
            title: DIFF_SOURCES[source].label,
            titleView: DIFF_SOURCES[source].label.padEnd(11),
            description: DIFF_SOURCES[source].description,
            onSelect() {
              dialog.clear()
              props.onSwitchSource(source)
            },
          })),
          ...(props.onChooseBase
            ? [
                {
                  title: "Base",
                  titleView: "Base".padEnd(11),
                  value: "base" as const,
                  description: props.sourceBase?.name ?? "Choose…",
                  onSelect: props.onChooseBase,
                },
              ]
            : []),
        ]}
      />
    ))
  }

  const openHelpDialog = () => {
    dialog.show(() => (
      <DiffViewerHelpDialog
        context={props.context}
        single={singlePatch()}
        fullscreen={props.panel !== undefined}
        tree={!compact()}
      />
    ))
    dialog.set({ size: "medium", centered: true })
  }

  const HelpShortcut = (props: { compact?: boolean; label?: string; muted?: boolean }) => (
    <Show when={helpShortcut()}>
      {(shortcut) => (
        <text
          id="diff-help-shortcut"
          fg={props.muted ? theme.text.action.primary.disabled : theme.text.base}
          attributes={props.muted ? TextAttributes.DIM : 0}
          selectable={false}
          flexShrink={0}
          wrapMode="none"
          onMouseUp={(event) => {
            if (event.button !== MouseButton.LEFT) return
            event.stopPropagation()
            openHelpDialog()
          }}
        >
          {props.compact ? "?" : shortcut()}
          <Show when={!props.compact}>
            <span style={props.muted ? {} : { fg: theme.text.muted }}> {props.label ?? "help"}</span>
          </Show>
        </text>
      )}
    </Show>
  )

  const ReviewFooterActions = (actionProps: { muted?: boolean }) => {
    const count = () => comments().length
    const accent = () => theme.hue?.accent?.[200] ?? theme.text.action.secondary.base
    return (
      <box flexDirection="column" gap={0}>
        <Show when={count() > 0}>
          <box flexDirection="column" marginBottom={1}>
            <text
              id="diff-send-review"
              fg={actionProps.muted ? theme.text.action.primary.disabled : accent()}
              attributes={actionProps.muted ? TextAttributes.DIM : TextAttributes.BOLD}
              selectable={false}
              wrapMode="none"
              truncate
              onMouseUp={(event) => {
                if (event.button !== MouseButton.LEFT) return
                event.stopPropagation()
                void sendReview()
              }}
            >
              {`${sendReviewShortcut() ?? "S"} send review (${count()})`}
            </text>
            <text
              id="diff-list-comments"
              fg={actionProps.muted ? theme.text.action.primary.disabled : theme.text.muted}
              attributes={actionProps.muted ? TextAttributes.DIM : 0}
              selectable={false}
              wrapMode="none"
              truncate
              onMouseUp={(event) => {
                if (event.button !== MouseButton.LEFT) return
                event.stopPropagation()
                openCommentsDialog()
              }}
            >
              {`${commentsShortcut() ?? "C"} ${sidebarTab() === "comments" ? "files" : "comments"}`}
            </text>
          </box>
        </Show>
        <box flexDirection="row" gap={2}>
          <HelpShortcut muted={actionProps.muted} />
          <text
            id="diff-add-comment"
            fg={actionProps.muted ? theme.text.action.primary.disabled : theme.text.base}
            attributes={actionProps.muted ? TextAttributes.DIM : 0}
            selectable={false}
            wrapMode="none"
            onMouseUp={(event) => {
              if (event.button !== MouseButton.LEFT) return
              event.stopPropagation()
              openLineCommentPicker()
            }}
          >
            {commentShortcut() ?? "c"}
            <span style={actionProps.muted ? {} : { fg: theme.text.muted }}> comment</span>
          </text>
        </box>
      </box>
    )
  }

  props.context.keymap.layer(() => ({
    enabled: () => !composer() && !commentsDrawerOpen(),
    commands,
  }))

  return (
    <box width="100%" height="100%" backgroundColor={surface()}>
      <Show when={!showFileTree()}>
        <box
          id="diff-source-header"
          paddingLeft={2}
          // Compact, the header lines up with the card text below it; the card edge row supplies the gap underneath.
          paddingRight={compact() ? 1 : 2}
          // Only the docked panel leaves a row above the header; full screen starts at the top edge.
          paddingTop={docked() ? 1 : 0}
          height={docked() ? 2 : 1}
          flexShrink={0}
          flexDirection="row"
          gap={1}
        >
          <box
            id="diff-source-switch"
            flexDirection="row"
            flexGrow={1}
            minWidth={0}
            onMouseUp={(event) => {
              if (event.button !== MouseButton.LEFT) return
              event.stopPropagation()
              openSwitchDiffDialog()
            }}
          >
            <text
              fg={theme.text.action.secondary.base}
              attributes={TextAttributes.BOLD}
              selectable={false}
              flexShrink={0}
              wrapMode="none"
            >
              {DIFF_SOURCES[mode()].label}
            </text>
            <Show when={props.sourceDetail}>
              <text fg={theme.text.muted} selectable={false} flexGrow={1} minWidth={0} wrapMode="none" truncate>
                {` · ${props.sourceDetail}`}
              </text>
            </Show>
          </box>
          <text id="diff-review-count" fg={theme.text.muted} flexShrink={0} wrapMode="none">
            {files().filter((file) => reviewedFileNames().has(file.file)).length}/{files().length}
          </text>
        </box>
      </Show>
      <box flexGrow={1} minHeight={0}>
        <Switch>
          <Match when={props.loading}>
            <box flexGrow={1} padding={2} paddingTop={compact() ? 1 : 2}>
              <text fg={theme.text.muted}>Loading diff…</text>
            </box>
          </Match>
          <Match when={!props.loading && props.error}>
            <box flexGrow={1} padding={2} paddingTop={compact() ? 1 : 2}>
              <text fg={theme.text.feedback.error.base}>
                {!props.sourceBase && needsBase(mode())
                  ? "Could not load diff. Choose a base branch from Diff source, or select Uncommitted."
                  : "Could not load diff. Reopen the diff viewer to try again."}
              </text>
            </box>
          </Match>
          <Match when={!props.loading && props.unavailable}>
            <box flexGrow={1} padding={2} paddingTop={compact() ? 1 : 2}>
              <text fg={theme.text.muted}>
                Committed comparison unavailable without base metadata. Choose a base branch from Diff source.
              </text>
            </box>
          </Match>
          <Match when={!props.loading && files().length === 0}>
            <box flexGrow={1} padding={2} paddingTop={compact() ? 1 : 2}>
              <text fg={theme.text.muted}>No changes to show</text>
            </box>
          </Match>
          <Match when={!props.loading}>
            <box flexDirection="row" flexGrow={1} minHeight={0}>
              <Show when={showFileTree()}>
                <DiffViewerFileTree
                  files={files()}
                  loading={props.loading ?? false}
                  error={props.error}
                  width={fileTreeWidth()}
                  selectedFileIndex={
                    selectedFileIndex() ?? (singlePatch() ? visiblePatchFiles()[0]?.fileIndex : undefined)
                  }
                  reviewedFileNames={reviewedFileNames()}
                  commentCounts={commentCounts()}
                  expandedNodes={expandedFileNodes()}
                  onRowClick={clickFileTreeRow}
                  onFileContextMenu={openFileMenu}
                  source={DIFF_SOURCES[mode()].label}
                  sourceDetail={props.sourceDetail}
                  onSwitchSource={openSwitchDiffDialog}
                  activeTab={sidebarTab()}
                  totalComments={comments().length}
                  onSelectTab={setSidebarTab}
                  renderComments={() => (
                    <DiffViewerCommentsOverview
                      comments={comments()}
                      fileOrder={fileOrder()}
                      inDiffFiles={inDiffFiles()}
                      mode="sidebar"
                      width={fileTreeWidth()}
                      selectedId={highlightedCommentId()}
                      canSendReview={props.canSendReview}
                      sendShortcut={sendReviewShortcut()}
                      onSelect={jumpToComment}
                      onEdit={(item) =>
                        openCommentEditor(
                          { file: item.file, line: item.line, side: item.side, kind: item.kind, text: item.code },
                          item,
                        )
                      }
                      onDelete={(item) => deleteComment(item.id)}
                      onSendReview={() => void sendReview()}
                    />
                  )}
                  footer={<ReviewFooterActions />}
                />
              </Show>

              <box flexGrow={1} minWidth={0} minHeight={0}>
                <box
                  id="diff-patch-top-edge"
                  marginLeft={inset()}
                  marginRight={inset()}
                  ref={(edge: BoxRenderable) => {
                    // The fixed edge belongs to the visible card, not the tree selection.
                    edge.onLifecyclePass = () => {
                      if (!scroll) return
                      const entry = visiblePatchFiles().findLast(
                        (entry) => (patchNodeByFileIndex.get(entry.fileIndex)?.y ?? Infinity) <= scroll!.viewport.y,
                      )
                      edge.backgroundColor =
                        entry && reviewedFileNames().has(entry.file.file)
                          ? theme.background.raised.high
                          : theme.diff.background.context
                    }
                    renderer.registerLifecyclePass(edge)
                    onCleanup(() => renderer.unregisterLifecyclePass(edge))
                  }}
                  height={1}
                  flexShrink={0}
                  backgroundColor={theme.diff.background.context}
                />
                <scrollbox
                  id="diff-patches"
                  ref={(element: ScrollBoxRenderable) => (scroll = element)}
                  flexGrow={1}
                  minHeight={0}
                  scrollAcceleration={patchScrollAcceleration()}
                  onMouseScroll={clearPatchSelection}
                  verticalScrollbarOptions={{ visible: false }}
                  horizontalScrollbarOptions={{ visible: false }}
                >
                  <For each={visiblePatchFiles()}>
                    {(entry, index) => {
                      const reviewed = () => reviewedFileNames().has(entry.file.file)
                      const fileComments = () => sortReviewComments(commentsByFile().get(entry.file.file) ?? [])
                      const fileInlineAnchors = createMemo(
                        () => {
                          const keys = new Set<string>()
                          for (const item of fileComments()) keys.add(commentLocationKey(item))
                          const active = composer()
                          if (active && active.line.file === entry.file.file) {
                            keys.add(commentLocationKey(active.line))
                          }
                          return keys
                        },
                        undefined,
                        {
                          equals: (a, b) => a.size === b.size && [...a].every((key) => b.has(key)),
                        },
                      )
                      const unmatchedFileComments = createMemo(() => {
                        const patchKeys = patchAnchorsByFile().get(entry.file.file)
                        if (!patchKeys) return fileComments()
                        return fileComments().filter((item) => !patchKeys.has(commentLocationKey(item)))
                      })
                      const background = () =>
                        reviewed() ? theme.background.raised.high : theme.diff.background.context
                      const image = () => isDiffImageFile(entry.file.file)
                      const commentBadgeWidth = () =>
                        fileComments().length > 0
                          ? `${fileComments().length} ${fileComments().length === 1 ? "comment" : "comments"}`.length + 1
                          : 0
                      const countsWidth = () =>
                        (image() ? 6 : String(entry.file.additions).length + String(entry.file.deletions).length + 5) +
                        (reviewed() ? 2 : 0) +
                        commentBadgeWidth()
                      return (
                        <box ref={(element: BoxRenderable) => registerPatchNode(entry.fileIndex, element)}>
                          <Show when={index() > 0}>
                            <CardGap glyph="▄" card={background()} surface={surface()} inset={inset()} />
                          </Show>
                          <box backgroundColor={background()} marginLeft={inset()} marginRight={inset()}>
                            <box
                              id={`diff-file-header-${entry.fileIndex}`}
                              onMouseDown={(event) => openFileMenu(entry.fileIndex, event)}
                              ref={(header: BoxRenderable) => {
                                // Move the original title without changing flow, bounded by its own card.
                                header.onLifecyclePass = () => {
                                  if (!scroll || !header.parent) return
                                  header.translateY = Math.max(
                                    0,
                                    Math.min(
                                      scroll.scrollTop - (header.parent.y - scroll.content.y),
                                      header.parent.height - header.height,
                                    ),
                                  )
                                }
                                renderer.registerLifecyclePass(header)
                                onCleanup(() => renderer.unregisterLifecyclePass(header))
                              }}
                              flexDirection="row"
                              gap={1}
                              flexShrink={0}
                              height={FILE_HEADER_HEIGHT}
                              zIndex={1}
                              backgroundColor={background()}
                              paddingLeft={compact() ? 2 : 1}
                              paddingRight={1}
                              paddingBottom={1}
                            >
                              <box flexGrow={1} minWidth={0}>
                                <FilePath
                                  value={entry.file.file}
                                  maxWidth={Math.max(1, patchPaneWidth() - countsWidth() - 2)}
                                  fg={theme.text.muted}
                                  basenameFg={reviewed() ? theme.text.muted : theme.text.base}
                                />
                              </box>
                              <Show when={fileComments().length > 0}>
                                <text
                                  id={`diff-file-comments-badge-${entry.fileIndex}`}
                                  fg={theme.hue?.accent?.[200] ?? theme.text.action.secondary.base}
                                  flexShrink={0}
                                  wrapMode="none"
                                  selectable={false}
                                  onMouseUp={(event) => {
                                    if (event.button !== MouseButton.LEFT) return
                                    event.stopPropagation()
                                    openCommentsOverview(fileComments()[0])
                                  }}
                                >
                                  {`${fileComments().length} ${fileComments().length === 1 ? "comment" : "comments"}`}
                                </text>
                              </Show>
                              <Show when={reviewed()}>
                                <text fg={theme.text.muted} flexShrink={0}>
                                  ✓
                                </text>
                              </Show>
                              <Show when={!image()} fallback={<text fg={theme.text.muted}>Image</text>}>
                                <text flexShrink={0} fg={reviewed() ? theme.text.muted : theme.diff.text.added}>
                                  +{entry.file.additions}
                                </text>
                                <text flexShrink={0} fg={reviewed() ? theme.text.muted : theme.diff.text.removed}>
                                  -{entry.file.deletions}
                                </text>
                              </Show>
                              <Show when={reviewed()}>
                                <box position="absolute" left={-inset()} right={-inset()} bottom={0} height={1}>
                                  <CardGap glyph="▀" card={background()} surface={surface()} inset={inset()} />
                                </box>
                              </Show>
                            </box>
                            <Show when={!reviewed()}>
                              <Show when={unmatchedFileComments().length > 0}>
                                <box flexDirection="column" width="100%">
                                  <For each={unmatchedFileComments()}>
                                    {(item) => (
                                      <InlineCommentCard
                                        comment={item}
                                        compact={compact()}
                                        showCode={true}
                                        highlighted={highlightedCommentId() === item.id}
                                        ref={(node) => {
                                          commentNodeById.set(item.id, node)
                                          onCleanup(() => {
                                            if (commentNodeById.get(item.id) === node) commentNodeById.delete(item.id)
                                          })
                                        }}
                                        onEdit={() =>
                                          openCommentEditor(
                                            {
                                              file: item.file,
                                              line: item.line,
                                              side: item.side,
                                              kind: item.kind,
                                              text: item.code,
                                            },
                                            item,
                                          )
                                        }
                                        onDelete={() => deleteComment(item.id)}
                                      />
                                    )}
                                  </For>
                                </box>
                              </Show>
                              <Switch
                                fallback={
                                  <box
                                    width="100%"
                                    flexShrink={0}
                                    paddingLeft={compact() ? 2 : 1}
                                    paddingRight={1}
                                    paddingBottom={1}
                                  >
                                    <text fg={theme.text.muted}>
                                      {mode() === "committed" && image()
                                        ? "Committed image preview unavailable. The working-tree image is not shown."
                                        : entry.file.status === "deleted" && image()
                                          ? "Deleted image. The previous revision is not available for preview."
                                          : "No patch available for this file."}
                                    </text>
                                  </box>
                                }
                              >
                                <Match
                                  when={
                                    mode() !== "committed" &&
                                    entry.file.status !== "deleted" &&
                                    image() &&
                                    props.loadImage
                                  }
                                >
                                  {(load) => <DiffViewerImage file={entry.file.file} load={load()} />}
                                </Match>
                                <Match when={!(mode() === "committed" && image()) && entry.file.patch}>
                                  {(patch) => (
                                    <PatchDiff
                                      ref={(component) => {
                                        patchDiffByFileIndex.set(entry.fileIndex, component)
                                        onCleanup(() => patchDiffByFileIndex.delete(entry.fileIndex))
                                      }}
                                      diff={patch()}
                                      file={entry.file.file}
                                      cursorLine={
                                        !composer() && activeCursor()?.fileIndex === entry.fileIndex
                                          ? activeCursor()!.line
                                          : undefined
                                      }
                                      cursorSide={activeCursor()?.splitSide}
                                      cursorAccent={cursorAccent()}
                                      inlineAnchorKeys={fileInlineAnchors()}
                                      renderInlineAnchor={(anchors) => (
                                        <box flexDirection="column" width="100%">
                                          <For each={anchors}>
                                            {(anchor) => {
                                              const key = commentLocationKey(anchor)
                                              const active = () => {
                                                const current = composer()
                                                return current && commentLocationKey(current.line) === key
                                                  ? current
                                                  : undefined
                                              }
                                              const saved = () => commentByLocation().get(key)
                                              return (
                                                <Show
                                                  when={active()}
                                                  fallback={
                                                    <Show when={saved()}>
                                                      {(item) => (
                                                        <InlineCommentCard
                                                          comment={item()}
                                                          compact={compact()}
                                                          highlighted={highlightedCommentId() === item().id}
                                                          ref={(node) => {
                                                            const id = item().id
                                                            commentNodeById.set(id, node)
                                                            onCleanup(() => {
                                                              if (commentNodeById.get(id) === node) {
                                                                commentNodeById.delete(id)
                                                              }
                                                            })
                                                          }}
                                                          onEdit={() => openCommentEditor(anchor, item())}
                                                          onDelete={() => deleteComment(item().id)}
                                                        />
                                                      )}
                                                    </Show>
                                                  }
                                                >
                                                  {(current) => (
                                                    <InlineCommentComposer
                                                      line={current().line}
                                                      existing={current().existing}
                                                      compact={compact()}
                                                      ref={(node) => {
                                                        composerNode = node
                                                        onCleanup(() => {
                                                          if (composerNode === node) composerNode = undefined
                                                        })
                                                      }}
                                                      onSave={(body) => {
                                                        saveComment(current().line, body, current().existing)
                                                        closeComposer()
                                                      }}
                                                      onCancel={closeComposer}
                                                      onDelete={
                                                        current().existing
                                                          ? () => {
                                                              deleteComment(current().existing!.id)
                                                              closeComposer()
                                                            }
                                                          : undefined
                                                      }
                                                    />
                                                  )}
                                                </Show>
                                              )
                                            }}
                                          </For>
                                        </box>
                                      )}
                                      scroll={() => scroll}
                                      hunkFg={theme.diff.text.hunkHeader}
                                      view={entry.file.status === "modified" ? view() : "unified"}
                                      filetype={filetype(entry.file.file)}
                                      syntaxStyle={currentSyntax()}
                                      showLineNumbers={true}
                                      gutterPadding={compact() ? 1 : 0}
                                      width="100%"
                                      wrapMode="char"
                                      fg={theme.text.base}
                                      addedBg={theme.diff.background.added}
                                      removedBg={theme.diff.background.removed}
                                      contextBg={theme.diff.background.context}
                                      addedSignColor={theme.diff.highlight.added}
                                      removedSignColor={theme.diff.highlight.removed}
                                      lineNumberFg={theme.diff.lineNumber.text}
                                      lineNumberBg={theme.diff.background.context}
                                      addedLineNumberBg={theme.diff.lineNumber.background.added}
                                      removedLineNumberBg={theme.diff.lineNumber.background.removed}
                                      onLineClick={(hunkPatch, rowOffset, side) =>
                                        handlePatchLineClick(entry.file, hunkPatch, rowOffset, side)
                                      }
                                    />
                                  )}
                                </Match>
                              </Switch>
                            </Show>
                          </box>
                        </box>
                      )
                    }}
                  </For>
                </scrollbox>
              </box>
            </box>
          </Match>
        </Switch>
      </box>
      <Show when={!showFileTree() && commentsDrawerOpen()}>
        <DiffViewerCommentsOverview
          comments={comments()}
          fileOrder={fileOrder()}
          inDiffFiles={inDiffFiles()}
          mode="drawer"
          width={width()}
          maxHeight={Math.max(5, Math.min(12, Math.floor(dimensions().height * 0.4)))}
          selectedId={highlightedCommentId()}
          keyboardActive={focused() && !composer()}
          canSendReview={props.canSendReview}
          sendShortcut={sendReviewShortcut()}
          onSelect={jumpToComment}
          onEdit={(item) =>
            openCommentEditor(
              { file: item.file, line: item.line, side: item.side, kind: item.kind, text: item.code },
              item,
            )
          }
          onDelete={(item) => deleteComment(item.id)}
          onSendReview={() => void sendReview()}
          onClose={() => setCommentsDrawerOpen(false)}
        />
      </Show>
      <Show when={compact()}>
        {/* Docked, the footer sits on the terminal background, eased in by a half-cell like the prompt. */}
        <box id="diff-footer" flexShrink={0} backgroundColor={theme.background.base}>
          <Show when={docked()}>
            <box
              height={1}
              flexShrink={0}
              border={["bottom"]}
              borderColor={surface()}
              backgroundColor={theme.background.base}
              customBorderChars={{ ...EmptyBorder, horizontal: "▀" }}
            />
          </Show>
          <box height={1} flexShrink={0} flexDirection="row" gap={2} paddingLeft={2} paddingRight={1}>
            <text
              fg={focused() ? theme.background.action.primary.focused : theme.text.action.primary.disabled}
              attributes={focused() ? 0 : TextAttributes.DIM}
              flexGrow={1}
              minWidth={0}
              wrapMode="none"
              truncate
              selectable={false}
              onMouseUp={(event) => {
                if (event.button !== MouseButton.LEFT) return
                if (!docked()) return close()
                if (!props.panel?.focused) props.panel?.focus()
              }}
            >
              {/* Without a prompt beside the viewer, closing is the way back to the session. */}
              <span>{props.context.keymap.shortcuts(docked() ? "pane.focus.left" : "diff.close")[0] ?? ""}</span>
              <span style={focused() ? { fg: theme.text.muted } : {}}>{docked() ? " focus prompt" : " close"}</span>
            </text>
            <Show when={comments().length > 0}>
              <text
                id="diff-list-comments"
                fg={focused() ? theme.text.base : theme.text.action.primary.disabled}
                attributes={focused() ? 0 : TextAttributes.DIM}
                flexShrink={0}
                wrapMode="none"
                selectable={false}
                onMouseUp={(event) => {
                  if (event.button !== MouseButton.LEFT) return
                  event.stopPropagation()
                  openCommentsOverview()
                }}
              >
                {`${commentsShortcut() ?? "C"}`}
                <span style={focused() ? { fg: theme.text.muted } : {}}>
                  {` comments (${comments().length})`}
                </span>
              </text>
              <text
                id="diff-send-review"
                fg={focused() ? (theme.hue?.accent?.[200] ?? theme.text.action.secondary.base) : theme.text.action.primary.disabled}
                attributes={focused() ? TextAttributes.BOLD : TextAttributes.DIM}
                flexShrink={0}
                wrapMode="none"
                selectable={false}
                onMouseUp={(event) => {
                  if (event.button !== MouseButton.LEFT) return
                  event.stopPropagation()
                  void sendReview()
                }}
              >
                {`${sendReviewShortcut() ?? "S"} send (${comments().length})`}
              </text>
            </Show>
            <box flexShrink={0}>
              <HelpShortcut label="see all" muted={!focused()} />
            </box>
          </box>
          <Show when={docked()}>
            <box height={1} flexShrink={0} />
          </Show>
        </box>
      </Show>
      <Show when={!showFileTree() && !compact()}>
        <box position="absolute" top={0} right={0} width={1} height={1}>
          <HelpShortcut compact />
        </box>
      </Show>
      <Show when={fileMenu()} keyed>
        {(state) => (
          <DiffFileMenu
            context={props.context}
            state={state}
            reviewed={reviewedFileNames().has(files()[state.fileIndex]?.file ?? "")}
            onToggle={() => toggleFileReviewed(state.fileIndex)}
            onClose={() => setFileMenu(undefined)}
          />
        )}
      </Show>
    </box>
  )
}

/** A half-row of base background between cards: the card's color over its width, the pane surface in the insets. */
function CardGap(props: { glyph: "▄" | "▀"; card: RGBA; surface: RGBA; inset: number }) {
  const theme = useTheme()
  const half = (color: RGBA, width?: number) => (
    <box
      height={1}
      flexShrink={0}
      {...(width === undefined ? { flexGrow: 1 } : { width })}
      border={[props.glyph === "▄" ? "top" : "bottom"]}
      borderColor={color}
      backgroundColor={theme.background.base}
      customBorderChars={{ ...EmptyBorder, horizontal: props.glyph }}
    />
  )
  return (
    <box height={1} flexShrink={0} flexDirection="row">
      {/* A zero-width inset still claims a cell, which would notch flush cards. */}
      <Show when={props.inset > 0}>{half(props.surface, props.inset)}</Show>
      {half(props.card)}
      <Show when={props.inset > 0}>{half(props.surface, props.inset)}</Show>
    </box>
  )
}

function DiffViewerHelpDialog(props: { context: Plugin.Context; single: boolean; fullscreen: boolean; tree: boolean }) {
  const dimensions = useTerminalDimensions()
  const theme = props.context.theme.surface("dialog")
  const shortcut =
    (...ids: string[]) =>
    () =>
      ids
        .map((id) => props.context.keymap.shortcuts(id)[0])
        .filter(Boolean)
        .join(" / ")
  const groups = [
    {
      title: "Review",
      rows: [
        { shortcut: () => props.context.keymap.shortcuts("diff.next_file").join(" / "), label: "Next file" },
        { shortcut: () => props.context.keymap.shortcuts("diff.previous_file").join(" / "), label: "Previous file" },
        {
          shortcut: shortcut("diff.mark_reviewed"),
          label: props.single ? "Review + next / reopen" : "Review + collapse / reopen",
        },
        { shortcut: shortcut("diff.comment"), label: "Comment / edit on cursor line (or click)" },
        { shortcut: shortcut("diff.comments"), label: "Toggle comments overview (jump / edit / delete)" },
        { shortcut: shortcut("diff.send_review"), label: "Send review comments to agent" },
        { shortcut: shortcut("diff.next_hunk", "diff.previous_hunk"), label: "Next / previous change" },
        { shortcut: () => "right-click", label: "File menu (heading or tree)" },
      ],
    },
    {
      title: "Scroll",
      rows: [
        { shortcut: shortcut("diff.down", "diff.up"), label: "Cursor line down / up" },
        { shortcut: () => "h / l · ← / →", label: "Left / right side (split view)" },
        { shortcut: shortcut("diff.half_page.down", "diff.half_page.up"), label: "Half page down / up" },
        { shortcut: shortcut("diff.page.down", "diff.page.up"), label: "Page down / up" },
        { shortcut: shortcut("diff.first", "diff.last"), label: "First / last" },
      ],
    },
    {
      title: "View",
      rows: [
        { shortcut: shortcut("diff.toggle_view"), label: "Split / unified" },
        { shortcut: shortcut("diff.single_patch"), label: "All files / single file" },
        ...(props.tree ? [{ shortcut: shortcut("diff.toggle_file_tree"), label: "Show / hide file tree" }] : []),
        { shortcut: shortcut("diff.switch_source"), label: "Switch diff source" },
        ...(props.fullscreen
          ? [{ shortcut: shortcut("diff.toggle_fullscreen"), label: "Full screen / split view" }]
          : []),
        { shortcut: () => props.context.keymap.shortcuts("diff.close").join(" / "), label: "Close diff viewer" },
      ],
    },
  ]

  return (
    <DialogLayout
      header={
        <DialogHeader title="Diff shortcuts" closeLabel="esc close" onClose={() => props.context.ui.dialog.clear()} />
      }
    >
      <scrollbox
        id="diff-help-scroll"
        focused
        height={Math.max(
          1,
          Math.min(
            dimensions().height - 6,
            groups.reduce((height, group) => height + group.rows.length + 2, -1),
          ),
        )}
        horizontalScrollbarOptions={{ visible: false }}
        verticalScrollbarOptions={{ visible: false }}
      >
        <box gap={1}>
          <For each={groups}>
            {(group) => (
              <box flexShrink={0}>
                <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                  {group.title}
                </text>
                <For each={group.rows}>
                  {(row) => (
                    <box flexDirection="row" gap={2}>
                      <text fg={theme.text.base} width={17} flexShrink={0}>
                        {row.shortcut() || "unbound"}
                      </text>
                      <text fg={theme.text.muted} flexGrow={1} minWidth={0}>
                        {row.label}
                      </text>
                    </box>
                  )}
                </For>
              </box>
            )}
          </For>
        </box>
      </scrollbox>
    </DialogLayout>
  )
}

function Commands(props: { context: Plugin.Context }) {
  const config = useConfig()
  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "diff.open",
        title: "Open diff viewer",
        slash: { name: "diff" },
        group: "VCS",
        palette: true,
        run() {
          const route = props.context.ui.router.current()
          props.context.ui.dialog.clear()
          const current = props.context.ui.panel.current()
          if (route.type === "session" && current?.sessionID === route.sessionID && current.name === ROUTE) {
            props.context.ui.panel.close()
            return
          }
          // Outside a session there is no panel slot, so /diff falls back to the full-screen route.
          if (
            props.context.ui.panel.open(ROUTE, {
              presentation: config.data.diffs?.fullscreen === true ? "fullscreen" : "panel",
            })
          )
            return
          const returnRoute: Route =
            route.type === "home"
              ? { type: "home" }
              : route.type === "session"
                ? { type: "session", sessionID: route.sessionID }
                : {
                    type: "plugin",
                    id: route.id,
                    name: route.name,
                    ...(route.data ? { data: { ...route.data } } : {}),
                  }
          props.context.ui.router.navigate({
            type: "plugin",
            name: ROUTE,
            data: {
              sessionID: route.type === "session" ? route.sessionID : undefined,
              returnRoute,
            },
          })
        },
      },
    ],
  }))
  return null
}

export default Plugin.define({
  id: "mi.diffs",
  setup(context) {
    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === ROUTE}>
          <DiffViewer context={context} sessionID={panel.sessionID} panel={panel} onClose={panel.close} />
        </Show>
      ),
    })
    context.ui.router.register({
      name: ROUTE,
      render: ({ data }) => <DiffRoute context={context} data={data} />,
    })
    context.ui.slot({ append: "app", render: () => <Commands context={context} /> })
  },
})
