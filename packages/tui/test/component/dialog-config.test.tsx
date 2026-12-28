/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { onMount } from "solid-js"
import { DialogConfig } from "../../src/component/dialog-config"
import {
  buildSavePlan,
  buildSettingsList,
  effectiveSettingValue,
  parseInlineEdit,
  resolveDraftStyle,
  settingID,
  settings,
  type SettingsReadEnv,
} from "../../src/component/settings-catalog"
import { ConfigProvider, resolve, type Info } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider, useThemes } from "../../src/context/theme"
import { StyleProvider } from "../../src/style/context"
import { StyleLoader } from "../../src/style/load"
import { defaults as styleDefaults } from "../../src/style/schema"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

function makeReadEnv(overrides: Partial<SettingsReadEnv> = {}): SettingsReadEnv {
  return {
    config: resolve({}, { terminalSuspend: true }),
    style: styleDefaults(),
    customPresets: {},
    themeName: "mi",
    themeMode: "system",
    availableThemes: ["gruvbox", "mi", "nord"],
    supportedThemeModes: ["dark", "light"],
    hasStyleOverride: () => false,
    ...overrides,
  }
}

async function until(predicate: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  expect(predicate()).toBe(true)
}

describe("settings-catalog", () => {
  test("serializes sandbox shorthand vs object and clears when back to auto", () => {
    const env = makeReadEnv()

    const modeOnly = buildSavePlan(settings, env, { "sandbox.mode": "read-only" }, new Set())
    expect(modeOnly.hasConfigChanges).toBe(true)
    const draft1: Record<string, any> = {}
    modeOnly.applyConfig(draft1)
    expect(draft1).toEqual({ sandbox: "read-only" })

    const fullObj = buildSavePlan(
      settings,
      env,
      { "sandbox.mode": "workspace-write", "sandbox.network": "on", "sandbox.writable": ["/tmp/a", "~/.cache"] },
      new Set(),
    )
    const draft2: Record<string, any> = {}
    fullObj.applyConfig(draft2)
    expect(draft2).toEqual({
      sandbox: { mode: "workspace-write", network: true, writable: ["/tmp/a", "~/.cache"] },
    })

    const savedEnv = makeReadEnv({
      config: resolve({ sandbox: { mode: "read-only", network: false } }, { terminalSuspend: true }),
    })
    const resetAll = buildSavePlan(settings, savedEnv, {}, new Set(["sandbox.mode", "sandbox.network"]))
    const draft3: Record<string, any> = { sandbox: { mode: "read-only", network: false } }
    resetAll.applyConfig(draft3)
    expect(draft3.sandbox).toBeUndefined()
  })

  test("serializes builtinTools and subagents including dynamic custom presets", () => {
    const dynamicList = buildSettingsList(
      resolve({ subagents: { docs: false } }, { terminalSuspend: true }),
      ["designer", "reviewer"],
    )
    expect(dynamicList.some((s) => settingID(s) === "subagents.docs")).toBe(true)
    expect(dynamicList.some((s) => settingID(s) === "subagents.designer")).toBe(true)

    const env = makeReadEnv()
    const disableOne = buildSavePlan(
      dynamicList,
      env,
      { "builtinTools.sudo": false, "subagents.worker": false, "subagents.designer": false },
      new Set(),
    )
    const draft: Record<string, any> = {}
    disableOne.applyConfig(draft)
    expect(draft.builtinTools).toEqual({ sudo: false })
    expect(draft.subagents).toEqual({ worker: false, designer: false })

    const disableAll = buildSavePlan(dynamicList, env, { builtinTools: false, subagents: false }, new Set())
    const draftOff: Record<string, any> = {}
    disableAll.applyConfig(draftOff)
    expect(draftOff.builtinTools).toBe(false)
    expect(draftOff.subagents).toBe(false)
  })

  test("preserves empty worktrees.branchPrefix while removing default mi/ and empty optional paths", () => {
    const env = makeReadEnv({
      config: resolve(
        {
          worktrees: { location: "~/wt", branchPrefix: "dev/" },
          instructions: { source: "~/AGENTS.md", claude: true },
          skills: { source: "~/skills" },
        },
        { terminalSuspend: true },
      ),
    })
    const plan = buildSavePlan(
      settings,
      env,
      {
        "worktrees.location": "",
        "worktrees.branchPrefix": "",
        "instructions.source": "",
        "skills.source": "",
      },
      new Set(),
    )
    const draft: Record<string, any> = {
      worktrees: { location: "~/wt", branchPrefix: "dev/" },
      instructions: { source: "~/AGENTS.md", claude: true },
      skills: { source: "~/skills" },
    }
    plan.applyConfig(draft)
    expect(draft.worktrees).toEqual({ branchPrefix: "" })
    expect(draft.instructions).toEqual({ claude: true })
    expect(draft.skills).toBeUndefined()
  })

  test("resolves preset cascade preview without marking inherited style fields dirty", () => {
    const env = makeReadEnv()
    const draft = { "style.preset": "claude" }
    const preview = resolveDraftStyle(settings, env, draft, new Set())
    expect(preview.preset).toBe("claude")
    expect(preview.layout.surfaces).toBe("flat")
    expect(preview.messages.tool_style).toBe("bullet")

    const surfacesSetting = settings.find((s) => settingID(s) === "style.layout.surfaces")!
    expect(effectiveSettingValue(surfacesSetting, env, draft, new Set(), preview)).toBe("flat")

    const plan = buildSavePlan(settings, env, draft, new Set())
    expect([...plan.dirtyIds]).toEqual(["style.preset"])
    expect(plan.styleChanges).toEqual([{ section: undefined, key: "preset", value: "claude" }])
  })

  test("validates inline edits for numbers, text maxLength, cleanup days, and splash colors", () => {
    const scrollSpeed = settings.find((s) => settingID(s) === "scroll.speed")!
    expect(parseInlineEdit(scrollSpeed, "2.5")).toEqual({ ok: true, value: 2.5 })
    expect(parseInlineEdit(scrollSpeed, "99").ok).toBe(false)
    expect(parseInlineEdit(scrollSpeed, "abc").ok).toBe(false)

    const padding = settings.find((s) => settingID(s) === "style.spacing.transcript_padding")!
    expect(parseInlineEdit(padding, "3")).toEqual({ ok: true, value: 3 })
    expect(parseInlineEdit(padding, "1.5").ok).toBe(false)

    const separator = settings.find((s) => settingID(s) === "style.prompt.separator")!
    expect(parseInlineEdit(separator, "12345").ok).toBe(false)
    expect(parseInlineEdit(separator, "|")).toEqual({ ok: true, value: "|" })

    const cleanup = settings.find((s) => settingID(s) === "worktrees.cleanup")!
    expect(parseInlineEdit(cleanup, "21")).toEqual({ ok: true, value: 21 })
    expect(parseInlineEdit(cleanup, "never")).toEqual({ ok: true, value: "never" })
    expect(parseInlineEdit(cleanup, "-3").ok).toBe(false)

    const splashColors = settings.find((s) => settingID(s) === "style.splash.colors")!
    expect(parseInlineEdit(splashColors, "accent, #ff00aa")).toEqual({ ok: true, value: ["accent", "#ff00aa"] })
    expect(parseInlineEdit(splashColors, "not-a-color!").ok).toBe(false)
    expect(parseInlineEdit(splashColors, "").ok).toBe(false)
  })
})

describe("DialogConfig form", () => {
  async function mountForm(options: {
    width?: number
    height?: number
    initialConfig?: Info
    initialStyleToml?: string
    current?: string
  } = {}) {
    const temporary = await tmpdir()
    const configDir = path.join(temporary.path, "config")
    mkdirSync(configDir, { recursive: true })
    const styleFile = path.join(configDir, "style.toml")
    if (options.initialStyleToml !== undefined) {
      writeFileSync(styleFile, options.initialStyleToml)
    }
    const loader = new StyleLoader(
      {
        file: styleFile,
        themes: path.join(configDir, "themes"),
        presets: path.join(configDir, "presets"),
        omarchy: path.join(temporary.path, "omarchy"),
      },
      10,
    )

    let savedConfig: Info = structuredClone(options.initialConfig ?? {})
    let saveCount = 0
    let themesRef!: ReturnType<typeof useThemes>
    let dialogRef!: ReturnType<typeof useDialog>

    function Host() {
      dialogRef = useDialog()
      themesRef = useThemes()
      onMount(() => dialogRef.replace(() => <DialogConfig current={options.current} />))
      return null
    }

    const app = await testRender(
      () => (
        <TestTuiContexts paths={{ state: temporary.path }}>
          <ConfigProvider
            config={createTuiResolvedConfig(savedConfig)}
            service={{
              path: path.join(configDir, "config.json"),
              get: async () => savedConfig,
              update: async (mutate) => {
                saveCount++
                savedConfig = structuredClone(savedConfig)
                mutate(savedConfig)
                return savedConfig
              },
            }}
          >
            <StyleProvider directory={configDir} loader={loader}>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <Keymap.Provider>
                  <ToastProvider>
                    <DialogProvider>
                      <Host />
                    </DialogProvider>
                  </ToastProvider>
                </Keymap.Provider>
              </ThemeProvider>
            </StyleProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      { width: options.width ?? 120, height: options.height ?? 34, kittyKeyboard: true },
    )
    app.renderer.start()

    return {
      app,
      loader,
      styleFile,
      get savedConfig() {
        return savedConfig
      },
      get saveCount() {
        return saveCount
      },
      get themes() {
        return themesRef
      },
      get dialog() {
        return dialogRef
      },
      async dispose() {
        app.renderer.destroy()
        loader.close()
        await temporary[Symbol.asyncDispose]()
      },
    }
  }

  test("renders 2-column sectioned form on wide terminals and supports discard confirmation", async () => {
    const ctx = await mountForm({ width: 120, height: 34 })
    try {
      await ctx.app.waitForFrame((frame) => frame.includes("Settings") && frame.includes("Tools & Agents") && frame.includes("Borders & Splash"))

      // Switch to Permissions section (Appearance -> Session -> Permissions)
      ctx.app.mockInput.pressTab()
      ctx.app.mockInput.pressTab()
      await ctx.app.waitForFrame((frame) => frame.includes("Default permission mode") && frame.includes("Sandbox mode"))

      // Cycle Default permission mode in draft (full-access -> ask)
      ctx.app.mockInput.pressArrow("right")
      await ctx.app.waitForFrame((frame) => frame.includes("1 unsaved") && /Default permission mode\s+‹\s*ask\s*›/.test(frame))
      expect(ctx.saveCount).toBe(0)

      // Pressing Escape with unsaved changes opens discard confirmation
      ctx.app.mockInput.pressEscape()
      await ctx.app.waitForFrame((frame) => frame.includes("Discard 1 unsaved change?"))

      // Pressing Escape again keeps editing
      ctx.app.mockInput.pressEscape()
      await ctx.app.waitForFrame((frame) => !frame.includes("Discard 1 unsaved change?") && frame.includes("1 unsaved"))

      // Pressing Escape then 'd' discards changes without saving
      ctx.app.mockInput.pressEscape()
      await ctx.app.waitForFrame((frame) => frame.includes("Discard 1 unsaved change?"))
      ctx.app.mockInput.pressKey("d")
      await until(() => ctx.dialog.stack.length === 0)
      expect(ctx.saveCount).toBe(0)
      expect(ctx.savedConfig.mode).toBeUndefined()
    } finally {
      await ctx.dispose()
    }
  })

  test("edits permissions, tools, workspace text, and style.toml settings and saves atomically on Ctrl+S", async () => {
    const ctx = await mountForm({ width: 120, height: 34, current: "mode" })
    try {
      await ctx.app.waitForFrame((frame) => frame.includes("Default permission mode"))

      // Permissions: mode -> ask, sandbox.mode -> workspace-write, sandbox.network -> on, sandbox.writable -> "/tmp/a, ~/b"
      ctx.app.mockInput.pressArrow("right") // full-access -> ask
      ctx.app.mockInput.pressArrow("down") // sandbox.mode
      ctx.app.mockInput.pressArrow("right") // auto -> workspace-write
      ctx.app.mockInput.pressArrow("down") // sandbox.network
      ctx.app.mockInput.pressArrow("right") // auto -> on
      ctx.app.mockInput.pressArrow("down") // sandbox.writable
      ctx.app.mockInput.pressEnter()
      await ctx.app.waitForFrame((frame) => frame.includes("Edit Extra writable paths"))
      await ctx.app.mockInput.typeText("/tmp/a, ~/b")
      ctx.app.mockInput.pressEnter()
      await ctx.app.waitForFrame((frame) => frame.includes("/tmp/a, ~/b"))

      // Switch to Tools & Agents and turn off sudo
      ctx.app.mockInput.pressTab()
      await ctx.app.waitForFrame((frame) => frame.includes("Built-in Mi tools") && frame.includes("Tool: sudo"))
      ctx.app.mockInput.pressArrow("down") // subagent
      ctx.app.mockInput.pressArrow("down") // switch_harness
      ctx.app.mockInput.pressArrow("down") // session_read
      ctx.app.mockInput.pressArrow("down") // sudo
      ctx.app.mockInput.pressArrow("left") // on -> off

      // Jump to Borders & Splash via global search and change Prompt border
      ctx.app.mockInput.pressKey("/")
      await ctx.app.mockInput.typeText("Prompt border")
      await ctx.app.waitForFrame((frame) => frame.includes("Prompt border"))
      ctx.app.mockInput.pressEnter() // focus results
      ctx.app.mockInput.pressArrow("right") // bar -> rule

      // Save everything with Ctrl+S
      ctx.app.mockInput.pressKey("s", { ctrl: true })
      await until(() => ctx.dialog.stack.length === 0)

      expect(ctx.saveCount).toBe(1)
      expect(ctx.savedConfig.mode).toBe("ask")
      expect(ctx.savedConfig.sandbox).toEqual({
        mode: "workspace-write",
        network: true,
        writable: ["/tmp/a", "~/b"],
      })
      expect(ctx.savedConfig.builtinTools).toEqual({ sudo: false })
      expect(readFileSync(ctx.styleFile, "utf8")).toContain('prompt = "rule"')
      expect(ctx.loader.current.style.borders.prompt).toBe("rule")
    } finally {
      await ctx.dispose()
    }
  })

  test("validates inline edits, toggles and reorders checklists, and resets style overrides", async () => {
    const ctx = await mountForm({
      width: 120,
      height: 34,
      initialStyleToml: `[borders]\nprompt = "heavy"\n`,
      current: "style.borders.prompt",
    })
    try {
      await ctx.app.waitForFrame((frame) => frame.includes("Prompt border") && frame.includes("heavy"))

      // Reset Prompt border back to default ("bar")
      ctx.app.mockInput.pressKey("r")
      await ctx.app.waitForFrame((frame) => /Prompt border\s+‹\s*bar\s*›/.test(frame) && frame.includes("1 unsaved"))

      // Search for Splash colors and test inline validation error
      ctx.app.mockInput.pressKey("/")
      await ctx.app.mockInput.typeText("Splash colors")
      await ctx.app.waitForFrame((frame) => frame.includes("Splash colors"))
      ctx.app.mockInput.pressEnter()
      ctx.app.mockInput.pressEnter()
      await ctx.app.waitForFrame((frame) => frame.includes("Edit Splash colors"))
      await ctx.app.mockInput.typeText("!!!")
      ctx.app.mockInput.pressEnter()
      await ctx.app.waitForFrame((frame) => frame.includes("Invalid color"))
      // Cancel invalid edit with Esc
      ctx.app.mockInput.pressEscape()
      await ctx.app.waitForFrame((frame) => !frame.includes("Edit Splash colors"))

      // Clear search, switch to Prompt status line checklist, toggle and reorder
      ctx.app.mockInput.pressEscape()
      ctx.app.mockInput.pressKey("/")
      await ctx.app.mockInput.typeText("Prompt status line")
      await ctx.app.waitForFrame((frame) => frame.includes("Prompt status line"))
      ctx.app.mockInput.pressEnter()
      ctx.app.mockInput.pressEnter()
      await ctx.app.waitForFrame((frame) => frame.includes("space toggle") && frame.includes("[✓]") && frame.includes("location"))
      // Move down to "usage" (index 1) and move it up to index 0 with "["
      ctx.app.mockInput.pressArrow("down")
      ctx.app.mockInput.pressKey("[")
      // Exit checklist and save
      ctx.app.mockInput.pressEscape()
      ctx.app.mockInput.pressKey("s", { ctrl: true })
      await until(() => ctx.dialog.stack.length === 0)

      const toml = readFileSync(ctx.styleFile, "utf8")
      expect(toml).not.toMatch(/^prompt = "heavy"$/m)
      expect(ctx.loader.current.style.borders.prompt).toBe("bar")
      expect(ctx.loader.current.style.prompt.status).toEqual(["usage", "location", "hints"])
    } finally {
      await ctx.dispose()
    }
  })

  test("theme picker previews live and reverts on discard without writing style.toml", async () => {
    const ctx = await mountForm({
      width: 120,
      height: 34,
      initialStyleToml: `[colors]\ntheme = "mi"\n`,
      current: "theme.name",
    })
    try {
      await ctx.app.waitForFrame((frame) => frame.includes("Theme") && frame.includes("mi"))
      expect(ctx.themes.selected).toBe("mi")

      ctx.app.mockInput.pressEnter()
      await ctx.app.waitForFrame((frame) => frame.includes("Choose Theme"))
      ctx.app.mockInput.pressArrow("down")
      await until(() => ctx.themes.selected !== "mi")
      const previewed = ctx.themes.selected
      ctx.app.mockInput.pressEnter()
      await ctx.app.waitForFrame((frame) => frame.includes("1 unsaved") && frame.includes(previewed))

      // Discard reverts live theme preview back to "mi" and leaves style.toml untouched
      ctx.app.mockInput.pressEscape()
      await ctx.app.waitForFrame((frame) => frame.includes("Discard 1 unsaved change?"))
      ctx.app.mockInput.pressKey("d")
      await until(() => ctx.dialog.stack.length === 0)
      expect(ctx.themes.selected).toBe("mi")
      expect(readFileSync(ctx.styleFile, "utf8")).toContain('theme = "mi"')
    } finally {
      await ctx.dispose()
    }
  })

  test("keeps subagents master/preset toggles coherent and guards backdrop requestClose on unsaved edits", async () => {
    const ctx = await mountForm({
      width: 120,
      height: 34,
      initialConfig: { subagents: false, sandbox: "auto" },
      current: "subagents",
    })
    try {
      await ctx.app.waitForFrame((frame) => frame.includes("Subagents") && frame.includes("off"))
      // Individual presets should read as off when master subagents is false
      ctx.app.mockInput.pressArrow("down")
      await ctx.app.waitForFrame((frame) => /Preset: @reviewer\s+‹\s*○ off\s*›/.test(frame))

      // Enabling one preset while master is off turns master on and keeps other presets off
      ctx.app.mockInput.pressKey(" ")
      await ctx.app.waitForFrame((frame) => frame.includes("unsaved"))

      // Backdrop close (dialog.requestClose) should prompt discard confirmation instead of silently dropping edits
      ctx.dialog.requestClose()
      await ctx.app.waitForFrame((frame) => frame.includes("Discard") && frame.includes("unsaved changes?"))
      ctx.app.mockInput.pressEscape()
      await ctx.app.waitForFrame((frame) => !frame.includes("unsaved changes?"))

      // Save and verify only reviewer is enabled while scout & worker stay disabled
      ctx.app.mockInput.pressKey("s", { ctrl: true })
      await until(() => ctx.dialog.stack.length === 0)
      expect(ctx.savedConfig.subagents).toEqual({ scout: false, worker: false })
    } finally {
      await ctx.dispose()
    }
  })
})
