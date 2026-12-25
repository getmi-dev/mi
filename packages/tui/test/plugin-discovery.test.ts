import { expect, test } from "bun:test"
import { mergePluginTargets } from "../src/plugin/discovery"

test("deduplicates equivalent local plugin targets while retaining the final source", () => {
  const directory = "/project"
  const discovered = { target: "/project/.opencode/plugins/example", install: true, optional: true }
  const server = { target: "./.opencode/plugins/example", install: false, optional: true }

  expect(mergePluginTargets([discovered, server], directory)).toEqual([server])
})

test("preserves the first target position when a later source overrides it", () => {
  const first = { target: "example", install: true, optional: true }
  const other = { target: "other", install: true, optional: true }
  const configured = { target: "example", options: { enabled: true }, install: true, optional: false }

  expect(mergePluginTargets([first, other, configured], "/project")).toEqual([configured, other])
})
