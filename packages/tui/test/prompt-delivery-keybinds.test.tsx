import { expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

test("enter steers by default, alt+enter queues, and shift+enter/ctrl+j insert newlines", async () => {
  await using state = await tmpdir()
  const sessionID = `ses_${crypto.randomUUID()}`
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const sent: { endpoint: string; text: string; delivery?: string; name?: string }[] = []

  await using app = await createAppFixture({
    state: state.path,
    width: 100,
    height: 30,
    args: { sessionID },
    config: { animations: false, sidebar: { inspector: "off" } },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === `/api/session/${sessionID}`)
        return json({
          data: {
            id: sessionID,
            projectID: "project",
            title: "Prompt delivery fixture",
            agent: "build",
            model: { providerID: "demo", id: "model" },
            location: { directory },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
          },
        })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (url.pathname === "/api/command")
        return json({ location, data: [{ name: "review", description: "Review changes" }] })
      if (url.pathname === `/api/session/${sessionID}/model`) return new Response(null, { status: 204 })
      if (url.pathname === `/api/session/${sessionID}/prompt`) {
        const body = (await request.json()) as { id: string; text: string; delivery?: string }
        sent.push({ endpoint: "prompt", text: body.text, delivery: body.delivery })
        return json({
          data: {
            id: body.id,
            sessionID,
            type: "user",
            delivery: body.delivery ?? "steer",
            time: { created: Date.now() },
            payload: { text: body.text },
          },
        })
      }
      if (url.pathname === `/api/session/${sessionID}/command`) {
        const body = (await request.json()) as { name: string; text: string; delivery?: string }
        sent.push({ endpoint: "command", name: body.name, text: body.text, delivery: body.delivery })
        return new Response(null, { status: 204 })
      }
      return undefined
    },
  })

  await app.ready
  await app.waitForFrame(
    (frame) => frame.includes("Demo Model") && app.renderer.currentFocusedRenderable instanceof TextareaRenderable,
  )
  const textarea = app.renderer.currentFocusedRenderable
  if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused prompt textarea")

  // Default Enter steers.
  await app.mockInput.typeText("Steer this turn")
  app.mockInput.pressEnter()
  await app.waitFor(() => sent.length === 1)
  expect(sent[0]).toEqual({ endpoint: "prompt", text: "Steer this turn", delivery: "steer" })
  expect(textarea.plainText).toBe("")

  // Alt+Enter (Option+Enter on macOS) queues instead of inserting a newline.
  await app.mockInput.typeText("Queue this task")
  app.mockInput.pressEnter({ meta: true })
  await app.waitFor(() => sent.length === 2)
  expect(sent[1]).toEqual({ endpoint: "prompt", text: "Queue this task", delivery: "queue" })
  expect(textarea.plainText).toBe("")

  // Shift+Enter and Ctrl+J still insert newlines in the composer, then Alt+Enter queues the multiline prompt.
  await app.mockInput.typeText("Line one")
  app.mockInput.pressEnter({ shift: true })
  await app.mockInput.typeText("Line two")
  app.mockInput.pressKey("j", { ctrl: true })
  await app.mockInput.typeText("Line three")
  expect(textarea.plainText).toBe("Line one\nLine two\nLine three")
  app.mockInput.pressEnter({ meta: true })
  await app.waitFor(() => sent.length === 3)
  expect(sent[2]).toEqual({ endpoint: "prompt", text: "Line one\nLine two\nLine three", delivery: "queue" })
  expect(textarea.plainText).toBe("")

  // Alt+Enter with command autocomplete open queues a queueable harness command.
  await app.mockInput.typeText("/rev")
  await app.waitForFrame((frame) => frame.includes("/review"))
  app.mockInput.pressEnter({ meta: true })
  await app.waitFor(() => sent.length === 4)
  expect(sent[3]).toEqual({ endpoint: "command", name: "review", text: "", delivery: "queue" })
})
