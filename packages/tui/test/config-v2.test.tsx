/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { resolve, ConfigProvider, Info, useConfig, type Interface } from "../src/config"
import { settings } from "../src/component/dialog-config"
import { TuiKeybind } from "../src/config/keybind"

const decodeInfo = Schema.decodeUnknownSync(Info)

test("validates the explicit diff source defaults", () => {
  for (const source of ["branch", "committed", "working", "turn"] as const) {
    expect(decodeInfo({ diffs: { source } })).toEqual({ diffs: { source } })
  }
  expect(decodeInfo({ diffs: {} })).toEqual({ diffs: {} })
  expect(() => decodeInfo({ diffs: { source: "auto" } })).toThrow()
})

test("validates unified plugins map, sudo string, subagents boolean/map, mcp env, writer, and titles settings", () => {
  expect(
    decodeInfo({
      plugins: { "mi.notifications": false, db: { defaultProfile: "local" }, "./local": true },
      sudo: "native",
      subagents: { worker: false },
      mcp: { fs: { type: "local", command: ["fs-mcp"], env: { ROOT: "/p" } } },
      writer: "claude/haiku",
      titles: false,
      instructions: { source: "~/.agents/AGENTS.md", claude: true },
      skills: { source: "~/.agents/skills", builtins: { "mi-pr": false }, harnesses: { kiro: false } },
    }),
  ).toEqual({
    plugins: { "mi.notifications": false, db: { defaultProfile: "local" }, "./local": true },
    sudo: "native",
    subagents: { worker: false },
    mcp: { fs: { type: "local", command: ["fs-mcp"], env: { ROOT: "/p" } } },
    writer: "claude/haiku",
    titles: false,
    instructions: { source: "~/.agents/AGENTS.md", claude: true },
    skills: { source: "~/.agents/skills", builtins: { "mi-pr": false }, harnesses: { kiro: false } },
  })
  expect(decodeInfo({ subagents: false })).toEqual({ subagents: false })
  expect(decodeInfo({ subagents: true })).toEqual({ subagents: true })
  expect(() => decodeInfo({ titles: "claude/haiku" })).toThrow()
  expect(() => decodeInfo({ titles: "auto" })).toThrow()
  expect(() => decodeInfo({ sudo: { prompt: "native" } })).toThrow()
  expect(() => decodeInfo({ subagents: { worker: { enabled: false } } })).toThrow()
  expect(() => decodeInfo({ permissions: [{ action: "shell", resource: "*", effect: "deny" }] })).toThrow()
  expect(TuiKeybind.Definitions["app.exit"].default).toBe("ctrl+c,ctrl+d")
  expect(TuiKeybind.Definitions["session.queued_prompts"].default).toBe("<leader>q")
  expect(TuiKeybind.Definitions["effort.cycle"].default).toBe("ctrl+t")
})

test("validates the session tabs and sidebar settings", () => {
  const decode = Schema.decodeUnknownSync(Info)

  expect(decode({ tabs: { mode: "on", layout: "vertical", indicators: "numbers" } })).toEqual({
    tabs: { mode: "on", layout: "vertical", indicators: "numbers" },
  })
  expect(() => decode({ tabs: { indicators: "unknown" } })).toThrow()
  expect(() => decode({ tabs: { layout: true } })).toThrow()
  expect(() => decode({ tabs: { mode: true } })).toThrow()
  expect(decode({ sidebar: { inspector: "auto" } })).toEqual({
    sidebar: { inspector: "auto" },
  })
  expect(decode({ sidebar: { inspector: "show" } })).toEqual({
    sidebar: { inspector: "show" },
  })
  expect(decode({ sidebar: { inspector: "hide" } })).toEqual({
    sidebar: { inspector: "hide" },
  })
  expect(() => decode({ sidebar: { inspector: "always" } })).toThrow()
  expect(decode({ prompt: { imagePreview: true } })).toEqual({ prompt: { imagePreview: true } })
  expect(decode({ session: { imagePreview: true } })).toEqual({ session: { imagePreview: true } })
  expect(decode({ session: { tps: false } })).toEqual({ session: { tps: false } })
  expect(decode({ session: { newLocation: "inherit" } })).toEqual({ session: { newLocation: "inherit" } })
  expect(() => decode({ session: { newLocation: "current" } })).toThrow()
})

test("resolves nested config and keybind defaults", () => {
  const config = resolve(
    {
      keybinds: { leader: "ctrl+o" },
      leader: { timeout: 500 },
      scroll: { speed: 2, acceleration: true },
      diffs: { view: "split" },
      debug: { turnTokens: true },
    },
    { terminalSuspend: true, environment: {} },
  )

  expect(config.leader.timeout).toBe(500)
  expect(config.keybinds.get("leader")?.[0]?.key).toBe("ctrl+o")
  expect(config.scroll).toEqual({ speed: 2, acceleration: true })
  expect(config.diffs).toEqual({ view: "split" })
  expect(config.debug).toEqual({ turnTokens: true })
  expect(config.tabs).toEqual({
    mode: "auto",
    enabled: true,
    scope: "cwd",
    layout: "vertical",
    indicators: "status",
  })
  expect(config.sidebar).toEqual({
    inspector: "auto",
    inspectorEnabled: true,
  })
  expect(config.session.newLocation).toBe("launch")
  expect(config.session.tps).toBe(true)
})

test("resolves automatic tabs and sidebar inspector from the terminal environment", () => {
  expect(resolve({}, { terminalSuspend: true, environment: {} }).tabs.enabled).toBe(true)
  expect(resolve({}, { terminalSuspend: true, environment: { HERDR_ENV: "1" } }).tabs.enabled).toBe(false)
  expect(resolve({}, { terminalSuspend: true, environment: { HC_TERMINAL_ID: "term-1" } }).tabs.enabled).toBe(false)
  expect(resolve({}, { terminalSuspend: true, environment: { HC_TERMINAL_ID: "" } }).tabs.enabled).toBe(true)
  expect(resolve({}, { terminalSuspend: true, environment: { REX_SERVER: "1" } }).tabs.enabled).toBe(false)
  expect(resolve({}, { terminalSuspend: true, environment: { CMUX_WORKSPACE_ID: "ws-1" } }).tabs.enabled).toBe(false)
  expect(resolve({}, { terminalSuspend: true, environment: { TMUX: "/tmp/tmux-1000/default,1,0" } }).tabs.enabled).toBe(
    true,
  )
  expect(
    resolve({ tabs: { mode: "on" } }, { terminalSuspend: true, environment: { HERDR_ENV: "1" } }).tabs.enabled,
  ).toBe(true)
  expect(resolve({ tabs: { mode: "off" } }, { terminalSuspend: true, environment: {} }).tabs.enabled).toBe(false)

  expect(resolve({}, { terminalSuspend: true, environment: {} }).sidebar.inspectorEnabled).toBe(true)
  expect(resolve({}, { terminalSuspend: true, environment: { HERDR_ENV: "1" } }).sidebar.inspectorEnabled).toBe(false)
  expect(resolve({}, { terminalSuspend: true, environment: { HC_TERMINAL_ID: "term-1" } }).sidebar.inspectorEnabled).toBe(
    false,
  )
  expect(resolve({}, { terminalSuspend: true, environment: { HC_TERMINAL_ID: "" } }).sidebar.inspectorEnabled).toBe(true)
  expect(resolve({}, { terminalSuspend: true, environment: { REX_SERVER: "1" } }).sidebar.inspectorEnabled).toBe(false)
  expect(resolve({}, { terminalSuspend: true, environment: { CMUX_WORKSPACE_ID: "ws-1" } }).sidebar.inspectorEnabled).toBe(
    false,
  )
  expect(
    resolve({}, { terminalSuspend: true, environment: { TMUX: "/tmp/tmux-1000/default,1,0" } }).sidebar.inspectorEnabled,
  ).toBe(true)
  expect(
    resolve({ sidebar: { inspector: "show" } }, { terminalSuspend: true, environment: { HERDR_ENV: "1" } }).sidebar
      .inspectorEnabled,
  ).toBe(true)
  expect(
    resolve({ sidebar: { inspector: "hide" } }, { terminalSuspend: true, environment: {} }).sidebar.inspectorEnabled,
  ).toBe(false)
})

test("shows the default theme in settings", () => {
  expect(settings.find((setting) => setting.path.join(".") === "theme.name")?.default).toBe("mi")
})

test("shows resolved tab and sidebar inspector defaults in settings", () => {
  expect(settings.find((setting) => setting.path.join(".") === "sidebar.inspector")).toMatchObject({
    default: "auto",
    values: ["hide", "show", "auto"],
  })
  expect(settings.find((setting) => setting.path.join(".") === "tabs.mode")).toMatchObject({
    default: "auto",
    values: ["off", "on", "auto"],
  })
  expect(settings.find((setting) => setting.path.join(".") === "tabs.scope")?.default).toBe("cwd")
  expect(settings.find((setting) => setting.path.join(".") === "tabs.layout")?.default).toBe("vertical")
  expect(settings.find((setting) => setting.path.join(".") === "tabs.indicators")).toMatchObject({
    default: "status",
    values: ["status", "numbers"],
  })
})

test("shows the new session location default in settings", () => {
  expect(settings.find((setting) => setting.path.join(".") === "session.newLocation")?.default).toBe("launch")
})

test("shows the TPS default in session settings", () => {
  const setting = settings.find((setting) => setting.path.join(".") === "session.tps")
  expect(setting?.category).toBe("Session")
  expect(setting?.default).toBe(true)
})

test("shows transcript verbosity in session settings", () => {
  expect(settings.find((setting) => setting.path.join(".") === "session.verbosity")).toMatchObject({
    category: "Session",
    default: "low",
    values: ["low", "medium", "high"],
  })
})

test("shows tool output in session settings and omits duplicate prompt.hints", () => {
  expect(settings.find((setting) => setting.path.join(".") === "session.toolOutput")).toMatchObject({
    title: "Tool output",
    category: "Session",
    default: "collapsed",
    values: ["collapsed", "expanded"],
  })
  expect(settings.find((setting) => setting.path.join(".") === "prompt.hints")).toBeUndefined()
})

test("names tool grouping explicitly in settings", () => {
  expect(settings.find((setting) => setting.path.join(".") === "session.grouping")).toMatchObject({
    title: "Tool grouping",
    category: "Session",
    default: "auto",
    values: ["none", "auto"],
  })
})

test("validates terminal copy behavior", () => {
  expect(decodeInfo({ terminal: { copy: "manual" } })).toEqual({ terminal: { copy: "manual" } })
  expect(decodeInfo({ terminal: { copy: "select" } })).toEqual({ terminal: { copy: "select" } })
  expect(() => decodeInfo({ terminal: { copy: "always" } })).toThrow()

  const setting = settings.find((setting) => setting.path.join(".") === "terminal.copy")
  expect(setting?.values).toEqual(["manual", "select"])
  expect(setting?.default).toBe(process.platform === "win32" ? "manual" : "select")
})

test("uses command IDs as keybind keys", () => {
  const config = resolve({ keybinds: { "session.list": "ctrl+l" } }, { terminalSuspend: true })

  expect(config.keybinds.get("session.list")).toMatchObject([{ key: "ctrl+l" }])
  expect(TuiKeybind.unknownKeys({ session_list: "ctrl+l" })).toEqual(["session_list"])
  expect(
    Object.keys(TuiKeybind.Definitions)
      .filter((key) => key !== "leader")
      .every((key) => key.includes(".")),
  ).toBe(true)
})

test("preserves current navigation defaults", () => {
  const config = resolve({}, { terminalSuspend: true })

  expect(config.keybinds.get("session.tab.next")).toMatchObject([{ key: "ctrl+tab,alt+down" }])
  expect(config.keybinds.get("session.tab.previous")).toMatchObject([{ key: "ctrl+shift+tab,alt+up" }])
  expect(config.keybinds.get("session.tab.next_unread")).toMatchObject([{ key: "alt+shift+down" }])
  expect(config.keybinds.get("session.tab.previous_unread")).toMatchObject([{ key: "alt+shift+up" }])
  expect(config.keybinds.get("session.tab.reopen")).toMatchObject([{ key: "ctrl+shift+t" }])
  expect(config.keybinds.get("session.tab.select.10")).toMatchObject([{ key: "<leader>0,ctrl+0" }])
  expect(config.keybinds.get("session.message.next")).toEqual([])
  expect(config.keybinds.get("session.message.previous")).toEqual([])
  expect(config.keybinds.get("session.message.user.next")).toEqual([])
  expect(config.keybinds.get("session.message.user.previous")).toEqual([])
  expect(config.keybinds.get("input.buffer.home")).toEqual([])
  expect(config.keybinds.get("input.buffer.end")).toEqual([])
  expect(config.keybinds.get("prompt.images.view")).toMatchObject([{ key: "<leader>i" }])
  expect(config.keybinds.get("prompt.queue")).toMatchObject([{ key: "alt+return" }])
})

test("accepts named command IDs", () => {
  const commands = [
    "session.toggle.exploration_grouping",
    "composer.subagent.up",
    "composer.subagent.down",
    "composer.subagent.select",
    "composer.subagent.interrupt",
    "diff.down",
    "diff.up",
    "diff.page.down",
    "diff.page.up",
    "diff.half_page.down",
    "diff.half_page.up",
    "diff.first",
    "diff.last",
    "diff.mark_reviewed",
    "app.settings",
    "session.cd",
  ]
  const config = resolve(
    decodeInfo({ keybinds: Object.fromEntries(commands.map((command) => [command, "ctrl+alt+z"])) }),
    { terminalSuspend: true },
  )

  commands.forEach((command) => expect(config.keybinds.get(command)).toMatchObject([{ key: "ctrl+alt+z" }]))
})

test("centralizes named command defaults and resolves explicit none", () => {
  const defaults = {
    "composer.subagent.up": "up",
    "composer.subagent.down": "down",
    "composer.subagent.select": "return",
    "composer.subagent.interrupt": "ctrl+d",
    "diff.down": "j,down",
    "diff.up": "k,up",
    "diff.page.down": "pagedown,ctrl+f",
    "diff.page.up": "pageup,ctrl+b",
    "diff.half_page.down": "ctrl+d",
    "diff.half_page.up": "ctrl+u",
    "diff.first": "gg,home",
    "diff.last": "shift+g,end",
    "diff.next_file": "n,alt+down",
    "diff.previous_file": "p,alt+up",
    "diff.next_hunk": "]",
    "diff.previous_hunk": "[",
    "diff.mark_reviewed": "m",
    "diff.toggle_fullscreen": "f",
    "diff.help": "?,shift+?,shift+/",
  }
  const config = resolve({}, { terminalSuspend: true })
  Object.entries(defaults).forEach(([command, key]) => expect(config.keybinds.get(command)).toMatchObject([{ key }]))

  const disabled = resolve(
    decodeInfo({ keybinds: Object.fromEntries(Object.keys(defaults).map((command) => [command, "none"])) }),
    { terminalSuspend: true },
  )
  Object.keys(defaults).forEach((command) => expect(disabled.keybinds.get(command)).toEqual([]))
})

test("rejects orphaned keybind definitions", () => {
  expect(decodeInfo({ keybinds: { "app.heap_snapshot": "ctrl+h" } })).toEqual({ keybinds: {} })
})

test("uses ctrl+z for input undo when terminal suspend is unavailable", () => {
  const config = resolve({}, { terminalSuspend: false })
  expect(config.keybinds.has("terminal.suspend")).toBe(false)
  expect(config.keybinds.get("input.undo")).toMatchObject([{ key: "ctrl+z,ctrl+-,super+z" }])

  const overridden = resolve(
    { keybinds: { "terminal.suspend": "ctrl+s", "input.undo": "ctrl+u" } },
    { terminalSuspend: false },
  )
  expect(overridden.keybinds.has("terminal.suspend")).toBe(false)
  expect(overridden.keybinds.get("input.undo")).toMatchObject([{ key: "ctrl+u" }])
})

test("does not offer turn token usage as a setting", () => {
  expect(settings.some((setting) => setting.path.join(".") === "debug.turn_tokens")).toBe(false)
})

test("provides config and its host interface", async () => {
  const config = resolve({}, { terminalSuspend: true })
  let current = {}
  const service: Interface = {
    get: async () => current,
    update: async (update) => {
      const draft: Record<string, any> = { ...current }
      update(draft)
      current = draft
      return draft
    },
  }
  let context: ReturnType<typeof useConfig> | undefined

  function Consumer() {
    context = useConfig()
    return <text>{`${context.data.mouse ? "mouse" : "none"} ${context.data.keybinds.get("leader")?.[0]?.key}`}</text>
  }

  const app = await testRender(() => (
    <ConfigProvider config={config} service={service}>
      <Consumer />
    </ConfigProvider>
  ))
  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("mouse ctrl+x")
    if (!context) throw new Error("Config context was not provided")
    await context.update((draft) => {
      draft.mouse = false
      draft.keybinds = { leader: "ctrl+o" }
    })
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("none ctrl+o")
  } finally {
    app.renderer.destroy()
  }
})
