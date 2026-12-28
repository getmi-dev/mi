/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { resolve, ConfigProvider, Info, useConfig, type Interface } from "../src/config"
import { settings } from "../src/component/dialog-config"
import { TuiKeybind } from "../src/config/keybind"

const decodeInfo = Schema.decodeUnknownSync(Info)

test("validates inline diff presentation settings", () => {
  for (const view of ["auto", "split", "unified"] as const) {
    expect(decodeInfo({ diffs: { view } })).toEqual({ diffs: { view } })
  }
  for (const wrap of ["word", "none"] as const) {
    expect(decodeInfo({ diffs: { wrap } })).toEqual({ diffs: { wrap } })
  }
  expect(decodeInfo({ diffs: {} })).toEqual({ diffs: {} })
  expect(() => decodeInfo({ diffs: { view: "invalid" } })).toThrow()
})

test("validates unified plugins map, subagents boolean/map, mcp env, instructions, and skills settings", () => {
  expect(
    decodeInfo({
      plugins: { "mi.sidebar.footer": false, db: { defaultProfile: "local" }, "./local": true },
      subagents: { worker: false },
      mcp: { fs: { type: "local", command: ["fs-mcp"], env: { ROOT: "/p" } } },
      instructions: { source: "~/.agents/AGENTS.md", claude: true },
      skills: { source: "~/.agents/skills", builtins: { "mi-pr": false }, harnesses: { copilot: false } },
    }),
  ).toEqual({
    plugins: { "mi.sidebar.footer": false, db: { defaultProfile: "local" }, "./local": true },
    subagents: { worker: false },
    mcp: { fs: { type: "local", command: ["fs-mcp"], env: { ROOT: "/p" } } },
    instructions: { source: "~/.agents/AGENTS.md", claude: true },
    skills: { source: "~/.agents/skills", harnesses: { copilot: false } },
  })
  expect(decodeInfo({ subagents: false })).toEqual({ subagents: false })
  expect(decodeInfo({ subagents: true })).toEqual({ subagents: true })
  expect(decodeInfo({ builtinTools: false })).toEqual({ builtinTools: false })
  expect(decodeInfo({ builtinTools: true })).toEqual({ builtinTools: true })
  expect(decodeInfo({ builtinTools: { sudo: false } })).toEqual({
    builtinTools: { sudo: false },
  })
  // Legacy builtinTools.worktree key in existing config.json is ignored gracefully.
  expect(decodeInfo({ builtinTools: { sudo: false, worktree: false } })).toEqual({
    builtinTools: { sudo: false },
  })
  expect(() => decodeInfo({ builtinTools: { sudo: "no" } })).toThrow()
  expect(() => decodeInfo({ subagents: { worker: { enabled: false } } })).toThrow()
  expect(() => decodeInfo({ permissions: [{ action: "shell", resource: "*", effect: "deny" }] })).toThrow()
  expect(TuiKeybind.Definitions["app.exit"].default).toBe("ctrl+c,ctrl+d")
  expect(TuiKeybind.Definitions["session.queued_prompts"].default).toBe("<leader>q")
  expect(TuiKeybind.Definitions["effort.cycle"].default).toBe("ctrl+t")
})

test("validates the session status bar and session settings", () => {
  const decode = Schema.decodeUnknownSync(Info)

  for (const inspector of ["auto", "off", "top", "bottom"] as const) {
    expect(decode({ sidebar: { inspector } })).toEqual({
      sidebar: { inspector },
    })
  }
  expect(() => decode({ sidebar: { inspector: "always" } })).toThrow()
  expect(() => decode({ sidebar: { inspector: "left" } })).toThrow()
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
  expect(config.sidebar).toEqual({
    inspector: "auto",
    placement: "top",
    inspectorEnabled: true,
  })
  expect(config.session.newLocation).toBe("launch")
  expect(config.session.tps).toBe(true)
})

test("resolves automatic, explicit, and legacy sidebar inspector placements from the terminal environment", () => {
  expect(resolve({}, { terminalSuspend: true, environment: {} }).sidebar).toEqual({
    inspector: "auto",
    placement: "top",
    inspectorEnabled: true,
  })
  expect(resolve({}, { terminalSuspend: true, environment: { HERDR_ENV: "1" } }).sidebar).toEqual({
    inspector: "auto",
    placement: "off",
    inspectorEnabled: false,
  })
  expect(resolve({}, { terminalSuspend: true, environment: { HC_TERMINAL_ID: "term-1" } }).sidebar.placement).toBe("off")
  expect(resolve({}, { terminalSuspend: true, environment: { HC_TERMINAL_ID: "" } }).sidebar.placement).toBe("top")
  expect(resolve({}, { terminalSuspend: true, environment: { REX_SERVER: "1" } }).sidebar.placement).toBe("off")
  expect(resolve({}, { terminalSuspend: true, environment: { CMUX_WORKSPACE_ID: "ws-1" } }).sidebar.placement).toBe(
    "off",
  )
  expect(
    resolve({}, { terminalSuspend: true, environment: { TMUX: "/tmp/tmux-1000/default,1,0" } }).sidebar.placement,
  ).toBe("top")
  for (const placement of ["top", "bottom"] as const) {
    expect(
      resolve({ sidebar: { inspector: placement } }, { terminalSuspend: true, environment: { HERDR_ENV: "1" } })
        .sidebar,
    ).toEqual({
      inspector: placement,
      placement,
      inspectorEnabled: true,
    })
  }
  expect(resolve({ sidebar: { inspector: "off" } }, { terminalSuspend: true, environment: {} }).sidebar).toEqual({
    inspector: "off",
    placement: "off",
    inspectorEnabled: false,
  })
  // Legacy config values normalize cleanly without crashing.
  expect(
    resolve({ sidebar: { inspector: "left" as any } }, { terminalSuspend: true, environment: { HERDR_ENV: "1" } })
      .sidebar.placement,
  ).toBe("top")
  expect(
    resolve({ sidebar: { inspector: "right" as any } }, { terminalSuspend: true, environment: { HERDR_ENV: "1" } })
      .sidebar.placement,
  ).toBe("bottom")
  expect(
    resolve({ sidebar: { inspector: "show" as any } }, { terminalSuspend: true, environment: { HERDR_ENV: "1" } })
      .sidebar.placement,
  ).toBe("top")
  expect(
    resolve({ sidebar: { inspector: "hide" as any } }, { terminalSuspend: true, environment: {} }).sidebar.placement,
  ).toBe("off")
})

test("shows the default theme in settings", () => {
  expect(settings.find((setting) => setting.path.join(".") === "theme.name")?.default).toBe("mi")
})

test("shows session status bar placement options in settings and omits tabs settings", () => {
  expect(settings.find((setting) => setting.path.join(".") === "sidebar.inspector")).toMatchObject({
    default: "auto",
    values: ["auto", "off", "top", "bottom"],
  })
  expect(settings.find((setting) => setting.path.join(".") === "layout.sidebar")).toBeUndefined()
  expect(settings.filter((setting) => setting.category === "Tabs")).toEqual([])
  expect(settings.filter((setting) => setting.category === "Alerts")).toEqual([])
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
    "app.settings",
    "worktrees.open",
    "dialog.worktrees.delete",
    "dialog.worktrees.refresh",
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
  expect(
    decodeInfo({
      keybinds: {
        "app.heap_snapshot": "ctrl+h",
        "dialog.worktrees.new": "ctrl+a",
        "dialog.worktrees.move": "ctrl+g",
        "dialog.worktree.generate": "tab",
        "session.cd": "ctrl+k",
      },
    }),
  ).toEqual({ keybinds: {} })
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
