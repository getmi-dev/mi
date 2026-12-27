import { expect, test } from "bun:test"
import { resolve } from "../src/config"
import { TuiKeybind } from "../src/config/keybind"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

test("binds mode cycling only to shift+tab by default", () => {
  expect(TuiKeybind.Definitions["mode.cycle"].default).toBe("shift+tab")
  expect(TuiKeybind.Definitions["mode.cycle.reverse"].default).toBe("none")
})

test("treats none inside a keybind array as disabled", () => {
  expect(
    resolve({ keybinds: { "sidebar.toggle": ["none"] } }, { terminalSuspend: true }).keybinds.get("sidebar.toggle"),
  ).toEqual([])
  expect(
    resolve({ keybinds: { "sidebar.toggle": ["none", "ctrl+b"] } }, { terminalSuspend: true }).keybinds.get(
      "sidebar.toggle",
    ),
  ).toMatchObject([{ key: "ctrl+b" }])
})

test("fires user keybinds for status.show and mode.plan", async () => {
  await using state = await tmpdir()
  const location = { directory, project: { id: "project", directory, canonical: directory } }

  await using app = await createAppFixture({
    state: state.path,
    width: 100,
    height: 30,
    config: {
      animations: false,
      sidebar: { inspector: "off" },
      keybinds: {
        "status.show": "f6",
        "mode.plan": "f7",
      },
    },
    fetch: async (url) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({
          location,
          data: [
            { id: "build", name: "build", mode: "primary", hidden: false, permissions: [] },
            { id: "plan", name: "plan", mode: "primary", hidden: false, permissions: [] },
          ],
        })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (url.pathname === "/api/rpc/mi.harness/get") return json({ output: undefined })
      return undefined
    },
  })

  await app.ready
  await app.waitForFrame((frame) => frame.includes("Demo Model"))

  app.mockInput.pressKey("F7")
  await app.waitForFrame((frame) => frame.includes("Plan"))

  app.mockInput.pressKey("F6")
  await app.waitForFrame((frame) => frame.includes("Status") && frame.includes("Agent: plan"))
})
