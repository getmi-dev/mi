/** @jsxImportSource @opentui/solid */
import { CliRenderEvents, RGBA, type TerminalColors } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { resolveThemeDocument } from "@opencode/theme/tui"
import { ConfigProvider, type Info } from "../../src/config"
import { createThemeSource, ThemeProvider, useTheme, useThemes } from "../../src/context/theme"
import { DEFAULT_THEMES, parseTheme } from "../../src/theme"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { sampleThemeV2 } from "../fixture/theme"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

// OpenTUI emits palette again when an OSC reply arrives after its query ended at DA1.
test("the system theme follows a palette reply that arrives after the query", async () => {
  await using temporary = await tmpdir()
  const settings: Info = {}
  let theme!: ReturnType<typeof useTheme>
  let themes!: ReturnType<typeof useThemes>
  function Probe() {
    theme = useTheme()
    themes = useThemes()
    return null
  }
  const app = await testRender(() => (
    <TestTuiContexts paths={{ state: temporary.path }}>
      <ConfigProvider
        config={createTuiResolvedConfig(settings)}
        service={{ get: async () => settings, update: async () => settings }}
      >
        <ThemeProvider mode="dark" initialTheme={{ name: "system" }} source={emptyThemeSource}>
          <Probe />
        </ThemeProvider>
      </ConfigProvider>
    </TestTuiContexts>
  ))
  const colors = (fg: string): TerminalColors => ({
    palette: [],
    defaultForeground: fg,
    defaultBackground: "#000000",
    cursorColor: null,
    mouseForeground: null,
    mouseBackground: null,
    tekForeground: null,
    tekBackground: null,
    highlightBackground: null,
    highlightForeground: null,
  })
  try {
    app.renderer.getPalette = async () => colors("#aaaaaa")
    app.renderer.start()
    await app.waitFor(() => themes !== undefined)
    themes.afterPaint()
    await app.waitFor(() => theme.text.base.equals(RGBA.fromHex("#aaaaaa")))
    app.renderer.emit(CliRenderEvents.PALETTE, colors("#123456"))
    expect(theme.text.base.equals(RGBA.fromHex("#123456"))).toBeTrue()
  } finally {
    app.renderer.destroy()
  }
})

test("defaults to mi and switches between built-in themes", async () => {
  await using temporary = await tmpdir()
  const settings: Info = {}
  let themes!: ReturnType<typeof useThemes>
  let theme!: ReturnType<typeof useTheme>
  function Probe() {
    themes = useThemes()
    theme = useTheme()
    return null
  }
  const app = await testRender(() => (
    <TestTuiContexts paths={{ state: temporary.path }}>
      <ConfigProvider
        config={createTuiResolvedConfig(settings)}
        service={{
          get: async () => settings,
          update: async (update) => {
            update(settings)
            return settings
          },
        }}
      >
        <ThemeProvider mode="dark" initialTheme={{ name: "mi" }} source={emptyThemeSource}>
          <Probe />
        </ThemeProvider>
      </ConfigProvider>
    </TestTuiContexts>
  ))

  try {
    app.renderer.start()
    await app.waitForFrame(() => themes !== undefined)
    const miBg = resolveThemeDocument(parseTheme(DEFAULT_THEMES.mi!, "mi"), "dark").background.base
    const nordBg = resolveThemeDocument(parseTheme(DEFAULT_THEMES.nord!, "nord"), "dark").background.base
    expect(theme.background.base.equals(miBg)).toBeTrue()
    expect(themes.set("nord")).toBeTrue()
    expect(theme.background.base.equals(nordBg)).toBeTrue()
    expect(themes.has("mi")).toBeTrue()
    expect(themes.has("opencode")).toBeFalse()
  } finally {
    app.renderer.destroy()
  }
})

test("isolates theme state, custom themes, and mode across concurrent ThemeProvider instances", async () => {
  await using temporary = await tmpdir()
  const settingsA: Info = {}
  const settingsB: Info = {}
  let themesA!: ReturnType<typeof useThemes>
  let themesB!: ReturnType<typeof useThemes>
  function ProbeA() {
    themesA = useThemes()
    return null
  }
  function ProbeB() {
    themesB = useThemes()
    return null
  }
  const appA = await testRender(() => (
    <TestTuiContexts paths={{ state: temporary.path }}>
      <ConfigProvider
        config={createTuiResolvedConfig(settingsA)}
        service={{ get: async () => settingsA, update: async () => settingsA }}
      >
        <ThemeProvider
          mode="dark"
          initialTheme={{ name: "gruvbox", mode: "dark" }}
          source={{
            discover: async () => ({
              "custom-a": {
                base: sampleThemeV2().base,
                dark: sampleThemeV2().dark,
              },
            }),
          }}
        >
          <ProbeA />
        </ThemeProvider>
      </ConfigProvider>
    </TestTuiContexts>
  ))
  const appB = await testRender(() => (
    <TestTuiContexts paths={{ state: temporary.path }}>
      <ConfigProvider
        config={createTuiResolvedConfig(settingsB)}
        service={{ get: async () => settingsB, update: async () => settingsB }}
      >
        <ThemeProvider
          mode="light"
          initialTheme={{ name: "nord", mode: "light" }}
          source={{
            discover: async () => ({
              "custom-b": {
                base: sampleThemeV2().base,
                light: sampleThemeV2().light,
              },
            }),
          }}
        >
          <ProbeB />
        </ThemeProvider>
      </ConfigProvider>
    </TestTuiContexts>
  ))

  try {
    appA.renderer.start()
    appB.renderer.start()
    await appA.waitFor(() => themesA?.ready === true)
    await appB.waitFor(() => themesB?.ready === true)

    expect(themesA.selected).toBe("gruvbox")
    expect(themesA.mode()).toBe("dark")
    expect(themesA.has("custom-a")).toBeTrue()
    expect(themesA.has("custom-b")).toBeFalse()

    expect(themesB.selected).toBe("nord")
    expect(themesB.mode()).toBe("light")
    expect(themesB.has("custom-b")).toBeTrue()
    expect(themesB.has("custom-a")).toBeFalse()

    // Mutating and closing Window B must not affect Window A.
    expect(themesB.set("mi")).toBeTrue()
    appB.renderer.destroy()

    expect(themesA.selected).toBe("gruvbox")
    expect(themesA.mode()).toBe("dark")
    expect(themesA.has("custom-a")).toBeTrue()
  } finally {
    if (!appB.renderer.isDestroyed) appB.renderer.destroy()
    if (!appA.renderer.isDestroyed) appA.renderer.destroy()
  }
})

test("hot-reloads custom .json themes on create and save in config and project .mi/themes", async () => {
  await using temporary = await tmpdir()
  const configDir = path.join(temporary.path, "config")
  const projectDir = path.join(temporary.path, "project")
  await mkdir(path.join(configDir, "themes"), { recursive: true })
  await mkdir(path.join(projectDir, ".mi", "themes"), { recursive: true })

  const settings: Info = {}
  let themes!: ReturnType<typeof useThemes>
  let theme!: ReturnType<typeof useTheme>
  function Probe() {
    themes = useThemes()
    theme = useTheme()
    return null
  }
  const app = await testRender(() => (
    <TestTuiContexts paths={{ state: temporary.path }}>
      <ConfigProvider
        config={createTuiResolvedConfig(settings)}
        service={{ get: async () => settings, update: async () => settings }}
      >
        <ThemeProvider
          mode="dark"
          initialTheme={{ name: "mi", mode: "dark" }}
          source={createThemeSource(configDir, { cwd: projectDir })}
        >
          <Probe />
        </ThemeProvider>
      </ConfigProvider>
    </TestTuiContexts>
  ))

  try {
    app.renderer.start()
    await app.waitFor(() => themes?.ready === true)
    expect(themes.has("live-json")).toBeFalse()

    // Create a partial custom .json theme in ~/.config/mi/themes -> discovered automatically.
    const configThemeFile = path.join(configDir, "themes", "live-json.json")
    await writeFile(
      configThemeFile,
      JSON.stringify({ theme: { background: "#112233", text: "#f0f0f0", primary: "#ff5500" } }),
    )
    await app.waitFor(() => themes.has("live-json"))
    expect(themes.set("live-json")).toBeTrue()
    expect(theme.background.base.equals(RGBA.fromHex("#112233"))).toBeTrue()

    // Edit and save the .json theme -> live background updates immediately.
    await writeFile(
      configThemeFile,
      JSON.stringify({ theme: { background: "#223344", text: "#f0f0f0", primary: "#ff5500" } }),
    )
    await app.waitFor(() => theme.background.base.equals(RGBA.fromHex("#223344")))

    // Create a project-scoped .mi/themes/*.json override -> hot-reloads and overrides global.
    await writeFile(
      path.join(projectDir, ".mi", "themes", "live-json.json"),
      JSON.stringify({ theme: { background: "#334455", text: "#f0f0f0", primary: "#ff5500" } }),
    )
    await app.waitFor(() => theme.background.base.equals(RGBA.fromHex("#334455")))
  } finally {
    app.renderer.destroy()
  }
})
