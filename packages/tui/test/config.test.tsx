/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { AttentionSoundName, ConfigProvider, Info, resolve, useConfig } from "../src/config"

const decodeInfo = Schema.decodeUnknownSync(Info)

test("defines attention sound names", () => {
  expect(AttentionSoundName.literals).toEqual(["default", "question", "permission", "error", "done", "subagent_done"])
})

test("validates config constraints", () => {
  expect(
    decodeInfo({
      leader: { timeout: 250 },
      attention: { volume: 1, sounds: { done: "done.wav" } },
      scroll: { speed: 0.001 },
      diffs: { view: "unified" },
      session: { toolOutput: "expanded" },
    }),
  ).toMatchObject({
    leader: { timeout: 250 },
    attention: { volume: 1 },
    diffs: { view: "unified" },
    session: { toolOutput: "expanded" },
  })
  expect(() => decodeInfo({ leader: { timeout: 0 } })).toThrow()
  expect(() => decodeInfo({ attention: { volume: 1.1 } })).toThrow()
  expect(() => decodeInfo({ scroll: { speed: 0 } })).toThrow()
  expect(() => decodeInfo({ session: { toolOutput: "always" } })).toThrow()
  expect(decodeInfo({ attention: { sounds: { unknown: "sound.wav" } } })).toEqual({ attention: { sounds: {} } })
})

test("resolves host-neutral defaults", () => {
  const config = resolve({}, { terminalSuspend: true })

  expect(config.attention).toEqual({
    notifications: false,
    sound: false,
    volume: 0.4,
    sounds: {},
  })
  expect(config.leader.timeout).toBe(2000)
  expect(config.mouse).toBe(true)
  expect(config.keybinds.has("terminal.suspend")).toBe(true)
  expect(config.keybinds.has("session.list")).toBe(true)
})

test("resolves overrides without mutating input", () => {
  const input: Info = {
    mode: "ask",
    mouse: false,
    leader: { timeout: 750 },
    attention: {
      notifications: true,
      sound: true,
      volume: 0.8,
      sounds: { question: "/sounds/question.wav" },
    },
    keybinds: { "session.list": "ctrl+l" },
    session: { toolOutput: "expanded" },
  }
  const config = resolve(input, { terminalSuspend: true })

  expect(config).toMatchObject({
    mode: "ask",
    mouse: false,
    leader: { timeout: 750 },
    attention: input.attention,
    session: { toolOutput: "expanded" },
  })
  expect(config.keybinds.get("session.list")).toHaveLength(1)
  expect(input.keybinds).toEqual({ "session.list": "ctrl+l" })
})

test("resolves message navigation defaults", () => {
  const config = resolve({}, { terminalSuspend: true })

  expect(config.keybinds.get("session.first")).toMatchObject([{ key: "ctrl+g,home,alt+home,kphome" }])
  expect(config.keybinds.get("session.message.previous")).toEqual([])
  expect(config.keybinds.get("session.message.next")).toEqual([])
  expect(config.keybinds.get("session.message.user.previous")).toEqual([])
  expect(config.keybinds.get("session.message.user.next")).toEqual([])
  expect(config.keybinds.get("session.messages_last_user")).toMatchObject([{ key: "alt+end" }])
})

test("reserves home and end for navigation", () => {
  const config = resolve({}, { terminalSuspend: true })

  expect(config.keybinds.get("input.buffer.home")).toEqual([])
  expect(config.keybinds.get("input.buffer.end")).toEqual([])
  expect(config.keybinds.get("input.select.buffer.home")).toMatchObject([{ key: "shift+home" }])
  expect(config.keybinds.get("input.select.buffer.end")).toMatchObject([{ key: "shift+end" }])
  expect(config.keybinds.get("input.line.home")).toMatchObject([{ key: "ctrl+a" }])
  expect(config.keybinds.get("input.line.end")).toMatchObject([{ key: "ctrl+e" }])
  expect(config.keybinds.get("input.visual.line.home")).toMatchObject([{ key: "alt+a" }])
  expect(config.keybinds.get("input.visual.line.end")).toMatchObject([{ key: "alt+e" }])
})

test("opens the subagent picker with down", () => {
  const config = resolve({}, { terminalSuspend: true })

  expect(config.keybinds.get("session.child.first")).toMatchObject([{ key: "down" }])
})

test("preserves pinned session bindings alongside tab bindings", () => {
  const config = resolve({}, { terminalSuspend: true })

  expect(config.keybinds.get("session.pin.toggle")).toMatchObject([{ key: "ctrl+f" }])
  expect(config.keybinds.get("session.quick_switch.1")).toMatchObject([{ key: "<leader>1" }])
  expect(config.keybinds.get("session.tab.select.1")).toMatchObject([{ key: "<leader>1,ctrl+1" }])
  expect(config.keybinds.get("session.tab.select.10")).toMatchObject([{ key: "<leader>0,ctrl+0" }])
})

test("provides resolved config through Solid context", async () => {
  const config = resolve({ mode: "ask" }, { terminalSuspend: true })

  function Consumer() {
    const value = useConfig().data
    return <text>{`${value.mode} ${value.mouse} ${value.leader.timeout}`}</text>
  }

  const app = await testRender(() => (
    <ConfigProvider config={config}>
      <Consumer />
    </ConfigProvider>
  ))
  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("ask true 2000")
  } finally {
    app.renderer.destroy()
  }
})

test("requires the config provider", () => {
  expect(() => useConfig()).toThrow("ConfigProvider is missing")
})
