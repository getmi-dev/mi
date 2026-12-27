/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal } from "solid-js"
import { PromptFooter } from "../../src/feature-plugins/prompt/footer"

test("prompt footer can hide details", async () => {
  const color = RGBA.fromInts(200, 200, 200)
  const context = {
    location: { directory: "/workspace" },
    theme: {
      text: {
        base: color,
        muted: color,
      },
    },
    keymap: {
      shortcuts: (id: string) => {
        if (id === "command.palette.show") return ["ctrl+p"]
        if (id === "mode.cycle") return ["shift+tab"]
        return []
      },
    },
    client: { rpc: () => ({ get: () => Promise.resolve(null), events: { on: () => () => {} } }) },
    data: {
      on: () => () => {},
      session: {
        family: () => ["session"],
        status: () => "running",
        get: () => ({ id: "session", location: { directory: "/workspace" } }),
        cost: () => 1,
        message: {
          list: () => [
            {
              id: "message",
              type: "assistant",
              model: { providerID: "provider", id: "model" },
              tokens: { input: 1_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          ],
        },
      },
      job: { list: () => [] },
      shell: { list: () => [] },
      location: {
        model: { list: () => [{ providerID: "provider", id: "model", limit: { context: 10_000 } }] },
      },
    },
  } as unknown as Context
  const [showDetails, setShowDetails] = createSignal(true)
  const [sessionID, setSessionID] = createSignal<string | undefined>("session")
  const app = await testRender(
    () => (
      <box width="100%" flexDirection="row" justifyContent="space-between" gap={2}>
        <PromptFooter context={context} sessionID={sessionID()} mode="normal" showDetails={showDetails()} />
      </box>
    ),
    {
      width: 80,
      height: 1,
    },
  )

  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("1.0K (10%) · $1.00")
    expect(app.captureCharFrame()).toContain("ctrl+p commands")

    setShowDetails(false)
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).not.toContain("1.0K (10%)")
    expect(frame).not.toContain("$1.00")
    expect(frame).not.toContain("ctrl+p commands")

    setSessionID(undefined)
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("shift+tab plan")
  } finally {
    app.renderer.destroy()
  }
})

test("prompt footer can hide shortcut hints", async () => {
  const color = RGBA.fromInts(200, 200, 200)
  const context = {
    location: { directory: "/workspace" },
    theme: { text: { base: color, muted: color } },
    keymap: {
      shortcuts: (id: string) => {
        if (id === "command.palette.show") return ["ctrl+p"]
        if (id === "mode.cycle") return ["shift+tab"]
        return []
      },
    },
    client: { rpc: () => ({ get: () => Promise.resolve(null), events: { on: () => () => {} } }) },
    data: {
      on: () => () => {},
      session: {
        family: () => ["session"],
        status: () => "idle",
        get: () => ({ id: "session", location: { directory: "/workspace" } }),
        cost: () => 0,
        message: { list: () => [] },
      },
      job: { list: () => [] },
      shell: { list: () => [] },
      location: { model: { list: () => [] } },
    },
  } as unknown as Context
  const [hints, setHints] = createSignal(true)
  const [agent, setAgent] = createSignal("build")
  const app = await testRender(
    () => (
      <box width="100%" flexDirection="row" justifyContent="space-between" gap={2}>
        <PromptFooter
          context={context}
          sessionID="session"
          mode="normal"
          showDetails={true}
          hints={hints()}
          agent={agent()}
        />
      </box>
    ),
    { width: 80, height: 1 },
  )

  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("shift+tab plan")
    expect(app.captureCharFrame()).toContain("ctrl+p commands")

    setAgent("plan")
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("shift+tab build")
    expect(app.captureCharFrame()).not.toContain("shift+tab plan")

    setHints(false)
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("shift+tab build")
    expect(app.captureCharFrame()).not.toContain("ctrl+p commands")
  } finally {
    app.renderer.destroy()
  }
})

test("prompt footer shows running subagents with the picker shortcut", async () => {
  const color = RGBA.fromInts(200, 200, 200)
  const dispatched: Array<[string, unknown]> = []
  const [statuses, setStatuses] = createSignal<Record<string, string>>({
    session: "running",
    child1: "running",
    child2: "idle",
  })
  const context = {
    location: { directory: "/workspace" },
    theme: { text: { base: color, muted: color } },
    keymap: {
      shortcuts: (id: string) => {
        if (id === "session.child.first") return ["↓"]
        if (id === "command.palette.show") return ["ctrl+p"]
        return []
      },
      dispatch: (id: string, arg: unknown) => {
        dispatched.push([id, arg])
      },
    },
    client: { rpc: () => ({ get: () => Promise.resolve(null), events: { on: () => () => {} } }) },
    data: {
      on: () => () => {},
      session: {
        family: () => ["session", "child1", "child2"],
        status: (id: string) => statuses()[id] ?? "idle",
        get: () => ({ id: "session", location: { directory: "/workspace" } }),
        cost: () => 0,
        message: { list: () => [] },
      },
      location: { model: { list: () => [] } },
    },
  } as unknown as Context
  const app = await testRender(
    () => (
      <box width="100%" flexDirection="row" justifyContent="space-between" gap={2}>
        <PromptFooter context={context} sessionID="session" mode="normal" showDetails={true} />
      </box>
    ),
    { width: 80, height: 1 },
  )
  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("↓ 1 subagent")
    setStatuses({ session: "running", child1: "running", child2: "running" })
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("↓ 2 subagents")
    expect(dispatched).toEqual([])
  } finally {
    app.renderer.destroy()
  }
})
