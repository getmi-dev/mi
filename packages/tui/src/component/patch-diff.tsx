/** @jsxImportSource @opentui/solid */
import {
  BoxRenderable,
  CodeRenderable,
  DiffRenderable,
  LineNumberRenderable,
  MouseButton,
  RGBA,
  getTreeSitterClient,
  parseColor,
  type ColorInput,
  type DiffGutterOptions,
  type MouseEvent,
  type OnHighlightCallback,
  type Renderable,
  type ScrollBoxRenderable,
  type SimpleHighlight,
} from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { useRenderer } from "@opentui/solid"
import { batch, createEffect, createMemo, createSignal, For, onCleanup, Show, splitProps } from "solid-js"
import { tint } from "../theme/color"
import { splitAddedPatch, splitPatchHunks, type AddedPatchChunk } from "../util/diff"
import {
  commentLocationKey,
  parsePatchLines,
  resolvePatchLineAtRow,
  splitHunkWithAnchors,
  type AnchoredHunkSegment,
  type DiffCommentLine,
} from "../feature-plugins/system/diff-viewer-comments"

export interface PatchDiffRef {
  readonly hunks: () => readonly (DiffRenderable | BoxRenderable)[]
  readonly cursorRect: () => { readonly y: number; readonly height: number } | undefined
  readonly lineAtScreenY: (screenY: number, preferredSide: "left" | "right") => DiffCommentLine | undefined
}

// Smaller patches render fine as a single DiffRenderable; only split files large enough to stall the TUI.
const VIRTUAL_MIN_LINES = 3000
const VIRTUAL_CHUNK_LINES = 128

type Props = Omit<JSX.IntrinsicElements["diff"], "diff" | "lineNumberBg" | "ref"> & {
  diff: string
  hunkFg: ColorInput
  lineNumberBg: ColorInput
  ref?: (value: PatchDiffRef) => void
  scroll?: () => ScrollBoxRenderable | undefined
  /** Extra gutter columns before the line numbers, painted in each row's color. */
  gutterPadding?: number
  /** File path used when splitting hunks for inline anchored elements (comments / composer). */
  file?: string
  /** Set of `commentLocationKey` values that split hunks and render inline beneath their code line. */
  inlineAnchorKeys?: ReadonlySet<string>
  /** Renders inline UI directly underneath the anchored code line(s). */
  renderInlineAnchor?: (anchors: readonly DiffCommentLine[]) => JSX.Element
  /** Active keyboard cursor line inside this file, if any. */
  cursorLine?: DiffCommentLine
  /** Active column in split view ("left" | "right"). */
  cursorSide?: "left" | "right"
  /** Accent color for the active cursor highlight and gutter marker. */
  cursorAccent?: RGBA
  /** Fired on a clean left-click (not a drag selection) on a diff row. */
  onLineClick?: (hunkPatch: string, rowOffset: number, side: "left" | "right") => void
}

export function PatchDiff(props: Props) {
  const renderer = useRenderer()
  const [local, diffProps] = splitProps(props, [
    "diff",
    "hunkFg",
    "lineNumberBg",
    "ref",
    "scroll",
    "gutterPadding",
    "file",
    "inlineAnchorKeys",
    "renderInlineAnchor",
    "cursorLine",
    "cursorSide",
    "cursorAccent",
    "onLineClick",
  ])
  const hunks = createMemo(() => splitPatchHunks(local.diff))
  const chunks = createMemo(() => {
    if (!local.scroll) return
    const result = splitAddedPatch(local.diff, VIRTUAL_CHUNK_LINES)
    return result && lineCount(result) > VIRTUAL_MIN_LINES ? result : undefined
  })
  // Hunks, virtual chunks and split sides each have their own gutter; give them all one width so the code lines up.
  const gutter = createMemo((): DiffGutterOptions => {
    const items = chunks()
    const paddingLeft = 1 + (local.gutterPadding ?? 0)
    if (items) return { paddingLeft, minDigits: String(lineCount(items)).length }
    const last = [...local.diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].flatMap((match) => [
      Number(match[1]) + Number(match[2] ?? 1) - 1,
      Number(match[3]) + Number(match[4] ?? 1) - 1,
    ])
    return { paddingLeft, minDigits: String(Math.max(1, ...last)).length }
  })
  const nodes = new Map<string, DiffRenderable>()
  const segmentPatches = new Map<string, string>()
  const hunkRoots = new Map<number, DiffRenderable>()
  let virtualRoot: BoxRenderable | undefined

  type RestorableKind = "added" | "removed" | "context" | "empty"
  let appliedHighlights: { side: LineNumberRenderable; row: number; kind: RestorableKind }[] = []

  const resolveRgba = (color: ColorInput | undefined, fallback: ColorInput): RGBA =>
    parseColor(color ?? fallback)

  const originalLineColors = (kind: RestorableKind): { gutter: RGBA; content: RGBA } | undefined => {
    if (kind === "empty") return undefined
    if (kind === "added") {
      return {
        gutter: resolveRgba(diffProps.addedLineNumberBg, local.lineNumberBg),
        content: resolveRgba(diffProps.addedBg, local.lineNumberBg),
      }
    }
    if (kind === "removed") {
      return {
        gutter: resolveRgba(diffProps.removedLineNumberBg, local.lineNumberBg),
        content: resolveRgba(diffProps.removedBg, local.lineNumberBg),
      }
    }
    return {
      gutter: resolveRgba(local.lineNumberBg, local.lineNumberBg),
      content: resolveRgba(diffProps.contextBg, local.lineNumberBg),
    }
  }

  const restoreApplied = () => {
    if (appliedHighlights.length === 0) return
    const items = appliedHighlights
    appliedHighlights = []
    for (const item of items) {
      if (item.side.isDestroyed) continue
      const colors = originalLineColors(item.kind)
      if (colors) item.side.setLineColor(item.row, colors)
      else item.side.clearLineColor(item.row)
      if (item.kind === "added") {
        item.side.setLineSign(item.row, { after: " +", afterColor: diffProps.addedSignColor })
      } else if (item.kind === "removed") {
        item.side.setLineSign(item.row, { after: " -", afterColor: diffProps.removedSignColor })
      } else {
        item.side.clearLineSign(item.row)
      }
    }
  }

  const findCursorMatch = () => {
    const cursor = local.cursorLine
    const file = local.file
    if (!cursor || !file) return undefined
    const key = commentLocationKey(cursor)
    const isSplit = diffProps.view === "split"
    for (const [nodeKey, node] of nodes) {
      if (node.isDestroyed) continue
      const patch = segmentPatches.get(nodeKey)
      if (!patch) continue
      const lines = parsePatchLines(file, patch)
      const unifiedIdx = lines.findIndex((line) => commentLocationKey(line) === key)
      if (unifiedIdx === -1) continue
      const sides = findSides(node)
      if (!isSplit || sides.length < 2) {
        const side = sides[0]
        if (!side) return undefined
        return { node, isSplit: false as const, primarySide: side, logicalRow: unifiedIdx, cursor }
      }
      const leftSide = sides[0]!
      const rightSide = sides[1]!
      if (cursor.side === "old") {
        const row = findLogicalRowByLineNumber(leftSide, cursor.line)
        if (row === undefined) return undefined
        return { node, isSplit: true as const, leftSide, rightSide, primary: "left" as const, logicalRow: row, cursor }
      }
      const row = findLogicalRowByLineNumber(rightSide, cursor.line)
      if (row === undefined) return undefined
      const primary: "left" | "right" = cursor.kind === "context" && local.cursorSide === "left" ? "left" : "right"
      return { node, isSplit: true as const, leftSide, rightSide, primary, logicalRow: row, cursor }
    }
    return undefined
  }

  const applyCursorHighlight = () => {
    restoreApplied()
    const accent = local.cursorAccent
    if (!accent || !local.cursorLine) return
    const match = findCursorMatch()
    if (!match) return

    const paintSide = (side: LineNumberRenderable, row: number, kind: RestorableKind, primary: boolean) => {
      const base = originalLineColors(kind) ?? {
        gutter: resolveRgba(local.lineNumberBg, local.lineNumberBg),
        content: resolveRgba(diffProps.contextBg, local.lineNumberBg),
      }
      side.setLineColor(row, {
        gutter: tint(base.gutter, accent, primary ? 0.3 : 0.12),
        content: tint(base.content, accent, primary ? 0.2 : 0.08),
      })
      if (primary) {
        const marker = kind === "added" ? "▸+" : kind === "removed" ? "▸-" : "▸ "
        side.setLineSign(row, { after: marker, afterColor: accent })
      }
      appliedHighlights.push({ side, row, kind })
    }

    if (!match.isSplit) {
      paintSide(match.primarySide, match.logicalRow, match.cursor.kind, true)
      return
    }

    const leftKind: RestorableKind = match.leftSide.getLineNumbers().has(match.logicalRow)
      ? match.leftSide.getLineSigns().get(match.logicalRow)?.after?.includes("-")
        ? "removed"
        : "context"
      : "empty"
    const rightKind: RestorableKind = match.rightSide.getLineNumbers().has(match.logicalRow)
      ? match.rightSide.getLineSigns().get(match.logicalRow)?.after?.includes("+")
        ? "added"
        : "context"
      : "empty"
    paintSide(match.leftSide, match.logicalRow, leftKind, match.primary === "left")
    paintSide(match.rightSide, match.logicalRow, rightKind, match.primary === "right")
  }

  const scheduleCursorHighlight = () => {
    applyCursorHighlight()
    queueMicrotask(() => applyCursorHighlight())
  }

  createEffect(() => {
    local.cursorLine
    local.cursorSide
    local.cursorAccent
    diffProps.view
    local.inlineAnchorKeys
    local.diff
    scheduleCursorHighlight()
  })

  onCleanup(() => restoreApplied())

  local.ref?.({
    hunks: () => {
      if (chunks()) return virtualRoot && !virtualRoot.isDestroyed ? [virtualRoot] : []
      return [...hunkRoots.entries()]
        .sort(([left], [right]) => left - right)
        .map(([, node]) => node)
        .filter((node) => !node.isDestroyed)
    },
    cursorRect: () => {
      const match = findCursorMatch()
      if (!match || match.node.isDestroyed) return undefined
      const codes = findCodes(match.node)
      const target =
        match.isSplit && codes.length >= 2
          ? match.primary === "left"
            ? codes[0]
            : codes[1]
          : codes[0]
      const sources = target?.lineInfo?.lineSources
      if (sources && sources.length > 0) {
        const start = sources.indexOf(match.logicalRow)
        if (start !== -1) {
          let end = start
          while (end + 1 < sources.length && sources[end + 1] === match.logicalRow) end++
          return { y: match.node.y + start, height: end - start + 1 }
        }
      }
      return { y: match.node.y + match.logicalRow, height: 1 }
    },
    lineAtScreenY: (screenY: number, preferredSide: "left" | "right") => {
      const file = local.file
      if (!file) return undefined
      const isSplit = diffProps.view === "split"
      for (const [nodeKey, node] of nodes) {
        if (node.isDestroyed) continue
        if (screenY < node.y || screenY >= node.y + node.height) continue
        const patch = segmentPatches.get(nodeKey)
        if (!patch) continue
        const visualRow = Math.max(0, screenY - node.y)
        const logicalRow = resolveLogicalRow(node, visualRow, isSplit, preferredSide)
        return resolvePatchLineAtRow(file, patch, isSplit ? "split" : "unified", logicalRow, preferredSide)
      }
      return undefined
    },
  })

  const register = (key: string, node: DiffRenderable, patch: string, hunkIndex?: number) => {
    nodes.set(key, node)
    segmentPatches.set(key, patch)
    if (hunkIndex !== undefined) hunkRoots.set(hunkIndex, node)
    const onLineInfo = () => queueMicrotask(() => applyCursorHighlight())
    const attached: CodeRenderable[] = []
    queueMicrotask(() => {
      if (node.isDestroyed) return
      for (const code of findCodes(node)) {
        code.on("line-info-change", onLineInfo)
        attached.push(code)
      }
      applyCursorHighlight()
    })
    onCleanup(() => {
      for (const code of attached) code.off("line-info-change", onLineInfo)
      if (nodes.get(key) === node) {
        nodes.delete(key)
        segmentPatches.delete(key)
      }
      if (hunkIndex !== undefined && hunkRoots.get(hunkIndex) === node) hunkRoots.delete(hunkIndex)
    })
  }

  let pointerDown: { x: number; y: number; key: string } | undefined
  const handleMouseDown = (key: string, event: MouseEvent) => {
    if (!local.onLineClick || event.button !== MouseButton.LEFT) return
    pointerDown = { x: event.x, y: event.y, key }
  }
  const handleMouseUp = (key: string, hunkPatch: string, event: MouseEvent) => {
    const down = pointerDown
    pointerDown = undefined
    if (!local.onLineClick || event.button !== MouseButton.LEFT || !down || down.key !== key) return
    if (Math.abs(event.x - down.x) > 1 || Math.abs(event.y - down.y) > 1) return
    if (renderer.getSelection()?.getSelectedText()) return
    renderer.clearSelection()
    const node = nodes.get(key)
    if (!node || node.isDestroyed) return
    const isSplit = diffProps.view === "split"
    const side: "left" | "right" = isSplit && event.x < node.x + node.width / 2 ? "left" : "right"
    const visualRow = Math.max(0, event.y - node.y)
    const logicalRow = resolveLogicalRow(node, visualRow, isSplit, side)
    event.stopPropagation()
    local.onLineClick(hunkPatch, logicalRow, side)
  }

  return (
    <Show
      when={chunks()}
      fallback={
        <For each={hunks()}>
          {(hunk, index) => {
            const segments = createMemo<readonly AnchoredHunkSegment[]>(() => {
              const keys = local.inlineAnchorKeys
              if (!local.file || !keys || keys.size === 0) {
                return [{ key: "0", patch: hunk.patch, rows: hunk.rows ?? 0, anchors: [] }]
              }
              return splitHunkWithAnchors(
                local.file,
                hunk.patch,
                diffProps.view === "split" ? "split" : "unified",
                keys,
              )
            })
            return (
              <>
                <Show when={index() > 0}>
                  <box width="100%" height={1} backgroundColor={local.lineNumberBg}>
                    <text fg={local.hunkFg} bg={local.lineNumberBg}>
                      {` ${hunk.header ?? ""}`}
                    </text>
                  </box>
                </Show>
                <For each={segments()}>
                  {(segment, segIndex) => {
                    const nodeKey = () => `${index()}:${segIndex()}:${segment.key}`
                    return (
                      <>
                        <diff
                          {...diffProps}
                          ref={(node: DiffRenderable) =>
                            register(nodeKey(), node, segment.patch, segIndex() === 0 ? index() : undefined)
                          }
                          diff={segment.patch}
                          minHeight={segment.rows || hunk.rows}
                          lineNumberBg={local.lineNumberBg}
                          gutter={gutter()}
                          onMouseDown={(event: MouseEvent) => handleMouseDown(nodeKey(), event)}
                          onMouseUp={(event: MouseEvent) => handleMouseUp(nodeKey(), segment.patch, event)}
                        />
                        <Show when={segment.anchors.length > 0 && local.renderInlineAnchor}>
                          {local.renderInlineAnchor!(segment.anchors)}
                        </Show>
                      </>
                    )
                  }}
                </For>
              </>
            )
          }}
        </For>
      }
    >
      {(items) => (
        <VirtualAddedPatch
          chunks={items()}
          scroll={local.scroll!}
          diffProps={diffProps}
          lineNumberBg={local.lineNumberBg}
          gutter={gutter()}
          file={local.file}
          inlineAnchorKeys={local.inlineAnchorKeys}
          renderInlineAnchor={local.renderInlineAnchor}
          cursorLine={local.cursorLine}
          register={register}
          registerRoot={(root) => (virtualRoot = root)}
          onMouseDown={handleMouseDown}
          onMouseUp={handleMouseUp}
        />
      )}
    </Show>
  )
}

// Chunks render without wrapping so each one is exactly `rows` tall. Offscreen chunks become fixed-height
// placeholders, and the chunks overlapping the viewport (plus one on each side) follow from the scroll offset.
function VirtualAddedPatch(props: {
  chunks: readonly AddedPatchChunk[]
  scroll: () => ScrollBoxRenderable | undefined
  diffProps: Omit<JSX.IntrinsicElements["diff"], "diff" | "lineNumberBg" | "ref">
  lineNumberBg: ColorInput
  gutter: DiffGutterOptions
  file?: string
  inlineAnchorKeys?: ReadonlySet<string>
  renderInlineAnchor?: (anchors: readonly DiffCommentLine[]) => JSX.Element
  cursorLine?: DiffCommentLine
  register: (key: string, node: DiffRenderable, patch: string) => void
  registerRoot: (root: BoxRenderable) => void
  onMouseDown: (key: string, event: MouseEvent) => void
  onMouseUp: (key: string, hunkPatch: string, event: MouseEvent) => void
}) {
  const renderer = useRenderer()
  const [first, setFirst] = createSignal(0)
  const [last, setLast] = createSignal(0)
  // A chunk is not valid source on its own (a slice of a JSON object parses as an error), so highlight
  // the whole file once and give each chunk its slice of the result.
  const contents = createMemo(() => props.chunks.map((chunk) => chunk.lines.map((line) => line.slice(1)).join("\n")))
  const offsets = createMemo(() => {
    const out: number[] = []
    let sum = 0
    for (const content of contents()) {
      out.push(sum)
      sum += content.length + 1
    }
    return out
  })
  const fileHighlights = createMemo(() => {
    const filetype = props.diffProps.filetype
    if (!filetype) return
    return (
      getTreeSitterClient()
        .highlightOnce(contents().join("\n"), filetype)
        .then((result) => result.highlights)
        // Rejects when the renderer tears down the client mid-parse; chunks then keep their own highlights.
        .catch(() => undefined)
    )
  })
  const chunkHighlights =
    (index: number): OnHighlightCallback =>
    async () => {
      const all = await fileHighlights()
      if (!all) return
      const start = offsets()[index]
      const end = start + contents()[index].length
      const out: SimpleHighlight[] = []
      for (const highlight of all) {
        if (highlight[0] < end && highlight[1] > start) {
          out.push([Math.max(highlight[0], start) - start, Math.min(highlight[1], end) - start, highlight[2], highlight[3]])
        }
      }
      return out
    }

  const chunkHasAnchor = (index: number, rows: number) => {
    const startLine = index * VIRTUAL_CHUNK_LINES + 1
    if (props.cursorLine && props.cursorLine.line >= startLine && props.cursorLine.line < startLine + rows) return true
    const keys = props.inlineAnchorKeys
    if (!props.file || !keys || keys.size === 0) return false
    for (let offset = 0; offset < rows; offset++) {
      if (keys.has(commentLocationKey({ file: props.file, line: startLine + offset, side: "new" }))) return true
    }
    return false
  }

  return (
    <box
      width="100%"
      ref={(root: BoxRenderable) => {
        props.registerRoot(root)
        root.onLifecyclePass = () => {
          const scroll = props.scroll()
          if (!scroll) return
          // ScrollBox's scroll position is not a Solid signal; observe it during the render pass.
          const top = scroll.scrollTop - (root.y - scroll.content.y)
          batch(() => {
            setFirst(Math.floor(top / VIRTUAL_CHUNK_LINES))
            setLast(Math.floor((top + scroll.viewport.height) / VIRTUAL_CHUNK_LINES))
          })
        }
        renderer.registerLifecyclePass(root)
        onCleanup(() => renderer.unregisterLifecyclePass(root))
      }}
    >
      <For each={props.chunks}>
        {(chunk, index) => {
          const anchored = () => chunkHasAnchor(index(), chunk.rows)
          const segments = createMemo<readonly AnchoredHunkSegment[]>(() => {
            if (!anchored() || !props.file) {
              return [{ key: "0", patch: chunk.patch, rows: chunk.rows, anchors: [] }]
            }
            return splitHunkWithAnchors(props.file, chunk.patch, "unified", props.inlineAnchorKeys)
          })
          return (
            <Show
              when={anchored() || (index() >= first() - 1 && index() <= last() + 1)}
              fallback={<box height={chunk.rows} />}
            >
              <For each={segments()}>
                {(segment, segIndex) => {
                  const nodeKey = () => `v:${index()}:${segIndex()}:${segment.key}`
                  return (
                    <>
                      <diff
                        {...props.diffProps}
                        ref={(node: DiffRenderable) => {
                          props.register(nodeKey(), node, segment.patch)
                          if (segments().length === 1) {
                            // DiffRenderable creates its CodeRenderable after ref runs; setting onHighlight re-highlights.
                            queueMicrotask(() => {
                              const code = findCode(node)
                              if (code) code.onHighlight = chunkHighlights(index())
                            })
                          }
                        }}
                        diff={segment.patch}
                        wrapMode="none"
                        height={segment.rows}
                        lineNumberBg={props.lineNumberBg}
                        gutter={props.gutter}
                        onMouseDown={(event: MouseEvent) => props.onMouseDown(nodeKey(), event)}
                        onMouseUp={(event: MouseEvent) => props.onMouseUp(nodeKey(), segment.patch, event)}
                      />
                      <Show when={segment.anchors.length > 0 && props.renderInlineAnchor}>
                        {props.renderInlineAnchor!(segment.anchors)}
                      </Show>
                    </>
                  )
                }}
              </For>
            </Show>
          )
        }}
      </For>
    </box>
  )
}

function findCodes(node: Renderable, out: CodeRenderable[] = []): CodeRenderable[] {
  if (node instanceof CodeRenderable) out.push(node)
  for (const child of node.getChildren()) findCodes(child, out)
  return out
}

function findSides(node: DiffRenderable): LineNumberRenderable[] {
  return node.getChildren().filter((child): child is LineNumberRenderable => child instanceof LineNumberRenderable)
}

function findLogicalRowByLineNumber(side: LineNumberRenderable, lineNumber: number): number | undefined {
  for (const [row, num] of side.getLineNumbers()) {
    if (num === lineNumber) return row
  }
  return undefined
}

function findCode(node: Renderable): CodeRenderable | undefined {
  return findCodes(node)[0]
}

function resolveLogicalRow(node: DiffRenderable, visualRow: number, isSplit: boolean, side: "left" | "right"): number {
  const codes = findCodes(node)
  const target = isSplit && codes.length >= 2 ? (side === "left" ? codes[0] : codes[1]) : codes[0]
  const sources = target?.lineInfo?.lineSources
  if (sources && sources.length > 0) {
    const clamped = Math.max(0, Math.min(visualRow, sources.length - 1))
    const mapped = sources[clamped]
    if (typeof mapped === "number") return mapped
  }
  return visualRow
}

function lineCount(chunks: readonly AddedPatchChunk[]) {
  return chunks.reduce((count, chunk) => count + chunk.rows, 0)
}
