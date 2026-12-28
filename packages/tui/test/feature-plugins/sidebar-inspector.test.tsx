/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { fitStatusSegments, type StatusSegment } from "../../src/component/horizontal-session-status"
import { formatWorkspaceFooter } from "../../src/util/sidebar"
import { createAppFixture } from "../fixture/app"
import { tmpdir } from "../fixture/fixture"
import { directory, json } from "../fixture/tui-client"

test("fitStatusSegments drops lower-priority segments when horizontal space narrows", () => {
  const segments: StatusSegment[] = [
    { id: "context", text: "18.4K 9%", width: 8, color: "muted" },
    { id: "subagents", text: "◆1", width: 2, color: "accent" },
    { id: "files", text: "+2 -1", width: 5, color: "diff", additions: 2, deletions: 1 },
    { id: "todos", text: "☐2", width: 2, color: "muted" },
    { id: "cost", text: "$0.14", width: 5, color: "muted" },
  ]

  const wide = fitStatusSegments(segments, 45)
  expect(wide.items.map((item) => item.id)).toEqual(["context", "subagents", "files", "todos", "cost"])

  const medium = fitStatusSegments(segments, 23)
  expect(medium.items.map((item) => item.id)).toEqual(["context", "subagents", "files"])
  expect(medium.width).toBe(23)

  const tight = fitStatusSegments(segments, 12)
  expect(tight.items.map((item) => item.id)).toEqual(["context"])
  expect(tight.width).toBe(10)

  expect(fitStatusSegments(segments, 3)).toEqual({ items: [], width: 0 })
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

function statusBarFixture(
  sessionID: string,
  title: string,
  messageText: string,
  options?: {
    todos?: Array<{ content: string; status: "pending" | "in_progress" | "completed" | "cancelled" }>
    files?: Array<{ file: string; additions: number; deletions: number; status: "added" | "modified" | "deleted" }>
    subagents?: Array<{ id: string; agent: string; title: string; outcome?: string }>
  },
) {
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
  const children = (
    options?.subagents ?? [{ id: `${sessionID}_child`, agent: "codex", title: "review diff" }]
  ).map((child, idx) => ({
    ...child,
    parentID: session.id,
    projectID: location.project.id,
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 2 + idx, updated: 3 + idx },
  }))
  const diffFiles = options?.files ?? [
    { file: "src/session.ts", additions: 2, deletions: 1, status: "modified" as const },
    { file: "src/status.tsx", additions: 14, deletions: 3, status: "added" as const },
  ]
  const todos = options?.todos ?? [
    { content: "Remove vertical sidebar", status: "completed" as const },
    { content: "Add status bar modals", status: "in_progress" as const },
    { content: "Update documentation", status: "pending" as const },
  ]
  const content: unknown[] = [{ type: "text", text: messageText }]
  if (todos.length > 0) {
    content.push({
      type: "tool",
      id: `todo_${sessionID}`,
      name: "todowrite",
      time: { created: 2, completed: 3 },
      state: {
        status: "completed",
        input: { todos },
        content: [{ type: "text", text: "ok" }],
        metadata: {},
      },
    })
  }
  const fetch = (url: URL) => {
    if (url.pathname === "/api/location") return json(location)
    if (url.pathname === "/api/model")
      return json({
        location,
        data: [{ id: "model", providerID: "provider", name: "Model", limit: { context: 200000 }, variants: [] }],
      })
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
    if (url.pathname === "/api/session") return json({ data: [session, ...children], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (url.pathname === `/api/session/${session.id}/diff`) return json({ data: diffFiles })
    if (url.pathname === `/api/session/${session.id}/message`)
      return json({
        data: [
          {
            id: `msg_${sessionID}`,
            type: "assistant",
            agent: "build",
            model: { providerID: "provider", id: "model" },
            content,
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

test("sidebar.inspector defaults to bottom, supports top/bottom, and maps legacy left/right cleanly", async () => {
  await using state = await tmpdir()
  const { session, fetch } = statusBarFixture("ses_bars", "Inspect bars", "Bar placement test.")

  // Default places the unified one-line status bar at the bottom with no duplicate top bar.
  await using fallback = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false },
    fetch,
  })
  await fallback.ready
  const defaultFrame = await fallback.waitForFrame((value) => {
    const last = value.trimEnd().split("\n").at(-1) ?? ""
    return (
      last.includes("18.4K 9%") &&
      last.includes("◆1") &&
      last.includes("+16 -4") &&
      last.includes("☐2") &&
      last.includes("ctrl+p commands")
    )
  })
  const defaultLines = defaultFrame.trimEnd().split("\n")
  expect(defaultLines.at(-1)).toContain("18.4K 9%")
  expect(defaultLines.at(-1)).toContain("◆1")
  expect(defaultLines.at(-1)).toContain("+16 -4")
  expect(defaultLines.at(-1)).toContain("☐2")
  expect(defaultLines.at(-1)).toContain("$0.14")
  expect(defaultLines.at(-1)).toContain("ctrl+p commands")
  expect(defaultLines[0]).not.toContain("18.4K 9%")
  // Bottom bar sits directly beneath the prompt box (same line as its footer, no extra gap or duplicate row).
  expect(defaultLines.at(-2)).toContain("╹")
  expect(defaultLines.at(-2)).not.toContain("18.4K")
  expect(defaultLines.at(-2)).not.toContain("ctrl+p commands")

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
    return first.includes("18.4K 9%") && first.includes("◆1") && first.includes("+16 -4") && first.includes("☐2")
  })
  const topLines = topFrame.trimEnd().split("\n")
  expect(topLines[0]).toContain("18.4K 9%")
  expect(topLines[0]).toContain("◆1")
  expect(topLines[0]).toContain("+16 -4")
  expect(topLines[0]).toContain("☐2")
  expect(topLines[0]).toContain("$0.14")
  expect(topLines[0]).not.toContain("shift+tab plan")
  expect(topLines[0]).not.toContain("ctrl+p commands")
  // One blank row separates the transparent top bar from the transcript below.
  expect(topLines[1]?.trim()).toBe("")
  // Working bar and mode/command hints stay directly under the prompt in top mode.
  expect(topLines.at(-1)).toContain("shift+tab plan")
  expect(topLines.at(-1)).toContain("ctrl+p commands")
  expect(topLines.at(-1)).not.toContain("18.4K 9%")
  expect(topLines.at(-1)).not.toContain("◆1")

  // Legacy "left" maps cleanly to the top one-line status bar without crashing.
  await using legacyLeft = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "left" as any } },
    fetch,
  })
  await legacyLeft.ready
  const legacyFrame = await legacyLeft.waitForFrame((value) => {
    const first = value.split("\n")[0] ?? ""
    return first.includes("18.4K 9%")
  })
  expect(legacyFrame.split("\n")[0]).toContain("18.4K 9%")
})

test("clicking todos, modified files, and subagents in the status bar opens their modals/picker and esc closes cleanly", async () => {
  await using state = await tmpdir()
  const { session, fetch } = statusBarFixture("ses_clicks", "Click segments", "Interactive status bar test.")

  await using app = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "top" }, keybinds: { "sidebar.toggle": "f6" } },
    fetch,
  })
  await app.ready
  const frame = await app.waitForFrame((value) => {
    const first = value.split("\n")[0] ?? ""
    return first.includes("☐2") && first.includes("+16 -4") && first.includes("◆1")
  })
  const headerLine = frame.split("\n")[0]!

  // 1. Click todos segment -> opens DialogTodo showing statuses and completed/total.
  const todoX = headerLine.indexOf("☐2")
  await app.mockMouse.click(todoX, 0)
  const todoFrame = await app.waitForFrame(
    (value) => value.includes("Todos") && value.includes("1/3") && value.includes("Add status bar modals"),
  )
  expect(todoFrame).toContain("Remove vertical sidebar")
  expect(todoFrame).toContain("Update documentation")
  app.mockInput.pressEscape()
  await app.waitForFrame((value) => !value.includes("Add status bar modals"))

  // 2. Click modified files segment -> opens DialogFiles showing per-file counts.
  const filesX = headerLine.indexOf("+16 -4")
  await app.mockMouse.click(filesX, 0)
  const filesFrame = await app.waitForFrame(
    (value) => value.includes("Modified files") && value.includes("src/session.ts") && value.includes("src/status.tsx"),
  )
  expect(filesFrame).toContain("+2")
  expect(filesFrame).toContain("-1")
  expect(filesFrame).toContain("+14")
  expect(filesFrame).toContain("-3")
  app.mockInput.pressEscape()
  await app.waitForFrame((value) => !value.includes("Modified files"))

  // 3. Click subagents segment -> opens inline subagent picker.
  const subagentsX = headerLine.indexOf("◆1")
  await app.mockMouse.click(subagentsX, 0)
  await app.waitForFrame((value) => value.includes("Subagents"))
  app.mockInput.pressEscape()
  await app.waitForFrame((value) => !value.includes("Subagents"))

  // 4. sidebar.toggle flips the status bar between top and bottom edges.
  app.mockInput.pressKey("F6")
  await app.waitForFrame((value) => {
    const lines = value.trimEnd().split("\n")
    return !(lines[0] ?? "").includes("18.4K 9%") && (lines.at(-1) ?? "").includes("18.4K 9%")
  })
  app.mockInput.pressKey("F6")
  await app.waitForFrame((value) => (value.split("\n")[0] ?? "").includes("18.4K 9%"))
})

test("Home shows mode/command hints under the prompt and the app version in the bottom-right footer", async () => {
  await using state = await tmpdir()
  const location = { directory, project: { id: "proj_home_bar", directory, canonical: directory } }
  const fetch = (url: URL) => {
    if (url.pathname === "/api/location") return json(location)
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
    if (url.pathname === "/api/model")
      return json({
        location,
        data: [{ id: "model", providerID: "provider", name: "Model", limit: { context: 200000 }, variants: [] }],
      })
    return undefined
  }

  await using app = await createAppFixture({
    width: 100,
    height: 24,
    state: state.path,
    config: { animations: false },
    fetch,
  })
  await app.ready
  const frame = await app.waitForFrame((value) => {
    const lines = value.trimEnd().split("\n")
    const footer = lines.at(-1) ?? ""
    return (
      lines.some((line) => line.includes("shift+tab plan") && line.includes("ctrl+p commands")) &&
      footer.trim() === "test"
    )
  })
  const lines = frame.trimEnd().split("\n")
  const hintLine = lines.find((line) => line.includes("shift+tab plan") && line.includes("ctrl+p commands"))
  expect(hintLine).toBeDefined()
  expect(hintLine).not.toContain("test")
  expect(lines.at(-1)?.trim()).toBe("test")
  expect(lines[0]).not.toContain("ctrl+p commands")
})

test("home screen shows a subtle harness onboarding hint when no harnesses are connected", async () => {
  await using state = await tmpdir()
  const location = { directory, project: { id: "proj_empty", directory, canonical: directory } }
  const fetch = (url: URL) => {
    if (url.pathname === "/api/location") return json(location)
    if (url.pathname === "/api/integration") return json({ location, data: [] })
    if (url.pathname === "/api/provider") return json({ location, data: [] })
    if (url.pathname === "/api/model") return json({ location, data: [] })
    return undefined
  }

  await using app = await createAppFixture({
    width: 100,
    height: 26,
    state: state.path,
    config: { animations: false },
    fetch,
  })
  await app.ready
  const frame = await app.waitForFrame((value) => value.includes("No harnesses connected"))
  expect(frame).toContain("/harnesses")
})

test("status bar shows completed todos checkmark and live/total subagent counts", async () => {
  await using state = await tmpdir()
  const { session, fetch } = statusBarFixture("ses_done_todos", "Done todos", "All tasks finished.", {
    todos: [
      { content: "Ship refactor", status: "completed" },
      { content: "Run full check", status: "completed" },
    ],
    subagents: [
      { id: "ses_done_todos_c1", agent: "explore", title: "Scan files" },
      { id: "ses_done_todos_c2", agent: "worker", title: "Apply patch" },
    ],
  })

  await using app = await createAppFixture({
    width: 120,
    height: 24,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "top" } },
    fetch,
  })
  await app.ready
  const frame = await app.waitForFrame((value) => {
    const first = value.split("\n")[0] ?? ""
    return first.includes("◆2") && first.includes("✓2")
  })
  const headerLine = frame.split("\n")[0]!
  expect(headerLine).toContain("◆2")
  expect(headerLine).toContain("✓2")

  // Clicking completed todos checkmark still opens DialogTodo showing 2/2.
  const todoX = headerLine.indexOf("✓2")
  await app.mockMouse.click(todoX, 0)
  const todoFrame = await app.waitForFrame((value) => value.includes("Todos") && value.includes("2/2"))
  expect(todoFrame).toContain("Ship refactor")
  expect(todoFrame).toContain("Run full check")
  app.mockInput.pressEscape()
  await app.waitForFrame((value) => !value.includes("Ship refactor"))
})
