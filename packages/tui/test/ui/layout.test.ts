import { expect, test } from "bun:test"
import {
  clampSidebarWidth,
  sidebarFitsVertically,
  SESSION_SIDEBAR_MAX_WIDTH,
  SESSION_SIDEBAR_MIN_WIDTH,
  SESSION_SIDEBAR_WIDTH,
} from "../../src/ui/layout"

test("sidebar fits vertically only when session content keeps preferred width", () => {
  expect(SESSION_SIDEBAR_WIDTH).toBe(28)
  expect(sidebarFitsVertically(92)).toBe(true)
  expect(sidebarFitsVertically(91)).toBe(false)
})

test("sidebar vertical fit uses the configured sidebar width", () => {
  expect(sidebarFitsVertically(124, 60)).toBe(true)
  expect(sidebarFitsVertically(123, 60)).toBe(false)
})

test("sidebar width stays within minimum, maximum, and available content bounds", () => {
  expect(clampSidebarWidth(0, 120)).toBe(SESSION_SIDEBAR_MIN_WIDTH)
  expect(clampSidebarWidth(11, 120)).toBe(SESSION_SIDEBAR_MIN_WIDTH)
  expect(clampSidebarWidth(20, 120)).toBe(20)
  expect(clampSidebarWidth(50, 120)).toBe(50)
  expect(clampSidebarWidth(100, 120)).toBe(SESSION_SIDEBAR_MAX_WIDTH)
  expect(clampSidebarWidth(100, 100)).toBe(56)
  expect(clampSidebarWidth(42, 54)).toBe(SESSION_SIDEBAR_MIN_WIDTH)
})
