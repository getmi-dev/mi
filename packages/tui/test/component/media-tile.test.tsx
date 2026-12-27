/** @jsxImportSource @opentui/solid */
import { BoxRenderable, type Renderable } from "@opentui/core"
import { expect, test } from "bun:test"
import FastCheck from "fast-check"
import { createSignal } from "solid-js"
import { MediaStrip, stripTiles } from "../../src/component/media/strip"
import { image, renderMedia } from "../fixture/media"

const counts = FastCheck.integer({ min: 0, max: 12 })
const heights = FastCheck.integer({ min: 1, max: 10 })
// Tiles with nothing to decode.
const blank = (count: number) =>
  Array.from({ length: count }, (_, i) => image(`${i}`, { mime: "image/png", name: "-", path: undefined }))
// Tiles and the one-cell gaps between them.
const row = (widths: number[]) => widths.reduce((sum, width) => sum + width + 1, -1)
const inside = (box: Renderable, at: { x: number; y: number }) =>
  at.x >= box.x && at.x < box.x + box.width && at.y >= box.y && at.y < box.y + box.height
const cell = (box: Renderable, x: number, y: number) => ({ x: box.x + (x % box.width), y: box.y + (y % box.height) })

test("a strip shows every tile when all fit, else the most that fit beside +N more, and at least one", () =>
  FastCheck.assert(
    // The width is short of the tiles' by `cut` cells, most often near where tiles start to hide.
    FastCheck.property(counts, FastCheck.integer({ min: -3, max: 200 }), heights, (count, cut, height) => {
      const items = blank(count)
      const natural = items.map((item) => stripTiles([item], Infinity, height)[0]!)
      const width = Math.max(0, row(natural) - cut)
      const shown = stripTiles(items, width, height)
      if (row(natural) <= width) return void expect(shown).toEqual(natural)
      // "+N more" for every item, a cell of padding each side, and its gap. Only a lone tile shrinks, to 4 cells.
      const more = items.length > 1 ? `+${items.length} more`.length + 3 : 0
      expect(shown.length).toBeGreaterThan(0)
      expect(shown.slice(1)).toEqual(natural.slice(1, shown.length))
      if (shown.length > 1 || shown[0]! > 4) expect(row(shown) + more).toBeLessThanOrEqual(width)
      const next = natural.slice(0, shown.length + 1)
      expect(row(next) + (next.length < items.length ? more : 0)).toBeGreaterThan(width)
    }),
    { numRuns: 300 },
  ))

test("a strip accounts for every item, and a left press and release within one tile opens the item it shows", async () => {
  const [strip, setStrip] = createSignal({ items: blank(0), width: 0, height: 1 })
  const opened: number[] = []
  let released = 0
  await using host = await renderMedia(() => (
    <box id="page" width="100%" height="100%" onMouseUp={() => released++}>
      <MediaStrip {...strip()} onOpen={(index) => opened.push(index)} />
      <text>selectable words below the strip</text>
    </box>
  ))
  // Each step moves to a cell of the tile or "+N more" at `aim`, the text at -1, or x, y from 10 on, and acts there.
  const act = FastCheck.constantFrom("move", "press", "right", "release", "click", "select")
  const step = FastCheck.tuple(act, FastCheck.integer({ min: -2, max: 12 }), FastCheck.nat(64), FastCheck.nat(5))
  const size = FastCheck.tuple(FastCheck.integer({ min: 4, max: 48 }), FastCheck.integer({ min: 1, max: 4 }))
  const steps = FastCheck.array(step, { maxLength: 16 })
  await FastCheck.assert(
    FastCheck.asyncProperty(counts, size, steps, async (total, [width, height], steps) => {
      setStrip({ items: blank(total), width, height })
      opened.length = 0
      await host.app.renderOnce()
      const [strip, text] = host.find("page")!.getChildren()
      // Empty `For` and `Show` leave placeholders beside the tiles.
      const tiles = strip!.getChildren().filter((node) => node instanceof BoxRenderable)
      const hidden = Number(/\+(\d+) more/.exec(host.frame())?.[1] ?? 0)
      const count = tiles.length - Math.sign(hidden)
      expect(count + hidden).toBe(total)
      expect(tiles.slice(0, count).map((tile) => tile.width)).toEqual(stripTiles(blank(total), width, height))

      let at = { x: 0, y: 0 }
      let held: { button: 0 | 2; x: number; y: number } | undefined
      const expected: number[] = []
      for (const [act, aim, x, y] of [...steps, ["release", 10, 79, 9] as const]) {
        const box = [...tiles, text!].at(act === "select" ? -1 : aim % (tiles.length + 1))
        at = aim < 10 || act === "select" ? cell(box!, x, y) : { x, y }
        await host.app.mockMouse.moveTo(at.x, at.y)
        if (!held && ["press", "right", "click", "select"].includes(act)) {
          held = { button: act === "right" ? 2 : 0, ...at }
          await host.app.mockMouse.pressDown(at.x, at.y, held.button)
        }
        if (!held || !["release", "click"].includes(act)) continue
        const tile = tiles.findIndex((box) => inside(box, held!) && inside(box, at))
        if (held.button === 0 && tile !== -1) expected.push(Math.min(tile, count))
        // A release that ends a text selection reaches the page, which copies it.
        const before = host.app.renderer.getSelection()?.getSelectedText() ? released : Infinity
        await host.app.mockMouse.release(at.x, at.y, held.button)
        expect(released).not.toBe(before)
        held = undefined
      }
      expect(opened).toEqual(expected)
    }),
    { numRuns: 50 },
  )
})
