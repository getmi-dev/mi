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

test("/status includes session context usage and cost, and /debug is palette-only", async () => {
  await using state = await tmpdir()
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const session = {
    id: "ses_status",
    title: "Status check",
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: "demo", id: "model" },
    cost: 0.42,
    tokens: { input: 10_000, output: 2_000, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }

  await using app = await createAppFixture({
    state: state.path,
    width: 100,
    height: 30,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "off" } },
    fetch: async (url) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [
            {
              type: "assistant",
              id: "msg_a1",
              agent: "build",
              model: { providerID: "demo", id: "model" },
              finish: "stop",
              cost: 0.42,
              tokens: { input: 10_000, output: 2_000, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: 1, completed: 2 },
              content: [{ type: "text", text: "Ready." }],
            },
            { type: "user", id: "msg_u1", text: "Hello", time: { created: 0 } },
          ],
          cursor: {},
        })
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [], cursor: {} })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", name: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [], limit: { context: 100_000 } }],
        })
      if (url.pathname === "/api/rpc/mi.harness/get") return json({ output: undefined })
      return undefined
    },
  })

  await app.ready
  await app.waitForFrame((frame) => frame.includes("Ready."))

  await app.mockInput.typeText("/status")
  app.mockInput.pressEnter()
  const statusFrame = await app.waitForFrame(
    (frame) => frame.includes("Status") && frame.includes("Context: 12.0K (12%) tokens") && frame.includes("Cost: $0.42"),
  )
  expect(statusFrame).toContain("Session: ses_status")

  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("Context: 12.0K (12%) tokens"))

  await app.mockInput.typeText("/debug")
  const slashFrame = await app.waitForFrame((frame) => frame.includes("No matching commands"))
  expect(slashFrame).not.toContain("View debug info")

  app.mockInput.pressEscape()
  await app.waitForFrame((frame) => !frame.includes("No matching commands"))
  app.mockInput.pressKey("p", { ctrl: true })
  await app.waitForFrame((frame) => frame.includes("Search commands"))
  await app.mockInput.typeText("View debug info")
  const paletteFrame = await app.waitForFrame((frame) => frame.includes("View debug info"))
  expect(paletteFrame).toContain("View debug info")
})
