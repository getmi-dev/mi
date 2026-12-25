import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import path from "node:path"
import { Writable } from "node:stream"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"
import { waitForHighlightedFrame } from "./fixture/frame"

test("startup refreshes all installed harnesses without opening the picker", async () => {
  const requests: unknown[] = []
  await using setup = await createAppFixture({
    fetch: async (url, request) => {
      if (url.pathname !== "/api/rpc/mi.harness/refresh") return
      requests.push(await request.json())
      return json({ output: { harnesses: [] } })
    },
  })
  await setup.ready
  for (let i = 0; i < 100 && !requests.length; i++) await Bun.sleep(20)
  expect(requests).toEqual([{ input: {} }])
})

test("SIGHUP clears title and disposes scoped resources once", async () => {
  await using state = await tmpdir()
  const output: string[] = []
  const setup = await createTestRenderer({
    width: 80,
    height: 24,
    bufferedOutput: "stdout",
    stdout: new Writable({
      write(chunk, _encoding, callback) {
        output.push(chunk.toString())
        callback()
      },
    }) as NodeJS.WriteStream,
  })
  await setup.renderer.setupTerminal()
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  const setTitle = setup.renderer.setTerminalTitle.bind(setup.renderer)
  setup.renderer.setTerminalTitle = (title) => {
    if (title === "Mi") started()
    setTitle(title)
  }
  const listeners = new Set(process.listeners("SIGHUP"))
  const events = createEventStream()
  const calls = createFetch(undefined, events)
  const server = Bun.serve({ port: 0, fetch: (request) => calls.fetch(request) })
  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        app: { name: "test", version: "test", channel: "test" },
        server: { endpoint: { url: server.url.toString() } },
        config: { get: async () => ({}), update: async () => ({}) },
        packages: { prepare: async () => ({ directory: "" }) },
        terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
        args: {},
        log: () => {},
      }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
    )
    await ready
    process.emit("SIGHUP")
    await task

    expect(setup.renderer.isDestroyed).toBe(true)
    expect(output.join("")).toContain("\x1b]0;\x07")
    expect(process.listeners("SIGHUP").every((listener) => listeners.has(listener))).toBe(true)
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    await setup.renderer.closed
    await server.stop()
  }
})

test("session lifecycle updates the terminal title and prints the epilogue after cleanup", async () => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 80, height: 24 })
  await setup.renderer.setupTerminal()
  let initialTitle!: () => void
  const initialTitleSet = new Promise<void>((resolve) => {
    initialTitle = resolve
  })
  let renamedTitle!: () => void
  const renamedTitleSet = new Promise<void>((resolve) => {
    renamedTitle = resolve
  })
  const setTitle = setup.renderer.setTerminalTitle.bind(setup.renderer)
  setup.renderer.setTerminalTitle = (title) => {
    if (title === "Mi | Demo session") initialTitle()
    if (title === "Mi | Renamed session") renamedTitle()
    setTitle(title)
  }
  const events = createEventStream()
  let promptRequests = 0
  const calls = createFetch((url) => {
    const session = {
      id: "dummy",
      title: "Demo session",
      projectID: "project",
      location: { directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, updated: 0 },
    }
    if (url.pathname === "/api/session")
      return json({
        data: [session],
        cursor: {},
      })
    if (url.pathname === "/api/session/dummy") return json({ data: session })
    if (url.pathname === "/api/session/dummy/message") return json({ data: [], cursor: {} })
    if (url.pathname === "/api/session/dummy/inbox") return json({ data: [] })
    if (url.pathname === "/api/session/dummy/permission") return json({ data: [] })
    if (url.pathname === "/api/session/dummy/prompt") {
      promptRequests++
      return json({ data: {} })
    }
  }, events)
  const server = Bun.serve({ port: 0, fetch: (request) => calls.fetch(request) })
  const originalWrite = process.stdout.write.bind(process.stdout)
  let stdout = ""
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk)
    return true
  }) as typeof process.stdout.write

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        app: { name: "test", version: "test", channel: "test" },
        server: { endpoint: { url: server.url.toString() } },
        config: { get: async () => ({}), update: async () => ({}) },
        packages: { prepare: async () => ({ directory: "" }) },
        terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
        args: { sessionID: "dummy" },
        log: () => {},
      }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
    )

    await initialTitleSet
    events.emit({
      id: "evt_renamed",
      created: 1,
      type: "session.renamed",
      durable: { aggregateID: "dummy", seq: 1, version: 1 },
      data: { sessionID: "dummy", title: "Renamed session" },
    })
    await renamedTitleSet
    setup.renderer.destroy()
    await task

    expect(stdout).toContain("Renamed session")
    expect(stdout).toContain("mi -s dummy")
    expect(promptRequests).toBe(0)
  } finally {
    process.stdout.write = originalWrite
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    await server.stop()
  }
})

test("session title generated while an untitled session is loading remains visible", async () => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 80, height: 24 })
  await setup.renderer.setupTerminal()
  const titles: string[] = []
  const setTitle = setup.renderer.setTerminalTitle.bind(setup.renderer)
  const generatedTitle = Promise.withResolvers<void>()
  setup.renderer.setTerminalTitle = (title) => {
    titles.push(title)
    if (title === "Mi | Generated title") generatedTitle.resolve()
    setTitle(title)
  }
  const sessionRequested = Promise.withResolvers<void>()
  const renameSyncRequested = Promise.withResolvers<void>()
  const releaseSession = Promise.withResolvers<void>()
  let sessionRequests = 0
  const session = {
    id: "dummy",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const events = createEventStream()
  const calls = createFetch(async (url) => {
    if (url.pathname === "/api/session") return json({ data: [], cursor: {} })
    if (url.pathname === "/api/session/dummy") {
      sessionRequests++
      sessionRequested.resolve()
      if (sessionRequests === 2) renameSyncRequested.resolve()
      await releaseSession.promise
      return json({ data: session })
    }
    if (url.pathname === "/api/session/dummy/message") return json({ data: [], cursor: {} })
    if (url.pathname === "/api/session/dummy/inbox") return json({ data: [] })
    if (url.pathname === "/api/session/dummy/permission") return json({ data: [] })
  }, events)
  const server = Bun.serve({ port: 0, fetch: (request) => calls.fetch(request) })

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        app: { name: "test", version: "test", channel: "test" },
        server: { endpoint: { url: server.url.toString() } },
        config: { get: async () => ({}), update: async () => ({}) },
        packages: { prepare: async () => ({ directory: "" }) },
        terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
        args: { sessionID: "dummy" },
        log: () => {},
      }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
    )

    await sessionRequested.promise
    events.emit({
      id: "evt_renamed",
      created: 1,
      type: "session.renamed",
      durable: { aggregateID: "dummy", seq: 1, version: 1 },
      data: { sessionID: "dummy", title: "Generated title" },
    })
    await Promise.race([
      renameSyncRequested.promise,
      Bun.sleep(2_000).then(() => {
        throw new Error("rename sync did not start")
      }),
    ])
    releaseSession.resolve()
    await Promise.race([
      generatedTitle.promise,
      Bun.sleep(2_000).then(() => {
        throw new Error("generated title was not shown")
      }),
    ])
    await Bun.sleep(20)

    const generated = titles.lastIndexOf("Mi | Generated title")
    expect(generated).toBeGreaterThan(-1)
    expect(titles.slice(generated + 1)).not.toContain("Mi")
    setup.renderer.destroy()
    await task
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    await server.stop()
  }
})

test("vertical session tabs switch to horizontal below readable content width", async () => {
  await using state = await tmpdir()
  await Bun.write(path.join(state.path, "test", "tui", "layout.json"), JSON.stringify({ verticalTabsWidth: 42 }))
  const session = {
    id: "ses_resize",
    title: "Resize fixture",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  await using setup = await createAppFixture({
    width: 120,
    state: state.path,
    style: { sidebar: "auto" },
    config: {
      animations: false,
      tabs: { mode: "on", layout: "vertical", indicators: "status" },
    },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/ses_resize\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      return undefined
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.split("\n")[2].slice(0, 42).includes(session.title))

  setup.resize(100, 30)
  await setup.waitForFrame((frame) => frame.split("\n")[0].includes(session.title))
  expect(setup.captureCharFrame()).not.toContain("⌕")
  setup.resize(120, 30)
  await setup.waitForFrame((frame) => frame.split("\n")[2].slice(0, 42).includes(session.title))
})

test("narrow vertical session tabs collapse to a compact rail with the terminal", async () => {
  await using state = await tmpdir()
  await Bun.write(path.join(state.path, "test", "tui", "layout.json"), JSON.stringify({ verticalTabsWidth: 5 }))
  const session = {
    id: "ses_resize",
    title: "Resize fixture",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  await using setup = await createAppFixture({
    width: 80,
    state: state.path,
    style: { sidebar: "auto" },
    config: {
      animations: false,
      tabs: { mode: "on", layout: "vertical", indicators: "status" },
    },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/ses_resize\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      return undefined
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.split("\n")[1].slice(0, 10).trim() === "⌕")

  setup.resize(68, 30)
  await setup.waitForFrame((frame) => frame.split("\n")[0].includes(session.title))
  expect(setup.captureCharFrame()).not.toContain("⌕")
  setup.resize(80, 30)
  await setup.waitForFrame((frame) => frame.split("\n")[1].slice(0, 10).trim() === "⌕")
})

test("empty /rename opens the rename dialog instead of sending an empty title", async () => {
  await using state = await tmpdir()
  const bodies: unknown[] = []
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const session = {
    id: "ses_rename",
    title: "Compiler cleanup",
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: "provider", id: "model" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  await using setup = await createAppFixture({
    width: 110,
    height: 20,
    state: state.path,
    style: { sidebar: "auto" },
    config: { tabs: { mode: "on", layout: "vertical" } },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (url.pathname === "/api/session") return json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/ses_rename" && request.method === "PATCH") {
        bodies.push(await request.json())
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/session/ses_rename") return json({ data: session })
      if (/^\/api\/session\/ses_rename\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      return undefined
    },
  })

  await setup.waitForFrame((frame) => frame.includes(session.title) && frame.includes("Build · Model · Provider"))
  await setup.mockInput.typeText("/rename")
  setup.mockInput.pressEscape()
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Rename session"))
  expect(bodies).toEqual([])
  await setup.mockInput.typeText(" 2")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => bodies.length === 1)
  expect(bodies[0]).toEqual({ title: "Compiler cleanup 2" })
})

test("a finished compaction summary shows a last line that streaming would hold back", async () => {
  await using state = await tmpdir()
  const session = {
    id: "ses_compaction",
    title: "Compaction fixture",
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 2 },
  }
  await using setup = await createAppFixture({
    state: state.path,
    style: { sidebar: "hide" },
    config: { animations: false, tabs: { mode: "off" } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [
            {
              id: "msg_compaction",
              type: "compaction",
              time: { created: 1 },
              status: "completed",
              reason: "manual",
              // A streaming document holds a last line that may still become a table's header.
              summary: "SUMMARY_START\n\n| SUMMARY | END |",
            },
          ],
          cursor: {},
        })
      if (
        url.pathname === `/api/session/${session.id}/inbox` ||
        url.pathname === `/api/session/${session.id}/permission`
      )
        return json({ data: [] })
      return undefined
    },
  })
  await setup.waitForFrame((frame) => frame.includes("SUMMARY_START"))
  await setup.waitForFrame((frame) => frame.includes("SUMMARY | END"))
})

// Thinking "show" draws the thought as its own part; "hide" draws it in a thought group, opened with a click.
test.each(["show", "hide"] as const)(
  "a finished thought shows a last line that streaming would hold back (thinking %s)",
  async (thinking) => {
    await using state = await tmpdir()
    const session = {
      id: "ses_thought",
      title: "Thought fixture",
      projectID: "project",
      location: { directory },
      agent: "build",
      model: { providerID: "fixture", id: "model" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 1, updated: 2 },
    }
    await using setup = await createAppFixture({
      state: state.path,
      style: { sidebar: "hide" },
      config: {
        animations: false,
        tabs: { mode: "off" },
        session: { verbosity: "medium", thinking },
      },
      args: { sessionID: session.id },
      fetch: (url) => {
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (url.pathname === `/api/session/${session.id}/message`)
          return json({
            data: [
              {
                id: "msg_thought",
                type: "assistant",
                agent: session.agent,
                model: session.model,
                finish: "stop",
                time: { created: 2, completed: 4 },
                content: [
                  {
                    type: "reasoning",
                    // A streaming document holds a last line that may still become a table's header.
                    text: "**Planning**\n\nTHOUGHT_START\n\n| THOUGHT | END |",
                    time: { created: 2, completed: 3 },
                  },
                  { type: "text", text: "Answer text" },
                ],
              },
              { id: "msg_ask", type: "user", text: "Ask", time: { created: 1 } },
            ],
            cursor: {},
          })
        if (
          url.pathname === `/api/session/${session.id}/inbox` ||
          url.pathname === `/api/session/${session.id}/permission`
        )
          return json({ data: [] })
        return undefined
      },
    })
    await setup.waitForFrame((frame) => frame.includes("Answer text"))
    if (thinking === "hide") {
      const row = setup.captureCharFrame().split("\n").findIndex((line) => line.includes("+ Thought"))
      await setup.mockMouse.click(6, row)
    }
    await setup.waitForFrame((frame) => frame.includes("THOUGHT_START"))
    await setup.waitForFrame((frame) => frame.includes("THOUGHT | END"))
  },
)

test("keeps assistant footer metrics current after prepend, refresh, and revert", async () => {
  await using state = await tmpdir()
  const session = {
    id: "ses_footer",
    title: "Footer fixture",
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 100, updated: 5000 },
  }
  let refresh = false
  await using setup = await createAppFixture({
    width: 100,
    height: 40,
    state: state.path,
    style: { sidebar: "hide" },
    config: { animations: false, tabs: { mode: "off" }, session: { tps: true } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) {
        if (url.searchParams.get("cursor") === "older")
          return json({
            data: [
              {
                id: "msg_0001",
                type: "system",
                text: "Earlier instructions",
                description: "Prepended instructions",
                time: { created: 200 },
              },
              { id: "msg_0000", type: "user", text: "Prepended input", time: { created: 100 } },
            ],
            cursor: {},
          })
        return json({
          data: [
            ...(refresh
              ? [
                  {
                    id: "msg_0005",
                    type: "assistant",
                    agent: session.agent,
                    model: session.model,
                    time: { created: 7000, streamed: 8000, completed: 9000 },
                    finish: "stop",
                    cost: 0,
                    tokens: { ...session.tokens, output: 50 },
                    content: [{ type: "text", text: "Later answer" }],
                  },
                  { id: "msg_0004", type: "user", text: "Later input", time: { created: 6000 } },
                ]
              : []),
            {
              id: "msg_0003",
              type: "assistant",
              agent: session.agent,
              model: session.model,
              time: { created: 2000, firstToken: 2500, streamed: 3000, completed: 5000 },
              finish: "stop",
              cost: 0,
              tokens: { ...session.tokens, output: 20 },
              content: [{ type: "text", text: "Original answer" }],
            },
            { id: "msg_0002", type: "user", text: "Current input", time: { created: 1000 } },
          ],
          cursor: { next: "older" },
        })
      }
      if (
        url.pathname === `/api/session/${session.id}/inbox` ||
        url.pathname === `/api/session/${session.id}/permission`
      )
        return json({ data: [] })
      return undefined
    },
  })

  const initial = await waitForHighlightedFrame(
    setup,
    (frame) => frame.includes("Original answer") && frame.includes("40.0 tok/s"),
  )
  expect(initial).toContain("Current input")
  expect(initial).toContain("4.0s \u00b7 40.0 tok/s")
  expect(initial).not.toContain("ttft")
  expect(initial).not.toContain("Prepended input")

  setup.mockInput.pressKey("g", { ctrl: true })
  const prepended = await waitForHighlightedFrame(
    setup,
    (frame) =>
      frame.includes("Prepended input") &&
      frame.includes("Prepended instructions") &&
      frame.includes("Original answer") &&
      frame.includes("40.0 tok/s") &&
      !frame.includes("Loading session history…"),
  )
  expect(prepended).toContain("Current input")
  expect(prepended).toContain("Original answer")
  expect(prepended).toContain("4.0s \u00b7 40.0 tok/s")

  // Refresh the latest page: it brings a later turn and keeps the prepended history.
  refresh = true
  setup.events.disconnect()
  const refreshed = await waitForHighlightedFrame(
    setup,
    (frame) => frame.includes("Later input") && frame.includes("Later answer"),
    { maxPasses: 120 },
  )
  expect(refreshed).toContain("Prepended input")
  expect(refreshed).toContain("Prepended instructions")
  expect(refreshed).toContain("Current input")
  expect(refreshed).toContain("Original answer")
  expect(refreshed).toContain("4.0s \u00b7 40.0 tok/s")
  expect(refreshed).toContain("3.0s \u00b7 50.0 tok/s")

  setup.events.emit({
    id: "evt_footer_reverted",
    created: 10000,
    type: "session.revert.committed",
    durable: { aggregateID: session.id, seq: 1, version: 1 },
    data: { sessionID: session.id, to: "msg_0004" },
  })
  const reverted = await waitForHighlightedFrame(
    setup,
    (frame) => frame.includes("Original answer") && !frame.includes("Later input") && !frame.includes("Later answer"),
  )
  expect(reverted).toContain("Current input")
  expect(reverted).toContain("4.0s \u00b7 40.0 tok/s")
  expect(reverted).not.toContain("50.0 tok/s")
})

test("session startup prompt is submitted exactly once", async () => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 80, height: 24 })
  await setup.renderer.setupTerminal()
  const events = createEventStream()
  const cwd = process.cwd()
  const location = { directory: cwd, project: { id: "project", directory: cwd } }
  const session = {
    id: "dummy",
    title: "Demo session",
    projectID: "project",
    location: { directory: cwd },
    agent: "build",
    model: { providerID: "provider", id: "model" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const bodies: unknown[] = []
  const promptSubmitted = Promise.withResolvers<void>()
  const calls = createFetch(async (url, request) => {
    if (url.pathname === "/api/location") return json(location)
    if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
    if (url.pathname === "/api/session/dummy") return json({ data: session })
    if (url.pathname === "/api/session/dummy/message") return json({ data: [], cursor: {} })
    if (url.pathname === "/api/session/dummy/inbox") return json({ data: [] })
    if (url.pathname === "/api/session/dummy/permission") return json({ data: [] })
    if (url.pathname === "/api/agent")
      return json({
        location,
        data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }],
      })
    if (url.pathname === "/api/model")
      return json({
        location,
        data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }],
      })
    if (url.pathname === "/api/session/dummy/prompt") {
      bodies.push(await request.json())
      promptSubmitted.resolve()
      return json({ data: {} })
    }
  }, events)
  const server = Bun.serve({ port: 0, fetch: (request) => calls.fetch(request) })

  try {
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        app: { name: "test", version: "test", channel: "test" },
        server: { endpoint: { url: server.url.toString() } },
        config: { get: async () => ({}), update: async () => ({}) },
        packages: { prepare: async () => ({ directory: "" }) },
        terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: () => {} }),
        args: { sessionID: "dummy", prompt: "RESUME_READY" },
        log: () => {},
      }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
    )

    await Promise.race([
      promptSubmitted.promise,
      Bun.sleep(2000).then(() => {
        throw new Error("startup prompt was not submitted")
      }),
    ])
    await Bun.sleep(20)
    setup.renderer.destroy()
    await task

    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toMatchObject({ text: "RESUME_READY" })
  } finally {
    if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    await server.stop()
  }
})

test("home startup prompt is submitted exactly once", async () => {
  await using state = await tmpdir()
  const cwd = process.cwd()
  const location = { directory: cwd, project: { id: "project", directory: cwd, canonical: cwd } }
  const bodies: unknown[] = []
  const submitted = Promise.withResolvers<void>()
  let session: unknown
  await using setup = await createAppFixture({
    state: state.path,
    args: { prompt: "HOME_READY" },
    config: { animations: false, tabs: { mode: "off" } },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/fs/list") return json({ location, data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (url.pathname === "/api/session" && request.method === "POST") {
        const input: unknown = await request.json()
        if (typeof input !== "object" || input === null) throw new Error("Expected a session input")
        session = {
          ...input,
          projectID: "project",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        }
        return json({ data: session })
      }
      if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
        bodies.push(await request.json())
        submitted.resolve()
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (session && /^\/api\/session\/[^/]+$/.test(url.pathname)) return json({ data: session })
      return undefined
    },
  })

  await setup.ready
  await Promise.race([
    submitted.promise,
    Bun.sleep(2000).then(() => {
      throw new Error("startup prompt was not submitted")
    }),
  ])
  await Bun.sleep(20)
  expect(bodies).toHaveLength(1)
  expect(bodies[0]).toMatchObject({ text: "HOME_READY" })
})

test.each([false, true])("uses the resolved launch directory for new prompts (fallback: %s)", async (fallback) => {
  await using state = await tmpdir()
  const target = fallback ? directory : process.cwd()
  const location = { directory: target, project: { id: "project", directory: target, canonical: target } }
  const requests: URL[] = []
  const created = Promise.withResolvers<unknown>()
  const submitted = Promise.withResolvers<unknown>()
  let session: unknown
  await using setup = await createAppFixture({
    state: state.path,
    config: { animations: false, tabs: { mode: "off" }, keybinds: { "session.new": "f6" } },
    fetch: async (url, request) => {
      requests.push(url)
      if (url.searchParams.has("location[directory]") && url.searchParams.get("location[directory]") !== target)
        return json({ message: "Directory does not exist on the server" }, { status: 500 })
      if (url.pathname === "/api/fs/list") return json({ location, data: [] })
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "provider", name: "Remote Model", variants: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (url.pathname === "/api/session" && request.method === "POST") {
        const input: unknown = await request.json()
        if (typeof input !== "object" || input === null) throw new Error("Expected a session input")
        created.resolve(input)
        session = {
          ...input,
          projectID: "project",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        }
        return json({ data: session })
      }
      if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
        submitted.resolve(await request.json())
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (session && /^\/api\/session\/[^/]+$/.test(url.pathname)) return json({ data: session })
      return undefined
    },
  })

  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Build · Remote Model · Provider"))
  setup.mockInput.pressKey("F6")
  await setup.renderOnce()
  await setup.mockInput.typeText("REMOTE_READY")
  await setup.waitForFrame((frame) => frame.includes("REMOTE_READY"))
  setup.mockInput.pressEnter()
  expect(
    await Promise.race([
      submitted.promise,
      Bun.sleep(2_000).then(() => {
        throw new Error("prompt was not submitted in the resolved server directory")
      }),
    ]),
  ).toMatchObject({ text: "REMOTE_READY" })
  expect(await created.promise).toMatchObject({ location: { directory: target } })
  expect(requests[0]?.pathname).toBe("/api/fs/list")
  expect(requests[0]?.searchParams.get("location[directory]")).toBe(process.cwd())
  expect(
    requests.filter((url) => url.pathname === "/api/location" && !url.searchParams.has("location[directory]")),
  ).toHaveLength(fallback ? 1 : 0)
  expect(
    requests
      .slice(1)
      .filter((url) => url.searchParams.has("location[directory]"))
      .every((url) => url.searchParams.get("location[directory]") === target),
  ).toBe(true)
})

test("completed user shell output replaces a partial live read when the final read fails", async () => {
  await using state = await tmpdir()
  const session = {
    id: "ses_shell_output",
    title: "Shell output fixture",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const shell = {
    id: "sh_output",
    command: "echo shell-output-fixture",
    status: "running" as const,
    cwd: directory,
    shell: "/bin/sh",
    file: `${directory}/shell.out`,
    metadata: { sessionID: session.id, background: true },
    time: { started: 1 },
  }
  const partial = "first live output\n"
  const completed = `${partial}last persisted output\n`
  let finished = false
  let failedReads = 0
  await using setup = await createAppFixture({
    state: state.path,
    style: { sidebar: "hide" },
    config: { animations: false, tabs: { mode: "off" } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [
            {
              id: "msg_shell_output",
              type: "shell",
              shellID: shell.id,
              command: shell.command,
              status: "running",
              metadata: { background: true },
              time: { created: 1 },
            },
          ],
          cursor: {},
        })
      if (
        url.pathname === `/api/session/${session.id}/inbox` ||
        url.pathname === `/api/session/${session.id}/permission`
      )
        return json({ data: [] })
      if (url.pathname === "/api/shell") return json({ location: { directory }, data: finished ? [] : [shell] })
      if (url.pathname === `/api/shell/${shell.id}/output`) {
        if (finished) {
          failedReads++
          return json({ message: "Shell output unavailable" }, { status: 404 })
        }
        return json({
          location: { directory },
          data: {
            output: partial.slice(Number(url.searchParams.get("cursor") ?? 0)),
            cursor: partial.length,
            size: partial.length,
            truncated: false,
          },
        })
      }
      return undefined
    },
  })

  const running = await setup.waitForFrame((frame) => frame.includes(partial.trim()))
  expect(running).toContain(shell.command)
  expect(running).not.toContain("Background")

  finished = true
  setup.events.emit({
    id: "evt_shell_exited",
    created: 2,
    type: "shell.exited",
    location: { directory },
    data: { id: shell.id, status: "exited", exit: 0 },
  })
  await setup.waitFor(() => failedReads > 0)
  setup.events.emit({
    id: "evt_shell_ended",
    created: 3,
    type: "session.shell.ended",
    durable: { aggregateID: session.id, seq: 1, version: 1 },
    data: {
      sessionID: session.id,
      shell: { ...shell, status: "exited", exit: 0, time: { started: 1, completed: 2 } },
      output: { output: completed, cursor: completed.length, size: completed.length, truncated: false },
    },
  })
  const terminal = await setup.waitForFrame((frame) => frame.includes("last persisted output"))
  expect(terminal).toContain(partial.trim())
  expect(terminal).toContain(`$ ${shell.command}`)
  expect(terminal).not.toContain("Background")
})

test("new session inherits the active session model", async () => {
  const cwd = process.cwd()
  const location = { directory: cwd, project: { id: "project", directory: cwd } }
  const session = {
    id: "dummy",
    title: "Demo session",
    projectID: "project",
    location: { directory: cwd },
    agent: "build",
    model: { providerID: "provider", id: "session-model" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  await using setup = await createAppFixture({
    width: 80,
    height: 24,
    args: { sessionID: "dummy" },
    fetch: (url) => {
      if (url.pathname === "/api/fs/list") return json({ location, data: [] })
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/dummy") return json({ data: session })
      if (url.pathname === "/api/session/dummy/message") return json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/dummy/inbox") return json({ data: [] })
      if (url.pathname === "/api/session/dummy/permission") return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { id: "home-model", providerID: "provider", name: "Home Model", variants: [] },
            { id: "session-model", providerID: "provider", name: "Session Model", variants: [] },
          ],
        })
    },
  })

  await setup.waitForFrame((frame) => frame.includes("Session Model"))
  await setup.mockInput.typeText("/new")
  setup.mockInput.pressEnter()
  await Bun.sleep(50)
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).toContain("Session Model")
})

test("keeps the prompt display stable while a new location catalog loads", async () => {
  const source = process.cwd()
  const target = path.join(path.parse(source).root, "opencode-target")
  const locationCatalog = Promise.withResolvers<void>()
  const catalog = Promise.withResolvers<void>()
  const providerCatalog = Promise.withResolvers<void>()
  const locationRequested = Promise.withResolvers<void>()
  const modelRequested = Promise.withResolvers<void>()
  await using setup = await createAppFixture({
    fetch: async (url) => {
      const requestedDirectory = url.searchParams.get("location[directory]") ?? source
      const location = {
        directory: requestedDirectory,
        project: {
          id: requestedDirectory === target ? "target" : "source",
          directory: requestedDirectory,
          canonical: requestedDirectory,
        },
      }
      if (url.pathname === "/api/location") {
        if (requestedDirectory === target) {
          locationRequested.resolve()
          await locationCatalog.promise
        }
        return json(location)
      }
      if (url.pathname === "/api/agent") {
        if (requestedDirectory === target) await catalog.promise
        return json({
          location,
          data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }],
        })
      }
      if (url.pathname === "/api/provider") {
        if (requestedDirectory === target) await providerCatalog.promise
        return json({ location, data: [{ id: "provider", name: "Provider" }] })
      }
      if (url.pathname === "/api/model") {
        if (requestedDirectory === target) {
          modelRequested.resolve()
          await catalog.promise
        }
        return json({
          location,
          data: [
            {
              id: requestedDirectory === target ? "target-model" : "source-model",
              providerID: "provider",
              name: requestedDirectory === target ? "Target Model" : "Source Model",
              variants: [],
            },
          ],
        })
      }
      return undefined
    },
  })

  try {
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Build · Source Model · Provider"))
    const agentSpan = () =>
      setup
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .find((span) => span.text.trim() === "Build")
    const sourceAgentColor = agentSpan()?.fg.toInts()
    expect(sourceAgentColor).toBeDefined()
    await setup.mockInput.typeText(`/cd ${target}`)
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain(`/cd ${target}`)
    setup.mockInput.pressEscape()
    setup.mockInput.pressEnter()
    await Promise.race([
      locationRequested.promise,
      Bun.sleep(2_000).then(() => {
        throw new Error("target location was not requested")
      }),
    ])
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain(target)

    locationCatalog.resolve()
    await Promise.race([
      modelRequested.promise,
      Bun.sleep(2_000).then(() => {
        throw new Error("target model catalog was not requested")
      }),
    ])
    await setup.renderOnce()

    expect(setup.captureCharFrame()).toContain("Build · Source Model · Provider")
    expect(agentSpan()?.fg.toInts()).toEqual(sourceAgentColor)

    catalog.resolve()
    const resolved = await setup.waitForFrame((frame) => frame.includes("Build · Target Model · provider"))
    expect(resolved).not.toContain("Source Model")

    providerCatalog.resolve()
    await setup.waitForFrame((frame) => frame.includes("Build · Target Model · Provider"))
  } finally {
    locationCatalog.resolve()
    catalog.resolve()
    providerCatalog.resolve()
  }
})

test("configured app binding opens settings", async () => {
  await using setup = await createAppFixture({
    config: { animations: false, keybinds: { "app.settings": "f6" } },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))

  setup.mockInput.pressKey("F6")
  const settings = await setup.waitForFrame((frame) => frame.includes("Search settings"))
  expect(settings).toContain("Color mode")
  expect(settings).toContain("Animations")
})

test("ctrl+c dismisses autocomplete and shell mode before exiting", async () => {
  await using setup = await createAppFixture()
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  await setup.mockInput.typeText("/theme")
  await setup.waitForFrame((frame) => frame.includes("Switch theme"))

  setup.mockInput.pressKey("c", { ctrl: true })
  await setup.waitForFrame((frame) => !frame.includes("Switch theme"))
  expect(setup.renderer.isDestroyed).toBe(false)

  await setup.mockInput.typeText("!")
  await setup.waitForFrame((frame) => frame.includes("Shell"))
  setup.mockInput.pressKey("c", { ctrl: true })
  await setup.waitForFrame((frame) => !frame.includes("Shell"))
  expect(setup.renderer.isDestroyed).toBe(false)
})

test.skipIf(process.platform === "win32").each(["manual", "select"] as const)(
  "selection copy respects %s mode in the prompt",
  async (copy) => {
    await using state = await tmpdir()
    const setup = await createTestRenderer({ width: 100, height: 30, kittyKeyboard: true })
    await setup.renderer.setupTerminal()
    setup.renderer.start()
    const ready = Promise.withResolvers<void>()
    const session = {
      id: "dummy",
      title: "Selection fixture",
      projectID: "project",
      location: { directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, updated: 0 },
    }
    const calls = createFetch((url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/dummy") return json({ data: session })
      if (url.pathname === "/api/session/dummy/message") return json({ data: [], cursor: {} })
      if (url.pathname === "/api/session/dummy/inbox") return json({ data: [] })
      if (url.pathname === "/api/session/dummy/permission") return json({ data: [] })
      return undefined
    }, createEventStream())
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        return calls.fetch(request)
      },
    })

    try {
      const { run } = await import("../src/app")
      const task = Effect.runPromise(
        run({
          app: { name: "test", version: "test", channel: "test" },
          server: { endpoint: { url: server.url.toString() } },
          config: {
            get: async () => ({
              animations: false,
              terminal: { copy },
            }),
            update: async () => ({}),
          },
          packages: { prepare: async () => ({ directory: "" }) },
          args: { sessionID: session.id },
          terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
          log: () => {},
        }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
      )

      await ready.promise
      await setup.waitForFrame((frame) => frame.includes("commands"))
      await setup.mockInput.typeText("selection audit draft")
      setup.mockInput.pressKey("a", { ctrl: true, shift: true })
      expect(setup.renderer.getSelection()?.getSelectedText()).toBe("selection audit draft")

      setup.mockInput.pressEscape()
      expect(setup.renderer.hasSelection).toBeFalse()
      expect(setup.renderer.currentFocusedEditor?.plainText).toBe("selection audit draft")

      setup.mockInput.pressKey("c", { ctrl: true })
      await setup.waitForFrame((frame) => !frame.includes("selection audit draft"))
      expect(setup.renderer.currentFocusedEditor?.plainText).toBe("")
      expect(setup.renderer.hasSelection).toBeFalse()
      expect(setup.renderer.isDestroyed).toBeFalse()

      setup.renderer.destroy()
      await task
    } finally {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      await server.stop()
    }
  },
)

test.each([100])("execution failure keeps the empty session composer and draft usable at width %s", async (width) => {
  await using state = await tmpdir()
  const session = {
    id: "ses_failure",
    projectID: "proj_test",
    location: { directory },
    title: "Failure fixture",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  }
  await using setup = await createAppFixture({
    width,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, tabs: { mode: "off" } },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [], cursor: {} })
      if ([`/api/session/${session.id}/inbox`, `/api/session/${session.id}/permission`].includes(url.pathname))
        return json({ data: [] })
      return undefined
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  setup.mockInput.pressKey("u", { ctrl: true })
  await setup.mockInput.typeText("Keep this draft")
  await setup.waitForFrame((frame) => frame.includes("Keep this draft"))
  setup.events.emit({
    id: "evt_execution_failed",
    created: 2,
    type: "session.execution.failed",
    durable: { aggregateID: session.id, seq: 1, version: 1 },
    data: {
      sessionID: session.id,
      error: { type: "unknown", message: 'Plugin "broken-skills" failed during skill.transform.' },
    },
  })
  await setup.waitForFrame((frame) => frame.includes("Session failed"))
  expect(setup.captureCharFrame()).toContain("broken-skills")
  expect(setup.captureCharFrame()).toContain("skill.transform")
  expect(setup.captureCharFrame()).toContain("Keep this draft")
  expect(setup.captureCharFrame()).not.toContain("Select directory")
  await setup.mockInput.typeText(" intact")
  await setup.waitForFrame((frame) => frame.includes("Keep this draft intact"))
})

test("server plugin failures share one notice and use source names before an ID is known", async () => {
  await using state = await tmpdir()
  await using setup = await createAppFixture({
    state: state.path,
    fetch: (url) =>
      url.pathname === "/api/plugin"
        ? json({
            location: { directory, project: { id: "proj_test", directory, canonical: directory } },
            data: [
              {
                source: { type: "package", target: "missing-package" },
                features: {},
                state: { status: "failed", error: "Package missing" },
              },
              {
                source: { type: "local", path: "/fixture/broken.ts" },
                features: {},
                state: { status: "failed", error: "Invalid plugin" },
              },
            ],
          })
        : undefined,
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("2 plugins failed"))
  expect(setup.captureCharFrame()).toContain("missing-package")
  expect(setup.captureCharFrame()).toContain("/fixture/broken.ts")
})

test.each([100])(
  "retry countdown updates and clears with the retry lifecycle at width %s",
  async (width) => {
    await using state = await tmpdir()
    const session = {
      id: "ses_countdown",
      projectID: "proj_test",
      location: { directory },
      title: "Retry countdown",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 1, updated: 1 },
    }
    const model = { id: "model", providerID: "provider" }
    const error = { type: "provider.transport" as const, message: "Provider unavailable" }
    await using setup = await createAppFixture({
      width,
      state: state.path,
      args: { sessionID: session.id },
      config: { animations: false, tabs: { mode: "off" } },
      fetch: (url) => {
        if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
        if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
        if (url.pathname === `/api/session/${session.id}/message`)
          return json({
            data: [
              {
                id: "msg_countdown",
                type: "assistant",
                agent: "build",
                model,
                content: [],
                error,
                retry: { attempt: 2, at: Date.now() + 600, error },
                time: { created: 1 },
              },
            ],
            cursor: {},
          })
        if ([`/api/session/${session.id}/inbox`, `/api/session/${session.id}/permission`].includes(url.pathname))
          return json({ data: [] })
        return undefined
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => frame.includes("Retrying in 1s"))
    expect(setup.captureCharFrame()).toContain("attempt 2")
    expect(setup.captureCharFrame()).toContain("Provider unavailable")
    expect(setup.captureCharFrame()).not.toContain("Error:")
    await setup.waitForFrame((frame) => frame.includes("Retry due"), { maxPasses: 200 })
    expect(setup.captureCharFrame()).not.toContain("in 0s")

    setup.events.emit({
      id: "evt_countdown_rescheduled",
      created: 2,
      type: "session.retry.scheduled",
      durable: { aggregateID: session.id, seq: 1, version: 1 },
      data: { sessionID: session.id, assistantMessageID: "msg_countdown", attempt: 3, at: Date.now() + 10_500, error },
    })
    await setup.waitForFrame((frame) => frame.includes("Retrying in 11s") && frame.includes("attempt 3"))
    setup.events.emit({
      id: "evt_countdown_started",
      created: 3,
      type: "session.step.started",
      durable: { aggregateID: session.id, seq: 2, version: 1 },
      data: { sessionID: session.id, assistantMessageID: "msg_countdown", agent: "build", model, started: 3 },
    })
    await setup.waitForFrame((frame) => !frame.includes("Retrying") && !frame.includes("Retry due"))

    setup.events.emit({
      id: "evt_countdown_expired",
      created: 4,
      type: "session.retry.scheduled",
      durable: { aggregateID: session.id, seq: 3, version: 1 },
      data: { sessionID: session.id, assistantMessageID: "msg_countdown", attempt: 4, at: Date.now() - 1_000, error },
    })
    await setup.waitForFrame((frame) => frame.includes("Retry due") && frame.includes("attempt 4"))
    expect(setup.captureCharFrame()).not.toContain("in -")
    setup.events.emit({
      id: "evt_countdown_interrupted",
      created: 5,
      type: "session.execution.interrupted",
      durable: { aggregateID: session.id, seq: 4, version: 1 },
      data: { sessionID: session.id, reason: "shutdown" },
    })
    await setup.waitForFrame((frame) => !frame.includes("Retrying") && !frame.includes("Retry due"))
  },
  15_000,
)
