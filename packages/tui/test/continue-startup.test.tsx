import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { session } from "./fixture/local"
import { json } from "./fixture/tui-client"

test("mi -c with no sessions shows a clean info message without looking up dummy", async () => {
  const requestedSessions: string[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { continue: true },
    config: { animations: false, sidebar: { inspector: "off" } },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (url.pathname.startsWith("/api/session/")) {
        requestedSessions.push(url.pathname)
        return new Response("Not found", { status: 404 })
      }
    },
  })
  await setup.ready
  const frame = await setup.waitForFrame((text) => text.includes("No previous session to continue"))
  expect(frame).not.toContain("Session not found")
  expect(frame).not.toContain("dummy")
  expect(requestedSessions).toEqual([])
})

test("mi -c --fork forks the latest session cleanly without a dummy session error toast", async () => {
  const existing = session("ses_existing")
  const forked = { ...session("ses_forked"), title: "Forked session" }
  const requestedSessions: string[] = []
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { continue: true, fork: true },
    config: { animations: false, sidebar: { inspector: "off" } },
    fetch: (url, init) => {
      if (url.pathname === "/api/session") return json({ data: [existing], cursor: {} })
      if (url.pathname === `/api/session/${existing.id}/fork` && init?.method === "POST") {
        return json({ data: forked })
      }
      if (url.pathname === `/api/session/${forked.id}`) return json({ data: forked })
      if (url.pathname === `/api/session/${forked.id}/message`) {
        return json({
          data: [{ id: "m1", type: "user", text: "Forked prompt content", time: { created: 1 } }],
          cursor: {},
        })
      }
      if (url.pathname === `/api/session/${forked.id}/inbox`) return json({ data: [] })
      if (url.pathname.startsWith("/api/session/")) {
        requestedSessions.push(url.pathname)
        return new Response("Not found", { status: 404 })
      }
    },
  })
  await setup.ready
  const frame = await setup.waitForFrame((text) => text.includes("Forked prompt content"))
  expect(frame).not.toContain("Session not found")
  expect(frame).not.toContain("dummy")
  expect(requestedSessions.some((item) => item.includes("dummy"))).toBe(false)
})
