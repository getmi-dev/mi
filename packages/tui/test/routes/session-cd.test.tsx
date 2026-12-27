import { expect, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import path from "node:path"
import { takeDraft } from "../../src/component/prompt/draft-stash"
import { createAppFixture } from "../fixture/app"
import { tmpdir } from "../fixture/fixture"
import { json, worktree } from "../fixture/tui-client"

test("/cd inside an active session expands ~, resolves relative paths against the session directory, and surfaces move errors", async () => {
  takeDraft(undefined)
  await using state = await tmpdir()
  const subpkg = path.join(worktree, "subpkg")
  let currentDirectory = worktree
  let seq = 0
  const moves: string[] = []
  const session = () => ({
    id: "ses_cd",
    projectID: "proj_test",
    location: { directory: currentDirectory },
    title: "CD test",
    agent: "build",
    time: { created: 1, updated: 1 },
  })
  const project = { id: "proj_test", directory: worktree, canonical: worktree }
  const emitMoved = (dir: string) => {
    seq++
    currentDirectory = dir
    setup.events.emit({
      id: `evt_moved_${seq}`,
      created: seq,
      type: "session.moved",
      durable: { aggregateID: "ses_cd", seq, version: 1 },
      data: { sessionID: "ses_cd", location: { directory: dir }, projectID: "proj_test" },
    })
  }

  await using setup = await createAppFixture({
    state: state.path,
    width: 120,
    args: { sessionID: "ses_cd" },
    config: { animations: false, sidebar: { inspector: "off" } },
    fetch: async (url, request) => {
      const directory = url.searchParams.get("location[directory]") ?? worktree
      if (url.pathname === "/api/location") return json({ directory, project })
      if (url.pathname === "/api/session") return json({ data: [session()], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (url.pathname === "/api/session/ses_cd") return json({ data: session() })
      if (url.pathname === "/api/session/ses_cd/message") return json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/ses_cd/inbox") return json({ data: [] })
      if (url.pathname === "/api/session/ses_cd/permission") return json({ data: [] })
      if (url.pathname === "/api/fs/list" || url.pathname === "/api/fs/find") {
        return json({ location: { directory, project }, data: [] })
      }
      if (url.pathname === "/api/session/ses_cd/move" && request.method === "POST") {
        const body = (await request.json()) as { directory: string }
        moves.push(body.directory)
        if (body.directory === "/nonexistent") {
          return json({ name: "LocationNotFoundError", data: { message: "/nonexistent does not exist" } }, { status: 404 })
        }
        emitMoved(body.directory)
        return new Response(null, { status: 204 })
      }
    },
  })
  await setup.ready

  async function runCd(arg: string) {
    await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
    await setup.mockInput.typeText(`/cd ${arg}`)
    await setup.waitForFrame((frame) => frame.includes(`/cd ${arg}`))
    setup.mockInput.pressEscape()
    await setup.renderOnce()
    setup.mockInput.pressEnter()
  }

  const hasMovedTo = (frame: string, dir: string) =>
    frame.split("\n").some((line) => line.trim() === `↳ Moved to ${dir}`)

  // `/cd ~` expands to the TUI's home path rather than sending literal "~".
  await runCd("~")
  await setup.waitFor(() => moves.length === 1)
  expect(path.isAbsolute(moves[0]!)).toBe(true)
  expect(path.basename(moves[0]!)).toBe("home")
  await setup.waitForFrame((frame) => hasMovedTo(frame, moves[0]!))

  // `/cd subpkg` resolves against session's current directory; then `/cd ..` resolves back from subpkg.
  emitMoved(worktree)
  await setup.waitForFrame((frame) => hasMovedTo(frame, worktree))

  await runCd("subpkg")
  await setup.waitFor(() => moves.length === 2)
  expect(moves[1]).toBe(subpkg)
  await setup.waitForFrame((frame) => hasMovedTo(frame, subpkg))

  await runCd("..")
  await setup.waitFor(() => moves.length === 3)
  expect(moves[2]).toBe(worktree)

  // `/cd /nonexistent` sends the resolved path and surfaces the server error toast.
  await runCd("/nonexistent")
  await setup.waitFor(() => moves.length === 4)
  expect(moves[3]).toBe("/nonexistent")
  const frame = await setup.waitForFrame((f) => f.includes("Failed to change directory"))
  expect(frame).toContain("Failed to change directory")
})
