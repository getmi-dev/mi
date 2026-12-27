/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { ShimmerText } from "../../src/component/shimmer-text"

test("shimmer text paints its masked content", async () => {
  await using app = await testRender(
    () => <ShimmerText shimmer={RGBA.fromHex("#ff0000")} content="Checking for updates" />,
    { width: 30, height: 2 },
  )
  await app.renderOnce()
  expect(app.captureCharFrame()).toContain("Checking for updates")
})
