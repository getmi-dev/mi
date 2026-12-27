/** @jsxImportSource @opentui/solid */
import { CliRenderEvents, resolveImageRenderProtocol } from "@opentui/core"
import { ManualClock, setRendererCapabilities } from "@opentui/core/testing"
import { expect, test } from "bun:test"
import FastCheck from "fast-check"
import { image, renderMedia } from "../fixture/media"

type Run<T> = (value: T) => Promise<void>
type Value<A> = A extends FastCheck.Arbitrary<infer V> ? V : never
const holds = <T,>(options: FastCheck.Parameters<[NoInfer<T>]>, input: FastCheck.Arbitrary<T>, run: Run<T>) =>
  FastCheck.assert(FastCheck.asyncProperty(input, run), options)
const between = (min: number, max: number) => FastCheck.integer({ min, max })
const size = (rows: number) => FastCheck.tuple(between(20, 120), between(4, rows))
// Items with no bytes to show, so nothing decodes.
const missing = [image("image", { path: "/missing.png" })]

test("the cell size is read on capability reports and resizes, then every 250 ms for 10 s until a resolution arrives", () => {
  // The reply to a pixel query, which the test renderer never sends, comes without an event.
  const pixels = FastCheck.record({ width: FastCheck.nat(4_000), height: FastCheck.nat(4_000) })
  const report = FastCheck.record({ resolution: FastCheck.option(pixels, { nil: null }) })
  const advance = FastCheck.record({ advance: FastCheck.constantFrom<number>(100, 250, 1_000, 6_000, 12_000) })
  const capabilities = FastCheck.record({ kitty_graphics: FastCheck.boolean(), sixel: FastCheck.boolean() })
  const events = FastCheck.oneof(FastCheck.record({ capabilities }), FastCheck.record({ resize: size(50) }))
  const operation = FastCheck.oneof(report, advance, advance, events, FastCheck.constant("open" as const))
  const input = FastCheck.array(operation, { maxLength: 16 })
  // A resolution is read at the next poll, 250 ms on, and still just before the polling stops 10 s on, but not after.
  const reply = { resolution: { width: 1_000, height: 600 } }
  const examples = [[], [6_000, 3_750], [6_000, 4_000]].map((waits): [Value<typeof input>] => {
    const advances = waits.map((ms) => ({ advance: ms }))
    return [[...advances, reply, { advance: 250 }]]
  })
  return holds({ numRuns: 25, examples }, input, async (operations) => {
    const clock = new ManualClock()
    await using host = await renderMedia(() => null, true, clock)
    const media = host.media()
    const renderer = host.app.renderer
    // Twice as tall as wide without a pixel resolution; blocks draw two pixels a cell, and a pixel protocol without a
    // resolution guesses 10.
    const read = () => {
      const pixels = renderer.resolution
      const protocol = resolveImageRenderProtocol("auto", renderer.capabilities, pixels !== null)
      const width = pixels && pixels.width > 0 && pixels.height > 0 ? pixels.width / renderer.width : 0
      const cellAspect = width ? pixels!.height / renderer.height / width : 2
      return { protocol, cellAspect, cellPixels: protocol === "blocks" ? 2 : width || 10 }
    }
    let last = read()
    let poll: { start: number; reads: number } | undefined
    const restart = () => {
      last = read()
      poll = renderer.resolution ? undefined : { start: clock.now(), reads: 0 }
    }
    restart()
    let viewerOpen = false
    for (const operation of operations) {
      if (operation === "open") {
        media.openViewer(missing, 0)
        viewerOpen = true
      } else if ("capabilities" in operation) {
        renderer.emit(CliRenderEvents.CAPABILITIES, setRendererCapabilities(renderer, operation.capabilities))
        restart()
      } else if ("resolution" in operation) Object.assign(renderer, { _resolution: operation.resolution })
      else if ("resize" in operation) {
        host.app.resize(...operation.resize)
        restart()
      } else {
        clock.advance(operation.advance)
        const reads = poll && Math.min(40, Math.floor((clock.now() - poll.start) / 250))
        if (poll && reads! > poll.reads) {
          last = read()
          poll = renderer.resolution || reads === 40 ? undefined : { ...poll, reads: reads! }
        }
      }
      const actual = {
        protocol: media.protocol(),
        cellAspect: media.cellAspect(),
        cellPixels: media.cellPixels(),
        transport: renderer.kittyImageTransport,
        viewer: !!media.viewer(),
      }
      expect(actual).toEqual({ ...last, transport: "file", viewer: viewerOpen })
    }
  })
})
