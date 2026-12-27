import { expect, test } from "bun:test"
import { resolveUserConfigDisplay } from "../../src/util/config-directories"
import { formatPath } from "../../src/util/path-format"

test("formats relative, home, and foreign paths", () => {
  expect(formatPath(".", { base: "/work/project" })).toBe(".")
  expect(formatPath("../shared/a.ts", { base: "/work/project" })).toBe("/work/shared/a.ts")
  expect(formatPath("/home/test/project", { base: "/work", home: "/home/test" })).toBe("~/project")
  expect(formatPath("src\\a.ts", { base: "/work", forwardSlashes: true })).toBe("src/a.ts")
  expect(formatPath("C:/", { base: "/work" })).toBe("C:/")
  expect(formatPath("C:\\Users\\tester", { base: "/work", forwardSlashes: true })).toBe("C:/Users/tester")
  expect(formatPath("..\\shared\\a.ts", { base: "C:\\work\\project", forwardSlashes: true })).toBe(
    "C:/work/shared/a.ts",
  )
  expect(formatPath("C:\\Users\\test\\project", { base: "C:\\work", home: "C:\\Users\\test" })).toBe("~/project")
})

test("resolveUserConfigDisplay formats default, MI_HOME, XDG_CONFIG_HOME, and explicit config paths", () => {
  expect(resolveUserConfigDisplay(undefined, {}, "/home/alice")).toBe("~/.config/mi")
  expect(resolveUserConfigDisplay(undefined, { MI_HOME: "/tmp/mi-iso" }, "/home/alice")).toBe("/tmp/mi-iso/config")
  expect(resolveUserConfigDisplay(undefined, { MI_HOME: "/home/alice/alt-mi" }, "/home/alice")).toBe("~/alt-mi/config")
  expect(resolveUserConfigDisplay(undefined, { XDG_CONFIG_HOME: "/tmp/xdg" }, "/home/alice")).toBe("/tmp/xdg/mi")
  expect(resolveUserConfigDisplay("/tmp/custom-mi/config/config.json", {}, "/home/alice")).toBe("/tmp/custom-mi/config")
  expect(resolveUserConfigDisplay("/home/alice/.config/mi/config.json", {}, "/home/alice")).toBe("~/.config/mi")
})
