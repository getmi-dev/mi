import { expect, test } from "bun:test"
import { clampSessionPaneWidth, SESSION_PANEL_SPLIT_MIN_WIDTH } from "../../src/ui/layout"

test("session panel split minimum width keeps preferred transcript width beside a side pane", () => {
  expect(SESSION_PANEL_SPLIT_MIN_WIDTH).toBe(108)
})

test("session pane width stays within minimum and available content bounds", () => {
  expect(clampSessionPaneWidth(10, 120)).toBe(24)
  expect(clampSessionPaneWidth(50, 120)).toBe(50)
  expect(clampSessionPaneWidth(100, 120)).toBe(76)
  expect(clampSessionPaneWidth(10, 40)).toBe(20)
  expect(clampSessionPaneWidth(35, 40)).toBe(20)
})
