import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { expect, spyOn, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import * as Open from "@opencode/util/open"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_user_link",
  title: "User link",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const url = "https://example.com/some/really/long/path/segment/that/keeps/going/and/going/index.html?query=value&other=1"
const messages = [
  { type: "user", id: "msg_link_a", text: `Read ${url}. Then reply`, time: { created: 1 } },
] as SessionMessageInfo[]

test("a wrapped URL in a user message opens in full from any row without the message dialog", async () => {
  // The app opens links in the system browser, which a test must not launch.
  using openSpy = spyOn(Open, "openUrl").mockResolvedValue(undefined as never)
  await using setup = await createAppFixture({
    width: 64,
    height: 30,
    config: { animations: false, session: { verbosity: "medium" }, sidebar: { inspector: "off" } },
    args: { sessionID: session.id },
    fetch: (request) => {
      if (request.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (request.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (request.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (request.pathname !== `/api/session/${session.id}/message`) return
      return json({ data: messages, cursor: {} })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Then reply"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  const rows = setup.captureCharFrame().split("\n")
  const head = rows.findIndex((row) => row.includes("https://example"))
  const tail = rows.findIndex((row) => row.includes("other=1"))
  expect(tail).toBeGreaterThan(head)
  const headX = rows[head]!.indexOf("https://example")
  const tailX = rows[tail]!.indexOf("other=1")
  expect(setup.renderer.getLinkAt(headX, head)).toBe(url)
  expect(setup.renderer.getLinkAt(tailX, tail)).toBe(url)
  // Punctuation after the URL is plain text.
  expect(setup.renderer.getLinkAt(tailX + "other=1".length, tail)).toBeNull()

  await setup.mockMouse.click(tailX, tail)
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(openSpy.mock.calls).toEqual([[url]])
  expect(setup.captureCharFrame()).not.toContain("Search actions")

  setup.renderer.clearSelection()
  await setup.mockMouse.click(rows[tail]!.indexOf("Then reply") + 2, tail)
  await setup.waitForFrame((frame) => frame.includes("Search actions"))
  expect(openSpy).toHaveBeenCalledTimes(1)
})

test("clicking a local PDF link in an assistant reply opens it with the system viewer", async () => {
  await using dir = await tmpdir()
  const pdf = path.join(dir.path, "report.pdf")
  await writeFile(pdf, "%PDF-1.4\n")
  using urlSpy = spyOn(Open, "openUrl").mockResolvedValue(undefined as never)
  using pathSpy = spyOn(Open, "openPath").mockResolvedValue(undefined as never)
  const assistantMessages = [
    {
      type: "assistant",
      id: "msg_pdf_a",
      agent: "build",
      model: { id: "m", providerID: "p" },
      time: { created: 1, completed: 2 },
      content: [{ type: "text", text: `[Open report PDF](${pdf}) for review.` }],
    },
  ] as SessionMessageInfo[]

  await using setup = await createAppFixture({
    width: 80,
    height: 24,
    local: true,
    config: { animations: false, session: { verbosity: "medium" }, sidebar: { inspector: "off" } },
    args: { sessionID: session.id },
    fetch: (request) => {
      if (request.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (request.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (request.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (request.pathname !== `/api/session/${session.id}/message`) return
      return json({ data: assistantMessages, cursor: {} })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Open report PDF"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  const rows = setup.captureCharFrame().split("\n")
  const row = rows.findIndex((line) => line.includes("Open report PDF"))
  const x = rows[row]!.indexOf("Open report PDF") + 2
  expect(setup.renderer.getLinkAt(x, row)).toBe(pdf)

  await setup.mockMouse.click(x, row)
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(pathSpy.mock.calls).toEqual([[pdf]])
  expect(urlSpy).not.toHaveBeenCalled()
  expect(setup.captureCharFrame()).not.toContain("Only http and https")
})

test("clicking a local PDF link on a remote server shows an error without opening locally", async () => {
  await using dir = await tmpdir()
  const pdf = path.join(dir.path, "report.pdf")
  await writeFile(pdf, "%PDF-1.4\n")
  using pathSpy = spyOn(Open, "openPath").mockResolvedValue(undefined as never)
  const assistantMessages = [
    {
      type: "assistant",
      id: "msg_pdf_remote",
      agent: "build",
      model: { id: "m", providerID: "p" },
      time: { created: 1, completed: 2 },
      content: [{ type: "text", text: `[Open report PDF](${pdf}) for review.` }],
    },
  ] as SessionMessageInfo[]

  await using setup = await createAppFixture({
    width: 80,
    height: 24,
    local: false,
    config: { animations: false, session: { verbosity: "medium" }, sidebar: { inspector: "off" } },
    args: { sessionID: session.id },
    fetch: (request) => {
      if (request.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (request.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (request.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
      if (request.pathname !== `/api/session/${session.id}/message`) return
      return json({ data: assistantMessages, cursor: {} })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Open report PDF"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  const rows = setup.captureCharFrame().split("\n")
  const row = rows.findIndex((line) => line.includes("Open report PDF"))
  const x = rows[row]!.indexOf("Open report PDF") + 2

  await setup.mockMouse.click(x, row)
  await setup.waitForFrame((frame) => frame.includes("remote server"))
  expect(pathSpy).not.toHaveBeenCalled()
})

test("clicking a relative file link resolves it against the session directory and opens it with openPath", async () => {
  await using dir = await tmpdir()
  const attachments = path.join(dir.path, "attachments")
  await mkdir(attachments, { recursive: true })
  const xml = path.join(attachments, "report.xml")
  await writeFile(xml, "<Report/>")
  using pathSpy = spyOn(Open, "openPath").mockResolvedValue(undefined as never)
  const localSession = { ...session, location: { directory: dir.path } }
  const assistantMessages = [
    {
      type: "assistant",
      id: "msg_xml_a",
      agent: "build",
      model: { id: "m", providerID: "p" },
      time: { created: 1, completed: 2 },
      content: [{ type: "text", text: "See [The Report XML](attachments/report.xml)." }],
    },
  ] as SessionMessageInfo[]

  await using setup = await createAppFixture({
    width: 80,
    height: 24,
    local: true,
    config: { animations: false, session: { verbosity: "medium" }, sidebar: { inspector: "off" } },
    args: { sessionID: localSession.id },
    fetch: (request) => {
      if (request.pathname === "/api/session") return json({ data: [localSession], cursor: {} })
      if (request.pathname === `/api/session/${localSession.id}`) return json({ data: localSession })
      if (request.pathname === `/api/session/${localSession.id}/inbox`) return json({ data: [] })
      if (request.pathname !== `/api/session/${localSession.id}/message`) return
      return json({ data: assistantMessages, cursor: {} })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("The Report XML"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  const rows = setup.captureCharFrame().split("\n")
  const row = rows.findIndex((line) => line.includes("The Report XML"))
  const x = rows[row]!.indexOf("The Report XML") + 2

  await setup.mockMouse.click(x, row)
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(pathSpy.mock.calls).toEqual([[xml]])
})

test("clicking a local image link in an assistant reply still opens Mi's built-in media viewer", async () => {
  await using dir = await tmpdir()
  const png = path.join(dir.path, "preview.png")
  // 1x1 transparent PNG
  await writeFile(
    png,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64",
    ),
  )
  using urlSpy = spyOn(Open, "openUrl").mockResolvedValue(undefined as never)
  using pathSpy = spyOn(Open, "openPath").mockResolvedValue(undefined as never)
  const localSession = { ...session, location: { directory: dir.path } }
  const assistantMessages = [
    {
      type: "assistant",
      id: "msg_png_a",
      agent: "build",
      model: { id: "m", providerID: "p" },
      time: { created: 1, completed: 2 },
      content: [{ type: "text", text: "Check [Preview Image](preview.png) here." }],
    },
  ] as SessionMessageInfo[]

  await using setup = await createAppFixture({
    width: 80,
    height: 24,
    local: true,
    config: { animations: false, session: { verbosity: "medium" }, sidebar: { inspector: "off" } },
    args: { sessionID: localSession.id },
    fetch: (request) => {
      if (request.pathname === "/api/session") return json({ data: [localSession], cursor: {} })
      if (request.pathname === `/api/session/${localSession.id}`) return json({ data: localSession })
      if (request.pathname === `/api/session/${localSession.id}/inbox`) return json({ data: [] })
      if (request.pathname !== `/api/session/${localSession.id}/message`) return
      return json({ data: assistantMessages, cursor: {} })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Preview Image"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  const rows = setup.captureCharFrame().split("\n")
  const row = rows.findIndex((line) => line.includes("Preview Image"))
  const x = rows[row]!.indexOf("Preview Image") + 2

  await setup.mockMouse.click(x, row)
  await setup.waitForFrame((frame) => frame.includes("preview.png"))
  expect(pathSpy).not.toHaveBeenCalled()
  expect(urlSpy).not.toHaveBeenCalled()
})
