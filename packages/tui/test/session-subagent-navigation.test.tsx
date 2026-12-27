import { expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { session } from "./fixture/local"
import { directory, json } from "./fixture/tui-client"

test("Down moves through a multi-line prompt before opening the subagent picker when history is unbound", async () => {
  const active = session("ses_prompt_down")
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: active.id },
    config: {
      animations: false,
      sidebar: { inspector: "off" },
      keybinds: { "prompt.history.next": "none", "prompt.history.previous": "none" },
    },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [active], cursor: {} })
      if (url.pathname === `/api/session/${active.id}`) return json({ data: active })
      if (url.pathname === `/api/session/${active.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${active.id}/inbox`) return json({ data: [] })
    },
  })
  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  const prompt = setup.renderer.currentFocusedEditor
  if (!(prompt instanceof TextareaRenderable)) throw new Error("Missing focused prompt")
  prompt.setText("first line\nsecond line\nthird line")
  prompt.cursorOffset = 0
  await setup.renderOnce()

  setup.mockInput.pressArrow("down")
  await setup.renderOnce()
  expect(setup.renderer.currentFocusedEditor).toBe(prompt)
  expect(prompt.cursorOffset).toBe("first line\n".length)

  setup.mockInput.pressArrow("down")
  await setup.renderOnce()
  expect(setup.renderer.currentFocusedEditor).toBe(prompt)
  expect(prompt.cursorOffset).toBe("first line\nsecond line\n".length)

  setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => setup.renderer.currentFocusedEditor !== prompt && frame.includes("Subagents"))
})

test("Home and End navigate a subagent transcript", async () => {
  const child = {
    id: "ses_subagent_navigation",
    parentID: "ses_parent",
    title: "Subagent",
    agent: "Explore",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const messages = Array.from({ length: 20 }, (_, index) => ({
    id: `message-${index}`,
    type: "user",
    text: `Message ${index}`,
    time: { created: index },
  }))
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, sidebar: { inspector: "off" } },
    args: { sessionID: child.id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [child], cursor: {} })
      if (url.pathname === `/api/session/${child.id}`) return json({ data: child })
      if (url.pathname === `/api/session/${child.id}/message`)
        return json({ data: messages.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${child.id}/inbox`) return json({ data: [] })
    },
  })
  await setup.ready
  expect(
    await setup.waitForFrame((frame) => frame.includes("Message 19") && frame.includes("Subagents")),
  ).not.toContain("Message 0")
  setup.mockInput.pressKey("HOME")
  expect(await setup.waitForFrame((frame) => frame.includes("Message 0"))).not.toContain("Message 19")
  setup.mockInput.pressKey("END")
  expect(await setup.waitForFrame((frame) => frame.includes("Message 19"))).not.toContain("Message 0")
})

test("running subagents show in the prompt footer and open from the Subagents picker", async () => {
  const parent = session("ses_parent_live")
  const child = {
    ...session("ses_child_live"),
    parentID: parent.id,
    title: "Inspect auth flow",
    agent: "Explore",
  }
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, sidebar: { inspector: "off" } },
    args: { sessionID: parent.id },
    fetch: (url) => {
      if (url.pathname === "/api/session/active") return json({ data: { [child.id]: { type: "running" } } })
      if (url.pathname === "/api/session") {
        const parentID = url.searchParams.get("parentID")
        return json({ data: parentID === parent.id ? [child] : [parent, child], cursor: {} })
      }
      if (url.pathname === `/api/session/${parent.id}`) return json({ data: parent })
      if (url.pathname === `/api/session/${child.id}`) return json({ data: child })
      if (url.pathname === `/api/session/${parent.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${child.id}/message`)
        return json({ data: [{ id: "m1", type: "user", text: "Check auth", time: { created: 1 } }], cursor: {} })
      if (url.pathname.endsWith("/inbox")) return json({ data: [] })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("1 subagent"))

  setup.mockInput.pressArrow("down")
  await setup.waitForFrame(
    (frame) => frame.includes("Subagents") && frame.includes("Explore: Inspect auth flow") && frame.includes("Running"),
  )

  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Check auth") && frame.includes("Subagents"))
})

test("subagent spawned live via session.created fetches and renders its transcript when opened", async () => {
  const parent = session("ses_parent_spawn")
  const child = {
    ...session("ses_child_spawn"),
    parentID: parent.id,
    title: "Dummy Task Runner",
    agent: "self",
  }
  let spawned = false
  let childMessageReads = 0
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, sidebar: { inspector: "off" } },
    args: { sessionID: parent.id },
    fetch: (url) => {
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (url.pathname === "/api/session") {
        const parentID = url.searchParams.get("parentID")
        if (parentID === parent.id) return json({ data: spawned ? [child] : [], cursor: {} })
        return json({ data: spawned ? [parent, child] : [parent], cursor: {} })
      }
      if (url.pathname === `/api/session/${parent.id}`) return json({ data: parent })
      if (url.pathname === `/api/session/${child.id}`) return json({ data: child })
      if (url.pathname === `/api/session/${parent.id}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${child.id}/message`) {
        childMessageReads++
        return json({
          data: [
            {
              id: "msg_child_assistant",
              type: "assistant",
              agent: "self",
              model: { providerID: "antigravity", id: "gemini-2.5-pro" },
              content: [{ type: "text", text: "Step 1/4: Starting dummy task" }],
              time: { created: 2 },
            },
            {
              id: "msg_child_user",
              type: "user",
              text: "Run a dummy task",
              time: { created: 1 },
            },
          ],
          cursor: {},
        })
      }
      if (url.pathname.endsWith("/inbox")) return json({ data: [] })
    },
  })
  await setup.ready

  // Simulate host/bridge broadcasting session.created + session.execution.started for an unwatched subagent
  // while filtering out its TRANSCRIPT_EVENTS until the user actually opens it.
  spawned = true
  setup.events.emit({
    id: "evt_child_created",
    created: 1,
    durable: { aggregateID: child.id, seq: 1, version: 1 },
    type: "session.created",
    data: {
      sessionID: child.id,
      projectID: child.projectID,
      location: child.location,
      slug: child.id,
      title: child.title,
      agent: child.agent,
      model: { providerID: "antigravity", id: "gemini-2.5-pro" },
      version: "mi",
    },
  })
  setup.events.emit({
    id: "evt_child_running",
    created: 2,
    durable: { aggregateID: child.id, seq: 2, version: 1 },
    type: "session.execution.started",
    data: { sessionID: child.id },
  })

  await setup.waitForFrame((frame) => frame.includes("1 subagent"))
  expect(childMessageReads).toBe(0)

  setup.mockInput.pressArrow("down")
  await setup.waitForFrame(
    (frame) => frame.includes("Subagents") && frame.includes("Self: Dummy Task Runner") && frame.includes("Running"),
  )

  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Run a dummy task") &&
      frame.includes("Step 1/4: Starting dummy task") &&
      frame.includes("Subagents"),
  )
  expect(childMessageReads).toBeGreaterThanOrEqual(1)
})

test("inline subagent picker resets inactive filter when switching to another session", async () => {
  const sessionA = { ...session("ses_filter_a"), title: "Session A" }
  const childA = { ...session("ses_filter_a_child"), parentID: sessionA.id, title: "Finished work", agent: "Explore" }
  const sessionB = { ...session("ses_filter_b"), title: "Session B" }
  const childB = { ...session("ses_filter_b_child"), parentID: sessionB.id, title: "Live work", agent: "Explore" }

  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    config: { animations: false, sidebar: { inspector: "off" } },
    args: { sessionID: sessionA.id },
    fetch: (url) => {
      if (url.pathname === "/api/session/active") return json({ data: { [childB.id]: { type: "running" } } })
      if (url.pathname === "/api/session") {
        const parentID = url.searchParams.get("parentID")
        if (parentID === sessionA.id) return json({ data: [childA], cursor: {} })
        if (parentID === sessionB.id) return json({ data: [childB], cursor: {} })
        return json({ data: [sessionA, childA, sessionB, childB], cursor: {} })
      }
      if (url.pathname === `/api/session/${sessionA.id}`) return json({ data: sessionA })
      if (url.pathname === `/api/session/${childA.id}`) return json({ data: childA })
      if (url.pathname === `/api/session/${sessionB.id}`) return json({ data: sessionB })
      if (url.pathname === `/api/session/${childB.id}`) return json({ data: childB })
      if (url.pathname === `/api/session/${sessionA.id}/message`)
        return json({ data: [{ id: "m_a", type: "user", text: "Session A prompt", time: { created: 1 } }], cursor: {} })
      if (url.pathname.endsWith("/message")) return json({ data: [], cursor: {} })
      if (url.pathname.endsWith("/inbox")) return json({ data: [] })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Session A prompt"))
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)

  // Open picker in session A and toggle ctrl+a to inactive.
  setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => frame.includes("No active subagents"))
  setup.mockInput.pressKey("a", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Explore: Finished work"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Explore: Finished work"))
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)

  // Switch to session B via /sessions dialog.
  await setup.mockInput.typeText("/sessions")
  await setup.waitForFrame((frame) => frame.includes("/sessions"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Session B"))
  setup.mockInput.pressArrow("down")
  await setup.renderOnce()
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("1 subagent"))
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)

  // Open picker in session B: filter must have reset to active, showing the live subagent.
  setup.mockInput.pressArrow("down")
  const frame = await setup.waitForFrame(
    (text) => text.includes("Subagents") && text.includes("Explore: Live work") && text.includes("Running"),
  )
  expect(frame).not.toContain("No inactive subagents")
})
