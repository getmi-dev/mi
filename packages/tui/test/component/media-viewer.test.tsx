/** @jsxImportSource @opentui/solid */
import { ImageRenderable, TextRenderable, type Renderable } from "@opentui/core"
import type { TextareaRenderable } from "@opentui/core"
import { ManualClock } from "@opentui/core/testing"
import { expect, test } from "bun:test"
import FastCheck from "fast-check"
import type { JSX } from "solid-js"
import { mediaName, mediaPath, type MediaItem } from "../../src/component/media/model"
import { descendants, header, image, renderMedia } from "../fixture/media"

// Each kind of item, and why the viewer can't show it, if it can't.
const kinds = {
  image: { item: (id: string) => image(id) },
  pdf: { item: (id: string) => other(id, "other", "application/pdf"), failure: "No preview for this file" },
  broken: { item: (id: string) => image(id, { path: import.meta.path }), failure: "Couldn't load this image" },
} as const
const keys = ["[", "]", "left", "right", "up", "down", "+", "+", "-", "r", "i", "?", "c", "x"]
const size = FastCheck.tuple(FastCheck.integer({ min: 30, max: 160 }), FastCheck.integer({ min: 8, max: 50 }))
const operation = FastCheck.oneof(
  { weight: 40, arbitrary: FastCheck.constantFrom(...keys) },
  { weight: 1, arbitrary: FastCheck.constantFrom("escape", "q") },
  { weight: 2, arbitrary: FastCheck.constant("name") },
  { weight: 3, arbitrary: FastCheck.record({ card: FastCheck.nat(7) }) },
  { weight: 3, arbitrary: FastCheck.record({ wheel: FastCheck.constantFrom("up" as const, "down" as const), size }) },
  { weight: 2, arbitrary: FastCheck.record({ dialog: FastCheck.stringMatching(/^[[\]ic+\-? ]{1,6}$/) }) },
)

test("the viewer follows a model of its keys, clicks and sizes, and keeps the keys from the editor behind it", async () => {
  const kind = FastCheck.constantFrom<keyof typeof kinds>("image", "image", "image", "pdf", "broken")
  const items = FastCheck.array(kind, { minLength: 1, maxLength: 8 })
  const input = FastCheck.tuple(
    items,
    FastCheck.nat(7),
    size,
    FastCheck.array(operation, { minLength: 10, maxLength: 30 }),
  )
  await FastCheck.assert(
    FastCheck.asyncProperty(input, async ([itemKinds, start, initial, operations]) => {
      let editor: TextareaRenderable | undefined
      await using viewer = await renderViewer(() => <textarea ref={(node: TextareaRenderable) => (editor = node)} />)
      const items = itemKinds
        .map((kind, index) => kinds[kind].item(String(index)))
        .map((item) => ({ ...item, name: `/home/me/${item.id}-${"long-name-".repeat(9)}${item.name}` }))
      const model = { index: start % items.length, zoom: 1, open: true }
      const panels = { info: false, keys: false }
      const copied: string[] = []
      const terminal = { x: 0, y: 0, width: initial[0], height: initial[1] }
      const kind = () => itemKinds[model.index]!
      const go = (to: number) => {
        const index = (to + items.length) % items.length
        if (index !== model.index) Object.assign(model, { index, zoom: 1 })
      }
      const zoom = (by: number) => kind() === "image" && (model.zoom = clamp(model.zoom * by, 1, 32))
      const close = () => {
        model.open = panels.info || panels.keys
        Object.assign(panels, { info: false, keys: false })
      }
      const effects: Record<string, () => unknown> = {
        "[": () => go(model.index - 1),
        "]": () => go(model.index + 1),
        left: () => go(model.index - 1),
        right: () => go(model.index + 1),
        "+": () => zoom(1.5),
        "-": () => zoom(1 / 1.5),
        r: () => zoom(0),
        i: () => (panels.info = !panels.info),
        "?": () => (panels.keys = !panels.keys),
        escape: close,
        q: close,
        c: () => mediaPath(items[model.index]!) && copied.push(mediaPath(items[model.index]!)!),
      }

      viewer.app.resize(terminal.width, terminal.height)
      viewer.media().openViewer(items, model.index)
      // Whatever focuses the editor while the viewer is open, such as a dialog closing behind it, doesn't take the keys.
      editor!.focus()

      for (const operation of [...operations, "escape", "escape"]) {
        await settle()
        if (operation === "escape") viewer.app.mockInput.pressEscape()
        else if (operation === "name") {
          // The name offers to copy the file's path or open its folder, when it has a path; the keys panel covers it.
          await click(viewer.find("media-viewer")!.getChildren()[0]!.getChildren()[0]!)
          await viewer.app.renderOnce()
          const path = !panels.keys && mediaPath(items[model.index]!)
          const menu = texts(viewer.app.renderer.root).filter((text) => /^(Copy path|Open folder) /.test(text))
          expect(menu).toEqual(path ? [`Copy path ${path}`, "Open folder in system file manager"] : [])
          if (path) viewer.app.mockInput.pressEnter()
          if (path) copied.push(path)
        } else if (typeof operation === "string") await viewer.press(operation)
        else if ("wheel" in operation) {
          // The keys panel scrolls to either end of its list, and a resize never leaves it scrolled further than it needs.
          if (!panels.keys) await viewer.press("?")
          panels.keys = true
          const panel = viewer.find("media-viewer-keys")!
          for (const _ of Array(40)) await viewer.app.mockMouse.scroll(panel.x, panel.y, operation.wheel)
          await viewer.app.renderOnce()
          expect(viewer.frame()).toContain(operation.wheel === "up" ? "Navigate" : "?      Keys")
        } else if ("card" in operation) {
          const card = viewer.find("media-viewer-filmstrip")?.getChildren()[operation.card % items.length]
          if (!card) continue
          await click({ x: card.x + 1, y: card.y + 1 })
          if (!panels.keys) go(Number.parseInt(texts(card).at(-1)!))
        } else if ("dialog" in operation) {
          // A dialog over the viewer takes every key and leaves the viewer as it was.
          let field: TextareaRenderable | undefined
          viewer.dialog().replace(() => <textarea ref={(node: TextareaRenderable) => (field = node)} />)
          await viewer.app.renderOnce()
          field!.focus()
          await viewer.app.mockInput.typeText(operation.dialog)
          expect(field!.plainText).toBe(operation.dialog)
          viewer.app.mockInput.pressEscape()
        }
        if (typeof operation === "object" && "wheel" in operation) {
          Object.assign(terminal, { width: operation.size[0], height: operation.size[1] })
          viewer.app.resize(terminal.width, terminal.height)
          viewer.clock.advance(10_000)
        }
        await viewer.app.renderOnce()
        if (typeof operation === "string") effects[operation]?.()
        if (operation === "c" && mediaPath(items[model.index]!)) expect(viewer.frame()).toContain("Path copied")
        viewer.toast().dismiss()
        expect(viewer.media().viewer() !== undefined).toBe(model.open)
        if (!model.open) break
        await settle()
        await viewer.app.renderOnce()
        // Plain values only: a failed assertion on a renderable makes Bun print its whole graph, which runs out of memory.
        const item = items[model.index]!
        const position = `${model.index + 1} of ${items.length}`
        const [box, stage] = [viewer.find("media-viewer")!, viewer.find("media-viewer-stage")!]
        const [info, keys, osd] = ["info", "keys", "osd"].map((id) => viewer.find(`media-viewer-${id}`))
        const crop = kind() === "image" ? picture(viewer)?.crop : undefined
        const whole = { left: 0, top: 0, width: 96, height: 48 }
        expect({
          header: texts(box.getChildren()[0]),
          panels: [info !== undefined, keys !== undefined],
          fit: crop && Bun.deepEquals(crop, whole),
          copied: viewer.copied,
          dialogs: viewer.dialog().stack.length,
          editor: [editor!.plainText, editor!.focused],
        }).toEqual({
          header: [mediaName(item), position, "esc"],
          panels: [panels.info, panels.keys],
          fit: crop && model.zoom === 1,
          copied,
          dialogs: 0,
          editor: ["", false],
        })
        // At any size: the viewer fills the terminal, and its header, panels and filmstrip fit and show.
        const frame = viewer.frame()
        const cards = viewer.find("media-viewer-filmstrip")?.getChildren() ?? []
        const strip = cards.map((card) => Number.parseInt(texts(card).at(-1)!))
        const broken = Object.entries({
          size: box.width === terminal.width && box.height === terminal.height,
          header: keys || new RegExp(`^${model.index}-\\S+ {2,}${position}  esc$`).test(header(frame)),
          info: !info || within(info, stage),
          keys: !keys || within(keys, { x: 1, y: 1, width: terminal.width - 2, height: terminal.height - 2 }),
          scroll: !keys || keys.height >= terminal.height - 2 || frame.includes("Navigate"),
          filmstrip: cards.length > 0 === (items.length > 1 && terminal.height >= 24),
          run: strip.every((index, at) => index === strip[0]! + at) && (!cards.length || strip.includes(model.index)),
          cards: cards.every((card) => within(card, terminal)),
          notice: operation !== "c" || !!mediaPath(item) || texts(osd).join() === "No file to copy",
        }).flatMap(([name, holds]) => (holds ? [] : [name]))
        expect(broken).toEqual([])
      }
      await viewer.until(() => editor!.focused)
      expect(viewer.keymap().mode.current()).toBe("base")

      async function settle() {
        const failure = (kinds[kind()] as { failure?: string }).failure
        const ready = () => picture(viewer)?.crop !== undefined
        await viewer.until(() => (failure ? texts(viewer.find("media-viewer-failure")).includes(failure) : ready()))
      }

      async function click(at: { x: number; y: number }) {
        viewer.clock.advance(501) // Not a double click.
        await viewer.app.mockMouse.pressDown(at.x, at.y)
        await viewer.app.mockMouse.release(at.x, at.y)
      }
    }),
    // A failure ends the run instead of shrinking it: each shrink renders a viewer, and shrinking outlasts the test.
    { numRuns: 25, endOnFailure: true },
  )
})

/** The media host with a renderer on a clock that moves only when the test advances it. */
async function renderViewer(view: () => JSX.Element = () => null) {
  const clock = new ManualClock()
  return Object.assign(await renderMedia(view, false, clock), { clock })
}

function other(id: string, kind: MediaItem["kind"], mime: string): MediaItem {
  return { id, kind, mime, uri: "", name: `${id}.${mime.split("/")[1]}` }
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

function within(inner: Renderable, outer: Pick<Renderable, "x" | "y" | "width" | "height">) {
  const right = inner.x + inner.width <= outer.x + outer.width
  return inner.x >= outer.x && inner.y >= outer.y && right && inner.y + inner.height <= outer.y + outer.height
}

function texts(node: Renderable | undefined) {
  return (node ? descendants(node) : []).flatMap((child) => (child instanceof TextRenderable ? [child.plainText] : []))
}

function picture(viewer: { find(id: string): Renderable | undefined }) {
  return descendants(viewer.find("media-viewer-stage")!).find((node) => node instanceof ImageRenderable)
}
