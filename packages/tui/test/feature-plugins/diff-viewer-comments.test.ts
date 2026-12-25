import { describe, expect, test } from "bun:test"
import {
  buildFileCursorRows,
  buildSplitPatchRows,
  commentLocationKey,
  cursorRowMatchesKey,
  formatCommentRef,
  formatReviewCommentsPrompt,
  parsePatchLines,
  patchAnchorKeys,
  resolveCursorRowLine,
  resolvePatchLineAtRow,
  sortReviewComments,
  splitHunkWithAnchors,
  type DiffReviewComment,
} from "../../src/feature-plugins/system/diff-viewer-comments"

const SAMPLE_PATCH = `--- a/src/session.ts
+++ b/src/session.ts
@@ -10,5 +10,6 @@ export function drain(queue: string[]) {
   if (queue.length === 0) return
-  while (index <= queue.length) {
+  while (index < queue.length) {
     dispatch(queue[index++]!)
   }
+  queue.length = 0
`

describe("diff-viewer-comments", () => {
  test("parsePatchLines tracks old and new line numbers across context, removed, and added lines", () => {
    const lines = parsePatchLines("src/session.ts", SAMPLE_PATCH)
    expect(lines).toEqual([
      { file: "src/session.ts", line: 10, side: "new", kind: "context", text: "  if (queue.length === 0) return" },
      { file: "src/session.ts", line: 11, side: "old", kind: "removed", text: "  while (index <= queue.length) {" },
      { file: "src/session.ts", line: 11, side: "new", kind: "added", text: "  while (index < queue.length) {" },
      { file: "src/session.ts", line: 12, side: "new", kind: "context", text: "    dispatch(queue[index++]!)" },
      { file: "src/session.ts", line: 13, side: "new", kind: "context", text: "  }" },
      { file: "src/session.ts", line: 14, side: "new", kind: "added", text: "  queue.length = 0" },
    ])
  })

  test("buildSplitPatchRows aligns removed and added runs side-by-side", () => {
    const rows = buildSplitPatchRows(parsePatchLines("src/session.ts", SAMPLE_PATCH))
    expect(rows).toHaveLength(5)
    expect(rows[0]!.left?.kind).toBe("context")
    expect(rows[0]!.right?.kind).toBe("context")
    expect(rows[1]!.left?.kind).toBe("removed")
    expect(rows[1]!.right?.kind).toBe("added")
    expect(rows[4]!.left).toBeUndefined()
    expect(rows[4]!.right?.line).toBe(14)
  })

  test("resolvePatchLineAtRow resolves unified rows and split left/right sides", () => {
    const unified = resolvePatchLineAtRow("src/session.ts", SAMPLE_PATCH, "unified", 2, "right")
    expect(unified?.kind).toBe("added")
    expect(unified?.line).toBe(11)

    const splitLeft = resolvePatchLineAtRow("src/session.ts", SAMPLE_PATCH, "split", 1, "left")
    expect(splitLeft?.kind).toBe("removed")
    expect(splitLeft?.side).toBe("old")
    expect(splitLeft?.line).toBe(11)

    const splitRight = resolvePatchLineAtRow("src/session.ts", SAMPLE_PATCH, "split", 1, "right")
    expect(splitRight?.kind).toBe("added")
    expect(splitRight?.side).toBe("new")
    expect(splitRight?.line).toBe(11)

    // Clicking the empty left padding of an added-only row falls back to the added line on the right.
    const addedFallback = resolvePatchLineAtRow("src/session.ts", SAMPLE_PATCH, "split", 4, "left")
    expect(addedFallback?.kind).toBe("added")
    expect(addedFallback?.line).toBe(14)
  })

  test("formatReviewCommentsPrompt orders by file order then line number and escapes backticks", () => {
    const comments: DiffReviewComment[] = [
      {
        id: "b",
        file: "test/session.test.ts",
        line: 48,
        side: "new",
        kind: "added",
        code: "  const msg = ```quoted```",
        body: "Use a single template string here.",
      },
      {
        id: "a",
        file: "src/session.ts",
        line: 11,
        side: "old",
        kind: "removed",
        code: "  while (index <= queue.length) {",
        body: "Good catch — add a guard for concurrent drain calls too.",
      },
    ]

    const prompt = formatReviewCommentsPrompt(comments, ["src/session.ts", "test/session.test.ts"])
    expect(formatCommentRef(comments[1]!)).toBe("src/session.ts:11 (old)")
    expect(prompt).toContain("Code review comments on the current diff:")
    expect(prompt).toContain("1. `src/session.ts:11 (old)`:")
    expect(prompt).toContain("2. `test/session.test.ts:48`:")
    expect(prompt).toContain("````\n  const msg = ```quoted```\n````")
    expect(prompt.indexOf("src/session.ts:11")).toBeLessThan(prompt.indexOf("test/session.test.ts:48"))
  })

  test("splitHunkWithAnchors splits unified hunks immediately after each anchored line with exact line numbers", () => {
    const anchors = new Set([
      commentLocationKey({ file: "src/session.ts", side: "new", line: 11 }),
      commentLocationKey({ file: "src/session.ts", side: "new", line: 14 }),
    ])
    const segments = splitHunkWithAnchors("src/session.ts", SAMPLE_PATCH, "unified", anchors)
    expect(segments).toHaveLength(2)

    expect(segments[0]!.rows).toBe(3)
    expect(segments[0]!.anchors).toEqual([
      { file: "src/session.ts", line: 11, side: "new", kind: "added", text: "  while (index < queue.length) {" },
    ])
    expect(segments[0]!.patch).toContain("@@ -10,2 +10,2 @@")
    expect(parsePatchLines("src/session.ts", segments[0]!.patch).map((l) => `${l.side}:${l.line}`)).toEqual([
      "new:10",
      "old:11",
      "new:11",
    ])

    expect(segments[1]!.rows).toBe(3)
    expect(segments[1]!.anchors).toEqual([
      { file: "src/session.ts", line: 14, side: "new", kind: "added", text: "  queue.length = 0" },
    ])
    expect(segments[1]!.patch).toContain("@@ -12,2 +12,3 @@")
    expect(parsePatchLines("src/session.ts", segments[1]!.patch).map((l) => `${l.side}:${l.line}`)).toEqual([
      "new:12",
      "new:13",
      "new:14",
    ])
  })

  test("splitHunkWithAnchors preserves split-view pairing when anchoring inside a multi-line change block", () => {
    const multiChange = `--- a/src/a.ts
+++ b/src/a.ts
@@ -10,4 +10,5 @@
 context1
-old1
-old2
+new1
+new2
+new3
 context2
`
    const anchors = new Set([commentLocationKey({ file: "src/a.ts", side: "old", line: 11 })])
    const segments = splitHunkWithAnchors("src/a.ts", multiChange, "split", anchors)
    expect(segments).toHaveLength(2)
    // First segment ends right after row 1 (old1 | new1), keeping old1 and new1 paired on row 1.
    expect(segments[0]!.rows).toBe(2)
    expect(segments[0]!.anchors.map((a) => `${a.side}:${a.line}`)).toEqual(["old:11"])
    expect(segments[0]!.patch).toContain("@@ -10,2 +10,2 @@")
    expect(buildSplitPatchRows(parsePatchLines("src/a.ts", segments[0]!.patch))).toHaveLength(2)

    // Second segment continues with (old2 | new2), (empty | new3), and context2.
    expect(segments[1]!.rows).toBe(3)
    expect(segments[1]!.anchors).toEqual([])
    expect(segments[1]!.patch).toContain("@@ -12,2 +12,3 @@")
    const tailRows = buildSplitPatchRows(parsePatchLines("src/a.ts", segments[1]!.patch))
    expect(tailRows).toHaveLength(3)
    expect(tailRows[0]!.left?.line).toBe(12)
    expect(tailRows[0]!.right?.line).toBe(12)
    expect(tailRows[1]!.left).toBeUndefined()
    expect(tailRows[1]!.right?.line).toBe(13)
    expect(tailRows[2]!.right?.line).toBe(14)
  })

  test("splitHunkWithAnchors emits both left and right anchors on the same split row and tracks patchAnchorKeys", () => {
    const anchors = new Set([
      commentLocationKey({ file: "src/session.ts", side: "old", line: 11 }),
      commentLocationKey({ file: "src/session.ts", side: "new", line: 11 }),
    ])
    const segments = splitHunkWithAnchors("src/session.ts", SAMPLE_PATCH, "split", anchors)
    expect(segments).toHaveLength(2)
    expect(segments[0]!.anchors.map((a) => `${a.side}:${a.line}`)).toEqual(["old:11", "new:11"])
    expect(segments[1]!.anchors).toEqual([])

    const keys = patchAnchorKeys("src/session.ts", SAMPLE_PATCH)
    expect(keys.has("src/session.ts:old:11")).toBe(true)
    expect(keys.has("src/session.ts:new:14")).toBe(true)
    expect(keys.has("src/session.ts:new:99")).toBe(false)

    const sorted = sortReviewComments(
      [
        { id: "2", file: "b.ts", line: 1, side: "new", kind: "added", code: "", body: "b" },
        { id: "1", file: "a.ts", line: 5, side: "new", kind: "added", code: "", body: "a5" },
        { id: "0", file: "a.ts", line: 5, side: "old", kind: "removed", code: "", body: "a5 old" },
      ],
      ["b.ts", "a.ts"],
    )
    expect(sorted.map((c) => c.id)).toEqual(["2", "0", "1"])
  })

  test("buildFileCursorRows and resolveCursorRowLine navigate unified and split rows with side switching", () => {
    const unified = buildFileCursorRows("src/session.ts", SAMPLE_PATCH, "unified")
    expect(unified).toHaveLength(6)
    expect(resolveCursorRowLine(unified[1]!, "right")?.line.side).toBe("old")
    expect(resolveCursorRowLine(unified[2]!, "right")?.line.side).toBe("new")

    const split = buildFileCursorRows("src/session.ts", SAMPLE_PATCH, "split")
    expect(split).toHaveLength(5)
    // Row 1 pairs removed line 11 (left) with added line 11 (right).
    expect(resolveCursorRowLine(split[1]!, "left")).toMatchObject({ splitSide: "left", line: { side: "old", line: 11 } })
    expect(resolveCursorRowLine(split[1]!, "right")).toMatchObject({ splitSide: "right", line: { side: "new", line: 11 } })
    expect(cursorRowMatchesKey(split[1]!, "src/session.ts:old:11")).toBe(true)
    expect(cursorRowMatchesKey(split[1]!, "src/session.ts:new:11")).toBe(true)
    // Row 4 is added-only on the right, so preferring left still resolves to the right line.
    expect(resolveCursorRowLine(split[4]!, "left")).toMatchObject({ splitSide: "right", line: { side: "new", line: 14 } })
  })
})
