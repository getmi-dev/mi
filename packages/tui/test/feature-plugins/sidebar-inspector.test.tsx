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

function inspectorFixture(sessionID: string, title: string, messageText: string) {
  const location = { directory, project: { id: `proj_${sessionID}`, directory, canonical: directory } }
  const session = {
    id: sessionID,
    title,
    projectID: location.project.id,
    location: { directory },
    agent: "build",
    model: { providerID: "provider", id: "model" },
    cost: 0.14,
    tokens: { input: 18420, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  const child = {
    id: `${sessionID}_child`,
    parentID: session.id,
    title: "review diff",
    agent: "codex",
    projectID: location.project.id,
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 2, updated: 3 },
  }
  const fetch = (url: URL) => {
    if (url.pathname === "/api/location") return json(location)
    if (url.pathname === "/api/model")
      return json({
        location,
        data: [{ id: "model", providerID: "provider", name: "Model", limit: { context: 200000 }, variants: [] }],
      })
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
    if (url.pathname === "/api/session") return json({ data: [session, child], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (url.pathname === `/api/session/${session.id}/diff`)
      return json({ data: [{ file: "src/session.ts", additions: 2, deletions: 1, status: "modified" }] })
    if (url.pathname === `/api/session/${session.id}/message`)
      return json({
        data: [
          {
            id: `msg_${sessionID}`,
            type: "assistant",
            agent: "build",
            model: { providerID: "provider", id: "model" },
            content: [{ type: "text", text: messageText }],
            tokens: { input: 18420, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 2, completed: 3 },
          },
        ],
        cursor: {},
      })
    if (new RegExp(`^/api/session/${session.id}/(inbox|permission|form)$`).test(url.pathname))
      return json({ data: [] })
    return undefined
  }
  return { session, fetch }
}

test("sidebar.inspector left and right dock the full inspector panel on the chosen edge", async () => {
  await using state = await tmpdir()
  const { session, fetch } = inspectorFixture("ses_sides", "Inspect sides", "Fixed the off-by-one bound.")

  await using left = await createAppFixture({
    width: 120,
    height: 30,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "left" } },
    fetch,
  })
  await left.ready
  const leftFrame = await left.waitForFrame(
    (value) => value.includes("18.4K tokens") && value.includes("src/session.ts") && value.includes("codex"),
  )
  const leftLines = leftFrame.split("\n")
  const leftColumn = leftLines.map((line) => line.slice(0, 28))
  expect(leftColumn.some((line) => line.includes("SUBAGENTS"))).toBe(true)
  expect(leftColumn.some((line) => line.includes("FILES"))).toBe(true)
  expect(leftColumn.some((line) => line.includes("CONTEXT"))).toBe(true)
  expect(leftColumn.some((line) => line.includes("18.4K tokens"))).toBe(true)
  expect(leftLines.some((line) => line.slice(90).includes("CONTEXT"))).toBe(false)
  expect(leftFrame).not.toContain("SESSIONS")

  await using right = await createAppFixture({
    width: 120,
    height: 30,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "right" } },
    fetch,
  })
  await right.ready
  const rightFrame = await right.waitForFrame(
    (value) => value.includes("18.4K tokens") && value.includes("src/session.ts") && value.includes("codex"),
  )
  const rightLines = rightFrame.split("\n")
  const rightColumn = rightLines.map((line) => line.slice(92))
  expect(rightColumn.some((line) => line.includes("SUBAGENTS"))).toBe(true)
  expect(rightColumn.some((line) => line.includes("FILES"))).toBe(true)
  expect(rightColumn.some((line) => line.includes("CONTEXT"))).toBe(true)
  expect(rightLines.some((line) => line.slice(0, 28).includes("CONTEXT"))).toBe(false)
})

test("sidebar.inspector top and bottom place the compact one-line status bar at the chosen edge", async () => {
  await using state = await tmpdir()
  const { session, fetch } = inspectorFixture("ses_bars", "Inspect bars", "Bar placement test.")

  await using top = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "top" } },
    fetch,
  })
  await top.ready
  const topFrame = await top.waitForFrame((value) => {
    const first = value.split("\n")[0] ?? ""
    return first.includes("18.4K 9%") && first.includes("+2 -1")
  })
  const topLines = topFrame.split("\n")
  expect(topLines[0]).toContain("18.4K 9%")
  expect(topLines[0]).toContain("+2 -1")
  expect(topLines.at(-1)).not.toContain("18.4K 9%")

  await using bottom = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "bottom" } },
    fetch,
  })
  await bottom.ready
  const bottomFrame = await bottom.waitForFrame((value) => {
    const last = value.trimEnd().split("\n").at(-1) ?? ""
    return last.includes("18.4K 9%") && last.includes("+2 -1")
  })
  const bottomLines = bottomFrame.trimEnd().split("\n")
  expect(bottomLines.at(-1)).toContain("18.4K 9%")
  expect(bottomLines.at(-1)).toContain("+2 -1")
  expect(bottomLines[0]).not.toContain("18.4K 9%")
})

test("sidebar.inspector off hides the inspector and auto hides it inside Herdr", async () => {
  await using state = await tmpdir()
  const { session, fetch } = inspectorFixture("ses_hidden", "Hidden inspector", "Inspector hidden test.")

  await using off = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "off" } },
    fetch,
  })
  await off.ready
  const offFrame = await off.waitForFrame((value) => value.includes("Inspector hidden test."))
  expect(offFrame).not.toContain("18.4K tokens")
  expect(offFrame).not.toContain("src/session.ts")

  // Inside Herdr, default sidebar.inspector ("auto") hides automatically.
  await using muxAuto = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    environment: { HERDR_ENV: "1" },
    config: { animations: false },
    fetch,
  })
  await muxAuto.ready
  const muxAutoFrame = await muxAuto.waitForFrame((value) => value.includes("Inspector hidden test."))
  expect(muxAutoFrame).not.toContain("18.4K tokens")
  expect(muxAutoFrame).not.toContain("src/session.ts")
})
