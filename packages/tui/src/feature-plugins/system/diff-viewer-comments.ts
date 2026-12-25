export type DiffLineSide = "new" | "old"

export interface DiffCommentLine {
  readonly file: string
  readonly line: number
  readonly side: DiffLineSide
  readonly kind: "context" | "added" | "removed"
  readonly text: string
}

export interface DiffReviewComment {
  readonly id: string
  readonly file: string
  readonly line: number
  readonly side: DiffLineSide
  readonly kind: "context" | "added" | "removed"
  readonly code: string
  readonly body: string
}

export interface SplitPatchRow {
  readonly left?: DiffCommentLine
  readonly right?: DiffCommentLine
}

export interface AnchoredHunkSegment {
  readonly key: string
  readonly patch: string
  readonly rows: number
  readonly anchors: readonly DiffCommentLine[]
}

export interface DiffCursorRow {
  readonly file: string
  readonly hunkIndex: number
  readonly unified?: DiffCommentLine
  readonly left?: DiffCommentLine
  readonly right?: DiffCommentLine
}

/** Builds the ordered list of vertical keyboard cursor stops for a file patch. */
export function buildFileCursorRows(file: string, patch: string, view: "split" | "unified"): DiffCursorRow[] {
  const rawLines = patch.replace(/\n$/, "").split("\n")
  const hunks: DiffCommentLine[][] = []
  let current: DiffCommentLine[] | undefined
  let oldLine = 0
  let newLine = 0

  for (const raw of rawLines) {
    const match = HUNK_HEADER.exec(raw)
    if (match) {
      current = []
      hunks.push(current)
      oldLine = Number(match[1])
      newLine = Number(match[2])
      continue
    }
    if (!current) continue
    if (raw.startsWith("\\")) continue
    if (raw.startsWith("+")) {
      current.push({ file, line: newLine, side: "new", kind: "added", text: raw.slice(1) })
      newLine++
    } else if (raw.startsWith("-")) {
      current.push({ file, line: oldLine, side: "old", kind: "removed", text: raw.slice(1) })
      oldLine++
    } else if (raw.startsWith(" ")) {
      current.push({ file, line: newLine, side: "new", kind: "context", text: raw.slice(1) })
      oldLine++
      newLine++
    }
  }

  const rows: DiffCursorRow[] = []
  for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex++) {
    const hunkLines = hunks[hunkIndex]!
    if (view === "unified") {
      for (const line of hunkLines) {
        rows.push({ file, hunkIndex, unified: line })
      }
    } else {
      for (const pair of buildSplitPatchRows(hunkLines)) {
        rows.push({ file, hunkIndex, left: pair.left, right: pair.right })
      }
    }
  }
  return rows
}

/** Resolves the active diff line and split column for a cursor row given a preferred side. */
export function resolveCursorRowLine(
  row: DiffCursorRow,
  preferredSide: "left" | "right",
): { readonly line: DiffCommentLine; readonly splitSide: "left" | "right" } | undefined {
  if (row.unified) return { line: row.unified, splitSide: "right" }
  if (preferredSide === "left") {
    if (row.left) return { line: row.left, splitSide: "left" }
    if (row.right) return { line: row.right, splitSide: "right" }
    return undefined
  }
  if (row.right) return { line: row.right, splitSide: "right" }
  if (row.left) return { line: row.left, splitSide: "left" }
  return undefined
}

/** Checks whether a cursor row contains the given comment location key. */
export function cursorRowMatchesKey(row: DiffCursorRow, key: string): boolean {
  if (row.unified) return commentLocationKey(row.unified) === key
  if (row.left && commentLocationKey(row.left) === key) return true
  if (row.right && commentLocationKey(row.right) === key) return true
  return false
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

type TrackedPatchLine = DiffCommentLine & {
  readonly raw: string
  readonly oldLine: number
  readonly newLine: number
  noNewline?: string
}

function parseTrackedHunk(file: string, patch: string) {
  const rawLines = patch.replace(/\n$/, "").split("\n")
  const prefixLines: string[] = []
  const tracked: TrackedPatchLine[] = []
  let inHunk = false
  let oldStart = 1
  let newStart = 1
  let oldLine = 0
  let newLine = 0

  for (const raw of rawLines) {
    const match = HUNK_HEADER.exec(raw)
    if (match) {
      inHunk = true
      oldStart = Number(match[1])
      newStart = Number(match[2])
      oldLine = oldStart
      newLine = newStart
      continue
    }
    if (!inHunk) {
      prefixLines.push(raw)
      continue
    }
    if (raw.startsWith("\\")) {
      const prev = tracked.at(-1)
      if (prev) prev.noNewline = raw
      continue
    }
    if (raw.startsWith("+")) {
      tracked.push({ file, line: newLine, side: "new", kind: "added", text: raw.slice(1), raw, oldLine, newLine })
      newLine++
    } else if (raw.startsWith("-")) {
      tracked.push({ file, line: oldLine, side: "old", kind: "removed", text: raw.slice(1), raw, oldLine, newLine })
      oldLine++
    } else if (raw.startsWith(" ")) {
      tracked.push({ file, line: newLine, side: "new", kind: "context", text: raw.slice(1), raw, oldLine, newLine })
      oldLine++
      newLine++
    }
  }

  return {
    prefix: prefixLines.length > 0 ? `${prefixLines.join("\n")}\n` : "",
    oldStart,
    newStart,
    lines: tracked,
  }
}

function formatSubPatch(
  prefix: string,
  oldStart: number,
  oldCount: number,
  newStart: number,
  newCount: number,
  bodyLines: readonly string[],
): string {
  const headerOld = oldCount === 0 ? Math.max(0, oldStart - 1) : oldStart
  const headerNew = newCount === 0 ? Math.max(0, newStart - 1) : newStart
  return `${prefix}@@ -${headerOld},${oldCount} +${headerNew},${newCount} @@\n${bodyLines.join("\n")}\n`
}

function buildUnifiedSlicePatch(prefix: string, lines: readonly TrackedPatchLine[]): string {
  const firstOld = lines.find((line) => line.kind !== "added")
  const firstNew = lines.find((line) => line.kind !== "removed")
  const oldStart = firstOld ? firstOld.oldLine : lines[0]!.oldLine
  const newStart = firstNew ? firstNew.newLine : lines[0]!.newLine
  let oldCount = 0
  let newCount = 0
  const body: string[] = []
  for (const line of lines) {
    if (line.kind !== "added") oldCount++
    if (line.kind !== "removed") newCount++
    body.push(line.raw)
    if (line.noNewline) body.push(line.noNewline)
  }
  return formatSubPatch(prefix, oldStart, oldCount, newStart, newCount, body)
}

interface TrackedSplitRow {
  readonly left?: TrackedPatchLine
  readonly right?: TrackedPatchLine
  readonly context: boolean
  readonly oldCursor: number
  readonly newCursor: number
}

function buildTrackedSplitRows(lines: readonly TrackedPatchLine[]): TrackedSplitRow[] {
  const rows: TrackedSplitRow[] = []
  let index = 0

  while (index < lines.length) {
    const current = lines[index]!
    if (current.kind === "context") {
      rows.push({
        left: current,
        right: current,
        context: true,
        oldCursor: current.oldLine,
        newCursor: current.newLine,
      })
      index++
      continue
    }

    const removed: TrackedPatchLine[] = []
    const added: TrackedPatchLine[] = []
    const baseOld = current.oldLine
    const baseNew = current.newLine
    while (index < lines.length && lines[index]!.kind !== "context") {
      const entry = lines[index]!
      if (entry.kind === "removed") removed.push(entry)
      else added.push(entry)
      index++
    }

    const count = Math.max(removed.length, added.length)
    for (let offset = 0; offset < count; offset++) {
      const left = removed[offset]
      const right = added[offset]
      rows.push({
        left,
        right,
        context: false,
        oldCursor: left ? left.oldLine : baseOld + removed.length,
        newCursor: right ? right.newLine : baseNew + added.length,
      })
    }
  }

  return rows
}

function buildSplitSlicePatch(prefix: string, rows: readonly TrackedSplitRow[]): string {
  const firstOld = rows.find((row) => row.left)
  const firstNew = rows.find((row) => row.right)
  const oldStart = firstOld?.left ? firstOld.left.oldLine : rows[0]!.oldCursor
  const newStart = firstNew?.right ? firstNew.right.newLine : rows[0]!.newCursor
  let oldCount = 0
  let newCount = 0
  const body: string[] = []

  let index = 0
  while (index < rows.length) {
    const row = rows[index]!
    if (row.context && row.right) {
      oldCount++
      newCount++
      body.push(row.right.raw)
      if (row.right.noNewline) body.push(row.right.noNewline)
      index++
      continue
    }

    const leftGroup: TrackedPatchLine[] = []
    const rightGroup: TrackedPatchLine[] = []
    while (index < rows.length && !rows[index]!.context) {
      const current = rows[index]!
      if (current.left) leftGroup.push(current.left)
      if (current.right) rightGroup.push(current.right)
      index++
    }
    for (const item of leftGroup) {
      oldCount++
      body.push(item.raw)
      if (item.noNewline) body.push(item.noNewline)
    }
    for (const item of rightGroup) {
      newCount++
      body.push(item.raw)
      if (item.noNewline) body.push(item.noNewline)
    }
  }

  return formatSubPatch(prefix, oldStart, oldCount, newStart, newCount, body)
}

/**
 * Splits a single-hunk patch at every anchored line so inline comment cards and
 * inline composers render directly beneath the exact code line in both unified and split views.
 */
export function splitHunkWithAnchors(
  file: string,
  hunkPatch: string,
  view: "split" | "unified",
  anchorKeys: ReadonlySet<string> | undefined,
): AnchoredHunkSegment[] {
  const parsed = parseTrackedHunk(file, hunkPatch)
  if (!anchorKeys || anchorKeys.size === 0 || parsed.lines.length === 0) {
    const rows = view === "split" ? buildTrackedSplitRows(parsed.lines).length : parsed.lines.length
    return [{ key: "0", patch: hunkPatch, rows, anchors: [] }]
  }

  if (view === "unified") {
    const hasMatch = parsed.lines.some((line) => anchorKeys.has(commentLocationKey(line)))
    if (!hasMatch) return [{ key: "0", patch: hunkPatch, rows: parsed.lines.length, anchors: [] }]

    const segments: AnchoredHunkSegment[] = []
    let slice: TrackedPatchLine[] = []
    for (const line of parsed.lines) {
      slice.push(line)
      if (anchorKeys.has(commentLocationKey(line))) {
        segments.push({
          key: `${segments.length}:${commentLocationKey(line)}`,
          patch: buildUnifiedSlicePatch(parsed.prefix, slice),
          rows: slice.length,
          anchors: [
            { file: line.file, line: line.line, side: line.side, kind: line.kind, text: line.text },
          ],
        })
        slice = []
      }
    }
    if (slice.length > 0) {
      segments.push({
        key: `${segments.length}:tail`,
        patch: buildUnifiedSlicePatch(parsed.prefix, slice),
        rows: slice.length,
        anchors: [],
      })
    }
    return segments
  }

  const rows = buildTrackedSplitRows(parsed.lines)
  const matchRow = (row: TrackedSplitRow): DiffCommentLine[] => {
    if (row.context && row.right) {
      return anchorKeys.has(commentLocationKey(row.right))
        ? [{ file: row.right.file, line: row.right.line, side: row.right.side, kind: row.right.kind, text: row.right.text }]
        : []
    }
    const matched: DiffCommentLine[] = []
    if (row.left && anchorKeys.has(commentLocationKey(row.left))) {
      matched.push({
        file: row.left.file,
        line: row.left.line,
        side: row.left.side,
        kind: row.left.kind,
        text: row.left.text,
      })
    }
    if (row.right && anchorKeys.has(commentLocationKey(row.right))) {
      matched.push({
        file: row.right.file,
        line: row.right.line,
        side: row.right.side,
        kind: row.right.kind,
        text: row.right.text,
      })
    }
    return matched
  }

  if (!rows.some((row) => matchRow(row).length > 0)) {
    return [{ key: "0", patch: hunkPatch, rows: rows.length, anchors: [] }]
  }

  const segments: AnchoredHunkSegment[] = []
  let slice: TrackedSplitRow[] = []
  for (const row of rows) {
    slice.push(row)
    const anchors = matchRow(row)
    if (anchors.length > 0) {
      segments.push({
        key: `${segments.length}:${anchors.map(commentLocationKey).join("|")}`,
        patch: buildSplitSlicePatch(parsed.prefix, slice),
        rows: slice.length,
        anchors,
      })
      slice = []
    }
  }
  if (slice.length > 0) {
    segments.push({
      key: `${segments.length}:tail`,
      patch: buildSplitSlicePatch(parsed.prefix, slice),
      rows: slice.length,
      anchors: [],
    })
  }
  return segments
}

/** Collects all addressable comment location keys present in a patch. */
export function patchAnchorKeys(file: string, patch: string): ReadonlySet<string> {
  const keys = new Set<string>()
  for (const line of parsePatchLines(file, patch)) {
    keys.add(commentLocationKey(line))
  }
  return keys
}

/** Extracts every addressable diff line with its file-relative old/new line number. */
export function parsePatchLines(file: string, patch: string): DiffCommentLine[] {
  const rawLines = patch.replace(/\n$/, "").split("\n")
  const result: DiffCommentLine[] = []
  let inHunk = false
  let oldLine = 0
  let newLine = 0

  for (const raw of rawLines) {
    const match = HUNK_HEADER.exec(raw)
    if (match) {
      inHunk = true
      oldLine = Number(match[1])
      newLine = Number(match[2])
      continue
    }
    if (!inHunk) continue
    if (raw.startsWith("\\")) continue
    if (raw.startsWith("+")) {
      result.push({ file, line: newLine, side: "new", kind: "added", text: raw.slice(1) })
      newLine++
    } else if (raw.startsWith("-")) {
      result.push({ file, line: oldLine, side: "old", kind: "removed", text: raw.slice(1) })
      oldLine++
    } else if (raw.startsWith(" ")) {
      result.push({ file, line: newLine, side: "new", kind: "context", text: raw.slice(1) })
      oldLine++
      newLine++
    }
  }

  return result
}

/** Pairs removed and added lines into side-by-side rows matching DiffRenderable's split layout. */
export function buildSplitPatchRows(lines: readonly DiffCommentLine[]): SplitPatchRow[] {
  const rows: SplitPatchRow[] = []
  let index = 0

  while (index < lines.length) {
    const current = lines[index]!
    if (current.kind === "context") {
      rows.push({ left: current, right: current })
      index++
      continue
    }

    const removed: DiffCommentLine[] = []
    const added: DiffCommentLine[] = []
    while (index < lines.length && lines[index]!.kind !== "context") {
      const entry = lines[index]!
      if (entry.kind === "removed") removed.push(entry)
      else added.push(entry)
      index++
    }

    const count = Math.max(removed.length, added.length)
    for (let offset = 0; offset < count; offset++) {
      rows.push({ left: removed[offset], right: added[offset] })
    }
  }

  return rows
}

/** Resolves a logical row offset within a single hunk patch back to its exact diff line. */
export function resolvePatchLineAtRow(
  file: string,
  hunkPatch: string,
  view: "split" | "unified",
  rowOffset: number,
  side: "left" | "right" = "right",
): DiffCommentLine | undefined {
  if (rowOffset < 0) return undefined
  const lines = parsePatchLines(file, hunkPatch)
  if (lines.length === 0) return undefined

  if (view === "unified") {
    return lines[Math.min(rowOffset, lines.length - 1)]
  }

  const rows = buildSplitPatchRows(lines)
  const row = rows[Math.min(rowOffset, rows.length - 1)]
  if (!row) return undefined
  return side === "left" ? (row.left ?? row.right) : (row.right ?? row.left)
}

export function commentLocationKey(target: Pick<DiffCommentLine, "file" | "line" | "side">): string {
  return `${target.file}:${target.side}:${target.line}`
}

export function formatCommentRef(comment: Pick<DiffReviewComment, "file" | "line" | "side">): string {
  return comment.side === "old" ? `${comment.file}:${comment.line} (old)` : `${comment.file}:${comment.line}`
}

export function formatLineLabel(line: Pick<DiffCommentLine, "line" | "side">): string {
  return line.side === "old" ? `L${line.line} (old)` : `L${line.line}`
}

function codeFence(text: string): string {
  let maxRun = 2
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length
  }
  return "`".repeat(maxRun + 1)
}

/** Deterministically orders review comments by diff file order, filename, line number, and side. */
export function sortReviewComments(
  comments: readonly DiffReviewComment[],
  fileOrder?: readonly string[],
): DiffReviewComment[] {
  const rank = new Map((fileOrder ?? []).map((file, index) => [file, index]))
  return [...comments].sort((a, b) => {
    const fileDiff = (rank.get(a.file) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.file) ?? Number.MAX_SAFE_INTEGER)
    if (fileDiff !== 0) return fileDiff
    const nameDiff = a.file.localeCompare(b.file)
    if (nameDiff !== 0) return nameDiff
    if (a.line !== b.line) return a.line - b.line
    return a.side === b.side ? 0 : a.side === "old" ? -1 : 1
  })
}

/** Formats batched local diff review comments into a single structured prompt for the active agent. */
export function formatReviewCommentsPrompt(
  comments: readonly DiffReviewComment[],
  fileOrder?: readonly string[],
): string {
  const sorted = sortReviewComments(comments, fileOrder)

  const items = sorted.map((comment, index) => {
    const trimmedCode = comment.code.trimEnd()
    const fence = codeFence(trimmedCode)
    const snippet = trimmedCode ? `\n${fence}\n${trimmedCode}\n${fence}` : ""
    return `${index + 1}. \`${formatCommentRef(comment)}\`:${snippet}\n${comment.body.trim()}`
  })

  return [
    "Code review comments on the current diff:",
    "",
    items.join("\n\n"),
    "",
    "Please address these comments and summarize what you changed.",
  ].join("\n")
}
