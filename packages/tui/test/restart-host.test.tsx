import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import { createEventStream, createFetch, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { until } from "./fixture/turn"

async function runRestartScenario(mode: "success" | "failure") {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 100, height: 30, kittyKeyboard: true, targetFps: 60 })
  await setup.renderer.setupTerminal()
  setup.renderer.start()

  let hostPid = 1001
  let infoCalls = 0
  let restarted = false
  const events = createEventStream()
  const calls = createFetch((url) => {
    if (url.pathname === "/api/rpc/mi.host/info") {
      infoCalls++
      if (restarted && mode === "failure") {
        return json({ error: { message: "Mi's host exited during startup (code 1)" } }, { status: 400 })
      }
      return json({ output: { pid: hostPid, build: "test", working: false } })
    }
    if (url.pathname === "/api/rpc/mi.host/restart") {
      restarted = true
      return json({ output: { restarting: true } })
    }
    return undefined
  }, events)

  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const ready = Promise.withResolvers<void>()
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: { get: async () => ({ animations: false }), update: async () => ({}) },
      packages: { prepare: async () => ({ directory: "" }) },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
      args: {},
      reload: () => {},
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )

  try {
    await Promise.race([ready.promise, task])
    await until(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
    setup.mockInput.pressKey("p", { ctrl: true })
    await until(() => setup.renderer.currentFocusedEditor instanceof InputRenderable)
    await setup.mockInput.typeText("Restart Mi's host")
    await until(() => /Restart Mi's host\s+System/.test(setup.captureCharFrame()))
    setup.mockInput.pressEnter()

    // Immediately after `host.restart` returns `{ restarting: true }`, TUI shows progress — NOT green success yet.
    await until(() => setup.captureCharFrame().includes("Restarting Mi's host..."))
    const pendingFrame = setup.captureCharFrame()
    expect(pendingFrame).not.toContain("Mi's host restarted")
    expect(pendingFrame).not.toContain("Reload the TUI?")

    if (mode === "success") {
      hostPid = 2002
      events.emit({ id: "evt_reconnected", type: "server.connected", data: {} } as never)
      await until(() => {
        const frame = setup.captureCharFrame()
        return frame.includes("Mi's host restarted") && frame.includes("Reload the TUI?")
      })
      const doneFrame = setup.captureCharFrame()
      expect(doneFrame).toContain("Mi's host restarted")
      expect(doneFrame).toContain("Reload the TUI?")
      expect(infoCalls).toBeGreaterThanOrEqual(2)
    } else {
      // Simulate reconnect event or probe failure: TUI must show an error toast and never claim success.
      events.emit({ id: "evt_reconnected", type: "server.connected", data: {} } as never)
      await until(() => setup.captureCharFrame().includes("Restart failed"))
      const errFrame = setup.captureCharFrame()
      expect(errFrame).toContain("Restart failed")
      expect(errFrame).not.toContain("Mi's host restarted")
      expect(errFrame).not.toContain("Reload the TUI?")
    }
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
}

test("/restart waits for host reconnect before showing success and reload prompt", async () => {
  await runRestartScenario("success")
}, 15_000)

test("/restart shows error toast and never flashes success when host fails to come back", async () => {
  await runRestartScenario("failure")
}, 15_000)
