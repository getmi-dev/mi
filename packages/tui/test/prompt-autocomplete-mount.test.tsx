import { expect, test } from "bun:test"
import path from "node:path"
import { TextBufferRenderable, type Renderable } from "@opentui/core"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_autocomplete_mount",
  title: "Autocomplete",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

async function mount(extra?: {
  commands?: Array<{ name: string; description?: string; source?: "harness" | "skill" | "mcp" }>
  skills?: Array<{ id: string; name: string; description?: string; origin?: "shared" | "project" | "mi" | "harness"; path: string; content: string }>
  theme?: string
}) {
  const setup = await createAppFixture({
    width: 100,
    height: 30,
    style: extra?.theme ? { theme: extra.theme } : undefined,
    config: {
      animations: false,
      sidebar: { inspector: "off" },
    },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (url.pathname === "/api/command" && extra?.commands) return json({ location: { directory }, data: extra.commands })
      if (url.pathname === "/api/skill" && extra?.skills) return json({ location: { directory }, data: extra.skills })
    },
  })
  // Counts mounted text renderables, hidden or not, so the hidden popup's rows show up.
  const count = (node: Renderable, text: string): number =>
    (node instanceof TextBufferRenderable && node.plainText.includes(text) ? 1 : 0) +
    node.getChildren().reduce((total, child) => total + count(child, text), 0)
  const findText = (node: Renderable, text: string): TextBufferRenderable | undefined => {
    if (node instanceof TextBufferRenderable && node.plainText.trim() === text) return node
    for (const child of node.getChildren()) {
      const hit = findText(child, text)
      if (hit) return hit
    }
    return undefined
  }
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  return Object.assign(setup, {
    mounted: (text: string) => count(setup.renderer.root, text),
    findText: (text: string) => findText(setup.renderer.root, text),
  })
}

test("the hidden autocomplete popup mounts no option rows", async () => {
  await using setup = await mount()
  expect(setup.mounted("Switch theme")).toBe(0)

  await setup.mockInput.typeText("/theme")
  await setup.waitForFrame((frame) => frame.includes("Switch theme"))
  expect(setup.mounted("Switch theme")).toBe(1)

  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Switch theme"))
  expect(setup.mounted("Switch theme")).toBe(0)

  setup.mockInput.pressBackspace()
  await setup.waitForFrame((frame) => frame.includes("Switch theme"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Search themes"))
})

test("slash autocomplete lists a command once and shows the alias the search names", async () => {
  await using setup = await mount()

  await setup.mockInput.typeText("/")
  await setup.waitForFrame((frame) => frame.includes("/agents"))
  expect(setup.mounted("Switch session")).toBe(1)
  expect(setup.mounted("Exit the app")).toBe(1)

  await setup.mockInput.typeText("resu")
  await setup.waitForFrame((frame) => frame.includes("/resume") && frame.includes("Switch session"))
  expect(setup.mounted("Switch session")).toBe(1)
  expect(setup.captureCharFrame()).not.toContain("/sessions")

  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Search sessions"))
})

test("slash autocomplete shows distinct colored source labels for Mi, harness, skill origins, and MCP commands", async () => {
  await using setup = await mount({
    theme: "tokyonight",
    commands: [
      { name: "z-harness", description: "Harness native command" },
      { name: "z-mcp", description: "MCP prompt", source: "mcp" },
    ],
    skills: [
      { id: "z-shared", name: "z-shared", description: "Shared skill", origin: "shared", path: "", content: "" },
      { id: "z-project", name: "z-project", description: "Project skill", origin: "project", path: "", content: "" },
      { id: "z-native", name: "z-native", description: "Harness skill", origin: "harness", path: "", content: "" },
    ],
  })

  await setup.mockInput.typeText("/z-")
  await setup.waitForFrame(
    (frame) =>
      frame.includes("/z-harness") &&
      frame.includes("shared skill") &&
      frame.includes("project skill") &&
      frame.includes("/z-mcp"),
  )

  const hex = (node: TextBufferRenderable | undefined) => node?.fg.toInts().join(",")
  const harnessBadge = setup.findText("provider") ?? setup.findText("harness")
  const sharedSkillBadge = setup.findText("shared skill")
  const projectSkillBadge = setup.findText("project skill")
  const harnessSkillBadge = setup.findText("provider skill") ?? setup.findText("harness skill")
  const mcpBadge = setup.findText("mcp")
  expect(harnessBadge).toBeDefined()
  expect(sharedSkillBadge).toBeDefined()
  expect(projectSkillBadge).toBeDefined()
  expect(harnessSkillBadge).toBeDefined()
  expect(mcpBadge).toBeDefined()
  const harnessColor = hex(harnessBadge)
  const sharedColor = hex(sharedSkillBadge)
  const projectColor = hex(projectSkillBadge)
  const harnessSkillColor = hex(harnessSkillBadge)
  const mcpColor = hex(mcpBadge)

  // Clear "/z-" and check a Mi command badge too.
  setup.mockInput.pressBackspace()
  setup.mockInput.pressBackspace()
  await setup.mockInput.typeText("themes")
  await setup.waitForFrame((frame) => frame.includes("/themes") && frame.includes("mi"))
  const miBadge = setup.findText("mi")
  expect(miBadge).toBeDefined()
  const miColor = hex(miBadge)

  const colors = new Set([miColor, harnessColor, sharedColor, projectColor, harnessSkillColor, mcpColor])
  expect(colors.size).toBe(6)
})

test("autocomplete does not swallow Enter on No matching popups (@worker.) or complete /cd .. directory", async () => {
  takeDraft(session.id)
  const submitted: string[] = []
  let cdLocation: string | undefined
  const parentDir = path.dirname(directory)
  const location = { directory, project: { id: "proj_test", directory, canonical: directory } }
  const activeSession = {
    ...session,
    agent: "build",
    model: { providerID: "demo", id: "model" },
  }

  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, sidebar: { inspector: "off" } },
    args: { sessionID: activeSession.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [activeSession], cursor: {} })
      if (url.pathname === `/api/session/${activeSession.id}`) return json({ data: activeSession })
      if (url.pathname === `/api/session/${activeSession.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${activeSession.id}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${activeSession.id}/prompt`) {
        const body = (await request.json()) as { id: string; text: string; delivery?: string }
        submitted.push(body.text)
        return json({
          data: {
            id: body.id,
            sessionID: activeSession.id,
            type: "user",
            delivery: body.delivery ?? "steer",
            time: { created: Date.now() },
            payload: { text: body.text },
          },
        })
      }
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (url.pathname === "/api/fs/find") return json({ location, data: [] })
      if (url.pathname === "/api/fs/list") {
        return json({
          location,
          data: [{ path: "../sibling/", type: "directory" }],
        })
      }
      if (url.pathname === `/api/session/${activeSession.id}/move` && request.method === "POST") {
        const body = (await request.json()) as { directory?: string }
        if (body.directory) cdLocation = path.resolve(directory, body.directory)
        return json({ data: { ...activeSession, location: { directory: cdLocation ?? directory } } })
      }
      if (url.pathname === "/api/location") {
        const reqDir = url.searchParams.get("location[directory]")
        return json({
          directory: reqDir ?? directory,
          project: { id: "proj_test", directory: reqDir ?? directory, canonical: reqDir ?? directory },
        })
      }
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Demo Model"))

  // 1. `@worker.` shows "No matching files, agents, or references" and submits on a single Enter.
  await setup.mockInput.typeText("@worker.")
  await setup.waitForFrame((frame) => frame.includes("No matching files"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => submitted.includes("@worker."))
  expect(submitted).toEqual(["@worker."])

  // 2. `/cd ..` + Enter executes `/cd` immediately without requiring Escape or a second Enter.
  cdLocation = undefined
  await setup.mockInput.typeText("/cd ..")
  await setup.waitForFrame((frame) => frame.includes("/cd .."))
  await Bun.sleep(50)
  setup.mockInput.pressEnter()
  await setup.waitFor(() => cdLocation !== undefined)
  expect(path.resolve(cdLocation!)).toBe(path.resolve(parentDir))

  // 3. `/cd ..` + Tab (completes `../`) + Enter executes `/cd ../` immediately too.
  cdLocation = undefined
  await setup.mockInput.typeText("/cd ..")
  await setup.waitForFrame((frame) => frame.includes("/cd .."))
  await Bun.sleep(50)
  setup.mockInput.pressTab()
  await setup.waitForFrame((frame) => frame.includes("/cd ../"))
  await Bun.sleep(50)
  setup.mockInput.pressEnter()
  await setup.waitFor(() => cdLocation !== undefined)
  expect(path.resolve(cdLocation!)).toBe(path.resolve(parentDir))
})

test.each(["exit", "quit", ":q"])("plain exit word %j clears draft before exiting", async (word) => {
  takeDraft(undefined)
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, sidebar: { inspector: "off" } },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))

  await setup.mockInput.typeText(word)
  await setup.waitForFrame((frame) => frame.includes(word))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.renderer.isDestroyed)
  expect(takeDraft(undefined)).toBeUndefined()
})
