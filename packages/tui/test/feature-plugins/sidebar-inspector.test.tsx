/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { fitStatusSegments, type StatusSegment } from "../../src/component/horizontal-session-status"
import { SidebarFiles } from "../../src/feature-plugins/sidebar/files"
import { SidebarSubagents } from "../../src/feature-plugins/sidebar/subagents"
import { formatLimitGroup, formatSidebarFilePath, formatWorkspaceFooter, progressBar } from "../../src/util/sidebar"
import { createAppFixture } from "../fixture/app"
import { tmpdir } from "../fixture/fixture"
import { directory, json } from "../fixture/tui-client"

function theme() {
  const color = RGBA.fromInts(200, 200, 200)
  return {
    text: {
      base: color,
      muted: color,
      faint: color,
      feedback: {
        success: { base: color },
        warning: { base: color },
        error: { base: color },
      },
    },
    border: { base: color },
    hue: { accent: { 200: color } },
    diff: { text: { added: color, removed: color } },
  }
}

test("SidebarSubagents lists running and completed child sessions and opens on click", async () => {
  const opened: string[] = []
  const ctx = {
    theme: theme(),
    data: {
      session: {
        list: () => [
          { id: "parent", title: "Root" },
          { id: "child-done", parentID: "parent", agent: "codex", title: "Review diff" },
          { id: "child-live", parentID: "parent", agent: "explore", title: "Find call sites" },
        ],
        status: (id: string) => (id === "child-live" ? "running" : "idle"),
      },
    },
  } as unknown as Context

  const app = await testRender(
    () => <SidebarSubagents context={ctx} sessionID="parent" onOpen={(id) => opened.push(id)} />,
    { width: 26, height: 6 },
  )

  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("SUBAGENTS")
    expect(frame).toContain("1 live")
    expect(frame).toMatch(/◆ explore\s+live/)
    expect(frame).toMatch(/◆ codex\s+done/)

    const row = frame.split("\n").findIndex((line) => line.includes("codex"))
    await app.mockMouse.click(2, row)
    expect(opened).toEqual(["child-done"])
  } finally {
    app.renderer.destroy()
  }
})

test("SidebarFiles shows modified files with diff counts and opens diff on click", async () => {
  let opens = 0
  const ctx = {
    theme: theme(),
    client: {
      session: {
        diff: async () => [
          { file: "src/session.ts", additions: 2, deletions: 1, status: "modified" as const },
          { file: "src/sidebar.tsx", additions: 14, deletions: 3, status: "modified" as const },
        ],
      },
    },
    data: {
      session: {
        get: () => ({ id: "ses_1" }),
        status: () => "idle",
        message: { list: () => [{ id: "m1" }] },
      },
    },
  } as unknown as Context

  const app = await testRender(
    () => <SidebarFiles context={ctx} sessionID="ses_1" onOpen={() => (opens += 1)} />,
    { width: 26, height: 6 },
  )

  try {
    await app.waitForFrame((frame) => frame.includes("src/session.ts"))
    const frame = app.captureCharFrame()
    expect(frame).toMatch(/FILES\s+\+16 -4/)
    expect(frame).toMatch(/src\/session\.ts\s+\+2 -1/)
    expect(frame).toMatch(/src\/sidebar\.tsx\s+\+14 -3/)

    const row = frame.split("\n").findIndex((line) => line.includes("src/session.ts"))
    await app.mockMouse.click(2, row)
    expect(opens).toBe(1)
  } finally {
    app.renderer.destroy()
  }
})

test("fitStatusSegments drops lower-priority segments when horizontal space narrows", () => {
  const segments: StatusSegment[] = [
    { id: "context", text: "18.4K 9%", width: 8, color: "muted" },
    { id: "subagents", text: "◆1", width: 2, color: "accent" },
    { id: "files", text: "+2 -1", width: 5, color: "diff", additions: 2, deletions: 1 },
    { id: "cost", text: "$0.14", width: 5, color: "muted" },
  ]

  const wide = fitStatusSegments(segments, 40)
  expect(wide.items.map((item) => item.id)).toEqual(["context", "subagents", "files", "cost"])
  expect(wide.width).toBe(31)

  const medium = fitStatusSegments(segments, 23)
  expect(medium.items.map((item) => item.id)).toEqual(["context", "subagents", "files"])
  expect(medium.width).toBe(23)

  const tight = fitStatusSegments(segments, 12)
  expect(tight.items.map((item) => item.id)).toEqual(["context"])
  expect(tight.width).toBe(10)

  expect(fitStatusSegments(segments, 3)).toEqual({ items: [], width: 0 })
})

test("progressBar draws crisp proportional bars within bounds", () => {
  expect(progressBar(0, 10)).toEqual({ filled: "", empty: "──────────" })
  expect(progressBar(0.01, 10)).toEqual({ filled: "━", empty: "─────────" })
  expect(progressBar(0.5, 10)).toEqual({ filled: "━━━━━", empty: "─────" })
  expect(progressBar(1.5, 10)).toEqual({ filled: "━━━━━━━━━━", empty: "" })
})

test("formatLimitGroup deduplicates shared provider prefixes and trailing limit labels", () => {
  const codex = formatLimitGroup(
    [
      { label: "Codex · Weekly limit", left: "99%", share: 0.99, danger: false, low: false },
      { label: "Codex · 5-hour limit", left: "100%", share: 1, danger: false, low: false },
    ],
    26,
  )
  expect(codex.heading).toBe("CODEX LIMITS")
  expect(codex.rows.map((row) => row.label)).toEqual(["Weekly", "5-hour"])

  const narrow = formatLimitGroup(
    [{ label: "Anthropic · 5-hour limit", left: "80%", share: 0.8, danger: false, low: false }],
    12,
  )
  expect(narrow.heading).toBe("ANTHROPIC")
  expect(narrow.rows[0]?.label).toBe("5-hour")

  const mixed = formatLimitGroup(
    [
      { label: "Codex · Weekly limit", left: "99%", share: 0.99, danger: false, low: false },
      { label: "Claude · 5-hour limit", left: "80%", share: 0.8, danger: false, low: false },
    ],
    26,
  )
  expect(mixed.heading).toBe("LIMITS")
  expect(mixed.rows.map((row) => row.label)).toEqual(["Codex · Weekly", "Claude · 5-hour"])
})

test("formatWorkspaceFooter keeps repo name and branch legible without double truncation", () => {
  expect(formatWorkspaceFooter("/home/user/code/mi-code", "main", 26)).toEqual({
    name: "mi-code",
    branch: "main",
  })

  const longBranch = formatWorkspaceFooter("/home/user/Projects/mi-code", "feat/sidebar-redesign-and-polish", 26)
  expect(longBranch.name).toBe("mi-code")
  expect(longBranch.branch!.length).toBeLessThanOrEqual(18)
  expect(longBranch.branch).toStartWith("feat/sidebar")

  const longRepo = formatWorkspaceFooter("/home/user/very-long-repository-name-here", "main", 26)
  expect(longRepo.branch).toBe("main")
  expect(longRepo.name.length).toBeLessThanOrEqual(21)
})

test("formatSidebarFilePath keeps short paths, uses clean basenames when unique, and disambiguates duplicates", () => {
  const files = [
    "src/session.ts",
    "packages/tui/src/routes/session/sidebar.tsx",
    "packages/tui/src/routes/session/index.tsx",
    "packages/tui/src/component/prompt/index.tsx",
  ]
  expect(formatSidebarFilePath(files[0]!, files, 18)).toBe("src/session.ts")
  expect(formatSidebarFilePath(files[1]!, files, 18)).toBe("sidebar.tsx")
  expect(formatSidebarFilePath(files[2]!, files, 18)).toBe("session/index.tsx")
  expect(formatSidebarFilePath(files[3]!, files, 18)).toBe("prompt/index.tsx")
})

test("default vertical layout renders a single unified left sidebar with sessions and inspector", async () => {
  await using state = await tmpdir()
  const location = { directory, project: { id: "proj_sidebar", directory, canonical: directory } }
  const session = {
    id: "ses_unified",
    title: "Fix queue off-by-one",
    projectID: "proj_sidebar",
    location: { directory },
    agent: "build",
    model: { providerID: "provider", id: "model" },
    cost: 0.14,
    tokens: { input: 18420, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  const child = {
    id: "ses_child_codex",
    parentID: session.id,
    title: "review diff",
    agent: "codex",
    projectID: "proj_sidebar",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 2, updated: 3 },
  }
  await using setup = await createAppFixture({
    width: 120,
    height: 30,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, tabs: { mode: "on" } },
    fetch: (url) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", limit: { context: 200000 }, variants: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (url.pathname === "/api/session") return json({ data: [session, child], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/diff`)
        return json({ data: [{ file: "src/session.ts", additions: 2, deletions: 1, status: "modified" }] })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [
            {
              id: "msg_a1",
              type: "assistant",
              agent: "build",
              model: { providerID: "provider", id: "model" },
              content: [{ type: "text", text: "Fixed the off-by-one bound." }],
              tokens: { input: 18420, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: 2, completed: 3 },
            },
          ],
          cursor: {},
        })
      if (/^\/api\/session\/ses_unified\/(inbox|permission|form)$/.test(url.pathname)) return json({ data: [] })
      return undefined
    },
  })

  await setup.ready
  const frame = await setup.waitForFrame(
    (value) =>
      value.includes("Fix queue off-by-one") &&
      value.includes("18.4K tokens") &&
      value.includes("src/session.ts") &&
      value.includes("codex"),
  )
  const lines = frame.split("\n")
  const leftColumn = lines.map((line) => line.slice(0, 28))
  // Sessions and active work live at the top of the left sidebar; telemetry docks cleanly at the bottom.
  const sessionsRow = leftColumn.findIndex((line) => line.includes("SESSIONS"))
  const activeTabRow = leftColumn.findIndex((line) => line.includes("▎") && line.includes("Fix queue off-by-one"))
  const subagentsRow = leftColumn.findIndex((line) => line.includes("SUBAGENTS"))
  const filesRow = leftColumn.findIndex((line) => line.includes("FILES"))
  const contextRow = leftColumn.findIndex((line) => line.includes("CONTEXT"))
  expect(sessionsRow).toBeGreaterThanOrEqual(0)
  expect(activeTabRow).toBeGreaterThan(sessionsRow)
  expect(subagentsRow).toBeGreaterThan(activeTabRow)
  expect(filesRow).toBeGreaterThan(subagentsRow)
  expect(contextRow).toBeGreaterThan(filesRow)
  expect(leftColumn.some((line) => line.includes("18.4K tokens"))).toBe(true)
  expect(leftColumn.some((line) => line.includes("src/session.ts"))).toBe(true)
  expect(leftColumn.some((line) => line.includes("codex"))).toBe(true)
  expect(lines.some((line) => line.slice(90).includes("CONTEXT"))).toBe(false)
})

test("horizontal tab layout places compact session summary on the outer right of the top bar", async () => {
  await using state = await tmpdir()
  const location = { directory, project: { id: "proj_horiz", directory, canonical: directory } }
  const session = {
    id: "ses_horiz",
    title: "Fix queue off-by-one",
    projectID: "proj_horiz",
    location: { directory },
    agent: "build",
    model: { providerID: "provider", id: "model" },
    cost: 0.14,
    tokens: { input: 18420, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  await using setup = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, tabs: { mode: "on", layout: "horizontal" } },
    fetch: (url) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", limit: { context: 200000 }, variants: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/diff`)
        return json({ data: [{ file: "src/session.ts", additions: 2, deletions: 1, status: "modified" }] })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [
            {
              id: "msg_h1",
              type: "assistant",
              agent: "build",
              model: { providerID: "provider", id: "model" },
              content: [{ type: "text", text: "Fixed." }],
              tokens: { input: 18420, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: 2, completed: 3 },
            },
          ],
          cursor: {},
        })
      if (/^\/api\/session\/ses_horiz\/(inbox|permission|form)$/.test(url.pathname)) return json({ data: [] })
      return undefined
    },
  })

  await setup.ready
  const frame = await setup.waitForFrame((value) => {
    const topBar = value.split("\n")[0] ?? ""
    return topBar.includes("Fix queue off-by-one") && topBar.includes("18.4K 9%") && topBar.includes("+2 -1")
  })
  const topBar = frame.split("\n")[0]!
  expect(topBar.indexOf("Fix queue off-by-one")).toBeLessThan(topBar.indexOf("18.4K 9%"))
  expect(topBar.indexOf("18.4K 9%")).toBeGreaterThan(70)
})

test("sidebar.inspector hide hides inspector in vertical and horizontal views while style layout.sidebar hide hides the left sidebar", async () => {
  await using state = await tmpdir()
  const location = { directory, project: { id: "proj_toggle", directory, canonical: directory } }
  const session = {
    id: "ses_toggle",
    title: "Keep sidebar visible",
    projectID: "proj_toggle",
    location: { directory },
    agent: "build",
    model: { providerID: "provider", id: "model" },
    cost: 0.14,
    tokens: { input: 18420, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  const fetchMock = (url: URL) => {
    if (url.pathname === "/api/location") return json(location)
    if (url.pathname === "/api/model")
      return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", limit: { context: 200000 }, variants: [] }] })
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
    if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (url.pathname === `/api/session/${session.id}/diff`)
      return json({ data: [{ file: "src/session.ts", additions: 2, deletions: 1, status: "modified" }] })
    if (url.pathname === `/api/session/${session.id}/message`)
      return json({
        data: [
          {
            id: "msg_t1",
            type: "assistant",
            agent: "build",
            model: { providerID: "provider", id: "model" },
            content: [{ type: "text", text: "Inspector toggle test." }],
            tokens: { input: 18420, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 2, completed: 3 },
          },
        ],
        cursor: {},
      })
    if (/^\/api\/session\/ses_toggle\/(inbox|permission|form)$/.test(url.pathname)) return json({ data: [] })
    return undefined
  }

  // Vertical layout: sidebar.inspector: "hide" hides only the inspector while keeping tabs in the left sidebar.
  await using vertical = await createAppFixture({
    width: 120,
    height: 30,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "hide" }, tabs: { mode: "on", layout: "vertical" } },
    fetch: fetchMock,
  })
  await vertical.ready
  const verticalFrame = await vertical.waitForFrame(
    (value) => value.includes("Keep sidebar visible") && value.includes("Inspector toggle test."),
  )
  expect(verticalFrame.split("\n").some((line) => line.slice(0, 28).includes("Keep sidebar visible"))).toBe(true)
  expect(verticalFrame.includes("18.4K tokens")).toBe(false)
  expect(verticalFrame.includes("src/session.ts")).toBe(false)

  // Horizontal layout: sidebar.inspector: "hide" hides the outer-right inspector summary in the top tab bar.
  await using horizontal = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "hide" }, tabs: { mode: "on", layout: "horizontal" } },
    fetch: fetchMock,
  })
  await horizontal.ready
  const horizontalFrame = await horizontal.waitForFrame(
    (value) => (value.split("\n")[0] ?? "").includes("Keep sidebar visible") && value.includes("Inspector toggle test."),
  )
  const topBar = horizontalFrame.split("\n")[0]!
  expect(topBar.includes("Keep sidebar visible")).toBe(true)
  expect(topBar.includes("18.4K 9%")).toBe(false)
  expect(topBar.includes("+2 -1")).toBe(false)

  // Explicit style.toml [layout] sidebar = "hide" hides the docked left sidebar and falls back to top tabs.
  await using hidden = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    style: { sidebar: "hide" },
    config: { animations: false, tabs: { mode: "on", layout: "vertical" } },
    fetch: fetchMock,
  })
  await hidden.ready
  const hiddenFrame = await hidden.waitForFrame(
    (value) => (value.split("\n")[0] ?? "").includes("Keep sidebar visible") && value.includes("Inspector toggle test."),
  )
  const hiddenLines = hiddenFrame.split("\n")
  expect(hiddenLines[0]!.includes("Keep sidebar visible")).toBe(true)
  expect(hiddenLines.slice(1).some((line) => line.slice(0, 28).includes("Keep sidebar visible"))).toBe(false)
  expect(hiddenFrame.includes("18.4K tokens")).toBe(false)

  // Inside Herdr, default sidebar.inspector ("auto") and tabs.mode ("auto") both hide automatically.
  await using muxAuto = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    environment: { HERDR_ENV: "1" },
    config: { animations: false },
    fetch: fetchMock,
  })
  await muxAuto.ready
  const muxAutoFrame = await muxAuto.waitForFrame((value) => value.includes("Inspector toggle test."))
  expect(muxAutoFrame.includes("18.4K tokens")).toBe(false)
  expect(muxAutoFrame.includes("src/session.ts")).toBe(false)
})
