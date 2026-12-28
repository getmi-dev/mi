import { createApi } from "../fixture/tui-client"
/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { CliRenderEvents, ImageRenderable, RGBA } from "@opentui/core"
import { setRendererCapabilities } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { DialogConfig } from "../../src/component/dialog-config"
import { Logo } from "../../src/component/logo"
import { ConfigProvider, type Info } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider, useTheme, useThemes } from "../../src/context/theme"
import { StyleProvider, useStyle } from "../../src/style/context"
import { StyleLoader, type StyleSnapshot } from "../../src/style/load"
import { onMount } from "solid-js"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { createAppFixture } from "../fixture/app"
import { takeDraft } from "../../src/component/prompt/draft-stash"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const fixture = (name: string) => readFileSync(path.join(import.meta.dir, "fixtures", `${name}.toml`), "utf8")

function setup(root: string) {
  const paths = {
    file: path.join(root, "config", "style.toml"),
    themes: path.join(root, "config", "themes"),
    presets: path.join(root, "config", "presets"),
    omarchy: path.join(root, "omarchy", "current", "theme"),
  }
  mkdirSync(paths.omarchy, { recursive: true })
  writeFileSync(path.join(paths.omarchy, "colors.toml"), fixture("tokyo-night"))
  return paths
}

/** Like `omarchy theme set`: build the next theme beside it, remove the current one, move the next one in. */
function switchOmarchy(directory: string, colors: string) {
  const next = path.join(path.dirname(directory), "next-theme")
  mkdirSync(next, { recursive: true })
  writeFileSync(path.join(next, "colors.toml"), colors)
  rmSync(directory, { recursive: true, force: true })
  renameSync(next, directory)
}

async function until(check: () => boolean, timeout = 4000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${check.toString()}`)
    await Bun.sleep(20)
  }
}

describe("StyleLoader", () => {
  test("writes the starter, reloads edits and keeps the last good value", async () => {
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    const loader = new StyleLoader(paths, 10)
    let latest: StyleSnapshot = loader.current
    loader.subscribe((snapshot) => (latest = snapshot))
    try {
      expect(loader.ensureStarter()).toBeTrue()
      expect(loader.ensureStarter()).toBeFalse()
      loader.watch()
      expect(latest.style.colors.theme).toBe("mi")
      expect(latest.themes.omarchy?.palette.background).toBe("#1a1b26")

      writeFileSync(paths.file, `[splash]\nalign = "left"\n[borders]\nprompt = "rounded"\n`)
      await until(() => latest.style.splash.align === "left")
      expect(latest.style.borders.prompt).toBe("rounded")
      expect(latest.issues).toEqual([])

      // An invalid value keeps what worked before and points at its line.
      writeFileSync(paths.file, `[splash]\nalign = "diagonal"\n[borders]\nprompt = "rounded"\n`)
      await until(() => latest.issues.length > 0)
      expect(latest.style.splash.align).toBe("left")
      expect(latest.issues[0]).toMatchObject({ kind: "error", line: 2, file: paths.file })

      // A syntax error keeps the whole previous style.
      writeFileSync(paths.file, `[splash\nalign = "center"\n`)
      await until(() => latest.issues[0]?.line === 1)
      expect(latest.style.borders.prompt).toBe("rounded")
    } finally {
      loader.close()
    }
  })

  test("follows an Omarchy theme switch that replaces the directory", async () => {
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    const loader = new StyleLoader(paths, 10)
    let latest = loader.current
    loader.subscribe((snapshot) => (latest = snapshot))
    try {
      loader.watch()
      expect(latest.themes.omarchy?.palette.mode).toBe("dark")
      switchOmarchy(paths.omarchy, fixture("catppuccin-latte"))
      await until(() => latest.themes.omarchy?.palette.background === "#eff1f5")
      expect(latest.themes.omarchy?.palette.mode).toBe("light")
      // A second switch still arrives: the watch follows the new directory.
      switchOmarchy(paths.omarchy, fixture("tokyo-night"))
      await until(() => latest.themes.omarchy?.palette.background === "#1a1b26")
    } finally {
      loader.close()
    }
  })

  test("lists themes/<name>.toml with [overrides] and reports broken ones", async () => {
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    mkdirSync(paths.themes, { recursive: true })
    writeFileSync(path.join(paths.themes, "mine.toml"), `${fixture("tokyo-night")}\n[overrides]\nmarkdown_heading = "orange"\nborder = "#ff0000"\n`)
    const loader = new StyleLoader(paths, 10)
    let latest = loader.current
    loader.subscribe((snapshot) => (latest = snapshot))
    try {
      const base = latest.themes.mine!.source.base
      expect(base.markdown?.heading).toBe("#eb927b")
      expect(base.border?.base).toBe("#ff0000")
      loader.watch()
      writeFileSync(path.join(paths.themes, "broken.toml"), `accent = "#fff"\n`)
      await until(() => latest.themeIssues.length === 1)
      expect(latest.themeIssues[0]!.file).toEndWith("broken.toml")
    } finally {
      loader.close()
    }
  })

  test("preserves preset defaults on initial load with an invalid field and restores preset/section errors on reload", async () => {
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    mkdirSync(path.dirname(paths.file), { recursive: true })
    // Gemini preset sets borders.prompt = "rounded" and messages.user_style = "box"; an invalid borders.prompt on
    // initial load must keep gemini's default ("rounded"), not opencode's ("bar").
    writeFileSync(paths.file, `preset = "gemini"\n[borders]\nprompt = "zigzag"\n`)
    const loader = new StyleLoader(paths, 10)
    try {
      expect(loader.current.style.preset).toBe("gemini")
      expect(loader.current.style.borders.prompt).toBe("rounded")
      expect(loader.current.style.messages.user_style).toBe("box")
      expect(loader.current.issues.length).toBe(1)

      // Make style valid with gemini + custom spacing, then break preset and [spacing] table type on reload.
      writeFileSync(paths.file, `preset = "gemini"\n[spacing]\ntranscript_padding = 4\n`)
      loader.readStyle()
      expect(loader.current.style.spacing.transcript_padding).toBe(4)

      writeFileSync(paths.file, `preset = "bogus"\nspacing = "not-a-table"\n`)
      loader.readStyle()
      expect(loader.current.style.preset).toBe("gemini")
      expect(loader.current.style.borders.prompt).toBe("rounded")
      expect(loader.current.style.spacing.transcript_padding).toBe(4)
      expect(loader.current.issues.length).toBe(2)
    } finally {
      loader.close()
    }
  })

  test("watch is idempotent and re-attaches when themes/ is deleted and recreated", async () => {
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    mkdirSync(paths.themes, { recursive: true })
    writeFileSync(path.join(paths.themes, "first.toml"), fixture("tokyo-night"))
    const loader = new StyleLoader(paths, 10)
    let latest = loader.current
    loader.subscribe((snapshot) => (latest = snapshot))
    try {
      loader.watch()
      loader.watch()
      expect(latest.themes.first).toBeDefined()

      rmSync(paths.themes, { recursive: true, force: true })
      await until(() => latest.themes.first === undefined)

      mkdirSync(paths.themes, { recursive: true })
      writeFileSync(path.join(paths.themes, "second.toml"), fixture("catppuccin-latte"))
      await until(() => latest.themes.second !== undefined)
    } finally {
      loader.close()
    }
  })

  test("loads presets/<name>.toml, hot-reloads edits, keeps last good on syntax error and re-attaches when presets/ is recreated", async () => {
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    mkdirSync(paths.presets, { recursive: true })
    writeFileSync(
      path.join(paths.presets, "studio.toml"),
      `preset = "claude"\n[borders]\ndialog = "rounded"\n[spacing]\ntranscript_padding = 4\n`,
    )
    writeFileSync(paths.file, `preset = "studio"\n[borders]\nprompt = "double"\n`)
    const loader = new StyleLoader(paths, 10)
    let latest = loader.current
    loader.subscribe((snapshot) => (latest = snapshot))
    try {
      expect(latest.issues).toEqual([])
      expect(latest.presetIssues).toEqual([])
      expect(latest.style.preset).toBe("studio")
      expect(latest.style.prompt.prefix).toBe("❯ ")
      expect(latest.style.borders.prompt).toBe("double")
      expect(latest.style.borders.dialog).toBe("rounded")
      expect(latest.style.spacing.transcript_padding).toBe(4)

      loader.watch()

      // Live edit to the preset file applies immediately while keeping style.toml overrides.
      writeFileSync(
        path.join(paths.presets, "studio.toml"),
        `preset = "claude"\n[borders]\ndialog = "heavy"\n[spacing]\ntranscript_padding = 6\n`,
      )
      await until(() => latest.style.borders.dialog === "heavy" && latest.style.spacing.transcript_padding === 6)
      expect(latest.style.borders.prompt).toBe("double")
      expect(latest.presetIssues).toEqual([])

      // Syntax error in the preset file reports presetIssues and keeps the previous valid preset.
      writeFileSync(path.join(paths.presets, "studio.toml"), `[borders\ndialog = "single"\n`)
      await until(() => latest.presetIssues.length === 1)
      expect(latest.presetIssues[0]).toMatchObject({ kind: "error", line: 1 })
      expect(latest.presetIssues[0]!.file).toEndWith("studio.toml")
      expect(latest.style.borders.dialog).toBe("heavy")

      // Deleting presets/ falls back cleanly; recreating it re-attaches the watcher and restores the preset.
      rmSync(paths.presets, { recursive: true, force: true })
      await until(() => latest.presets.studio === undefined)
      expect(latest.style.preset).toBe("opencode")

      mkdirSync(paths.presets, { recursive: true })
      writeFileSync(path.join(paths.presets, "studio.toml"), `[borders]\ndialog = "ascii"\n`)
      await until(() => latest.style.preset === "studio" && latest.style.borders.dialog === "ascii")
    } finally {
      loader.close()
    }
  })
})

describe("StyleProvider", () => {
  test("drives the theme: mi by default, live Omarchy follow, live edits, /themes writes style.toml", async () => {
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    let settings: Info = {}
    const loader = new StyleLoader(paths, 10)
    let style!: ReturnType<typeof useStyle>
    let theme!: ReturnType<typeof useTheme>
    let themes!: ReturnType<typeof useThemes>
    function Probe() {
      style = useStyle()
      theme = useTheme()
      themes = useThemes()
      return null
    }
    const app = await testRender(() => (
      <TestTuiContexts paths={{ state: temporary.path }}>
        <ConfigProvider
          config={createTuiResolvedConfig(settings)}
          service={{
            get: async () => settings,
            update: async (mutate) => {
              settings = structuredClone(settings)
              mutate(settings)
              return settings
            },
          }}
        >
          <StyleProvider directory={path.dirname(paths.file)} loader={loader}>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <Probe />
            </ThemeProvider>
          </StyleProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ))
    try {
      await app.waitFor(() => theme !== undefined)
      // Starter style.toml is created and defaults to the mi theme.
      const text = readFileSync(paths.file, "utf8")
      expect(text).toContain('# theme = "mi"')
      expect(themes.selected).toBe("mi")
      expect(theme.background.base.equals(RGBA.fromHex("#0d0f14"))).toBeTrue()

      // Selecting "omarchy" follows the active Omarchy theme live, with style.toml overrides on top.
      expect(themes.set("omarchy")).toBeTrue()
      await until(() => style.style.colors.theme === "omarchy")
      expect(themes.selected).toBe("omarchy")
      expect(theme.background.base.equals(RGBA.fromHex("#1a1b26"))).toBeTrue()

      // A color override from style.toml applies on top of the theme.
      writeFileSync(
        paths.file,
        readFileSync(paths.file, "utf8")
          .replace("# transcript_padding = 2", "transcript_padding = 4")
          .replace('# border = ""', 'border = "red"'),
      )
      await until(() => style.style.spacing.transcript_padding === 4)
      expect(theme.border.base.equals(RGBA.fromHex("#f7768e"))).toBeTrue()

      // Omarchy switches theme while running.
      switchOmarchy(paths.omarchy, fixture("catppuccin-latte"))
      await until(() => theme.background.base.equals(RGBA.fromHex("#eff1f5")))

      // Picking a theme writes style.toml, which stays the source of truth.
      expect(themes.set("gruvbox")).toBeTrue()
      expect(readFileSync(paths.file, "utf8")).toMatch(/^theme = "gruvbox"$/m)
      await until(() => style.style.colors.theme === "gruvbox")
      expect(themes.selected).toBe("gruvbox")
      // Previews do not write.
      themes.set("nord", false)
      expect(readFileSync(paths.file, "utf8")).toMatch(/^theme = "gruvbox"$/m)
    } finally {
      app.renderer.destroy()
      loader.close()
    }
  })

  test("DialogConfig reads/writes theme mode via style.toml, defaults Animations on, Session status bar auto, and Thinking hide", async () => {
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    mkdirSync(path.dirname(paths.file), { recursive: true })
    writeFileSync(paths.file, `[layout]\nsidebar = "hide"\n[colors]\ntheme = "gruvbox"\nmode = "light"\n`)
    let settings: Info = {}
    const loader = new StyleLoader(paths, 10)
    function OpenConfig() {
      const dialog = useDialog()
      onMount(() => dialog.replace(() => <DialogConfig current="theme.mode" />))
      return null
    }
    const app = await testRender(
      () => (
        <TestTuiContexts paths={{ state: temporary.path }}>
          <ConfigProvider
            config={createTuiResolvedConfig(settings)}
            service={{
              get: async () => settings,
              update: async (mutate) => {
                settings = structuredClone(settings)
                mutate(settings)
                return settings
              },
            }}
          >
            <StyleProvider directory={path.dirname(paths.file)} loader={loader}>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <Keymap.Provider>
                  <ToastProvider>
                    <DialogProvider>
                      <OpenConfig />
                    </DialogProvider>
                  </ToastProvider>
                </Keymap.Provider>
              </ThemeProvider>
            </StyleProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      { width: 90, height: 30 },
    )
    try {
      app.renderer.start()
      await app.waitForFrame((frame) => frame.includes("Color mode") && frame.includes("light"))
      const initial = app.captureCharFrame()
      expect(initial).toContain("gruvbox")
      expect(initial).toMatch(/Animations\s+●\s*on/)

      // Pressing right on Color mode cycles light -> auto (internal "system") in draft mode without writing yet.
      app.mockInput.pressArrow("right")
      await app.waitForFrame((frame) => /Color mode\s+‹\s*auto\s*›/.test(frame))
      expect(readFileSync(paths.file, "utf8")).toContain('mode = "light"')

      // Moving down to Animations toggles it to false ("off") in draft mode.
      app.mockInput.pressArrow("down")
      app.mockInput.pressArrow("right")
      await app.waitForFrame((frame) => /Animations\s+‹\s*○\s*off\s*›/.test(frame))
      expect(settings.animations).toBeUndefined()

      // Switch to Session tab to inspect Session status bar (default "auto") and cycle auto -> off.
      app.mockInput.pressTab()
      await app.waitForFrame((frame) => /Session status bar\s+‹\s*auto\s*›/.test(frame))
      app.mockInput.pressArrow("right")
      await app.waitForFrame((frame) => /Session status bar\s+‹\s*off\s*›/.test(frame))

      // Search for Thinking and verify its default in config.json is "hide".
      app.mockInput.pressKey("/")
      await app.mockInput.typeText("Thinking")
      await app.waitForFrame((frame) => /Thinking\s+hide/.test(frame))

      // Saving with Ctrl+S persists both style.toml and config.json changes atomically.
      app.mockInput.pressKey("s", { ctrl: true })
      await until(() => /^mode = "auto"$/m.test(readFileSync(paths.file, "utf8")))
      await until(() => settings.animations === false)
      await until(() => settings.sidebar?.inspector === "off")
    } finally {
      app.renderer.destroy()
      loader.close()
    }
  })

  test("Logo batches runs cleanly, handles unsorted split offsets, and survives shrinking icon_size live", async () => {
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    mkdirSync(path.dirname(paths.file), { recursive: true })
    writeFileSync(paths.file, `[splash]\nart = "icon"\nicon_size = "large"\n`)
    const loader = new StyleLoader(paths, 10)
    const app = await testRender(
      () => (
        <TestTuiContexts paths={{ state: temporary.path }}>
          <ConfigProvider config={createTuiResolvedConfig({})}>
            <StyleProvider directory={path.dirname(paths.file)} loader={loader}>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <Logo />
              </ThemeProvider>
            </StyleProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      { width: 80, height: 30 },
    )
    try {
      await app.renderOnce()
      // Shrink icon_size live: must not throw on out-of-range cell rows.
      writeFileSync(paths.file, `[splash]\nart = "icon"\nicon_size = "small"\n`)
      await until(() => loader.current.style.splash.icon_size === "small")
      await app.renderOnce()

      // Switch to text with unsorted split offsets: must render without crashing.
      writeFileSync(paths.file, `[splash]\nart = "text"\ntext = "mi-code"\ncolors = ["accent", "muted", "red"]\nsplit = [5, 2]\n`)
      await until(() => loader.current.style.splash.art === "text")
      await app.renderOnce()
      expect(app.captureCharFrame().trim().length).toBeGreaterThan(0)
    } finally {
      app.renderer.destroy()
      loader.close()
    }
  })

  test("Logo renders a pixel image on Kitty-capable terminals and falls back to half blocks otherwise", async () => {
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    mkdirSync(path.dirname(paths.file), { recursive: true })
    writeFileSync(paths.file, `[splash]\nart = "icon"\nicon_size = "large"\nicon_style = "shadow"\n`)
    const loader = new StyleLoader(paths, 10)
    const app = await testRender(
      () => (
        <TestTuiContexts paths={{ state: temporary.path }}>
          <ConfigProvider config={createTuiResolvedConfig({})}>
            <StyleProvider directory={path.dirname(paths.file)} loader={loader}>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <Logo />
              </ThemeProvider>
            </StyleProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      { width: 80, height: 30 },
    )
    const findImage = () => app.renderer.root.findDescendantById("splash-logo-image") as ImageRenderable | undefined
    try {
      await app.renderOnce()
      // Default test capabilities have no graphics protocol -> half-block fallback.
      expect(findImage()).toBeUndefined()
      expect(app.captureCharFrame()).toContain("█")

      // Enable Kitty graphics -> swaps to pixel <image> backed by NativeImage.
      app.renderer.emit(
        CliRenderEvents.CAPABILITIES,
        setRendererCapabilities(app.renderer, { kitty_graphics: true }),
      )
      await app.waitFor(() => findImage()?.image != null)
      const imageNode = findImage()!
      expect(imageNode.image!.width).toBeGreaterThan(100)
      expect(imageNode.image!.height).toBeGreaterThan(100)
      expect(imageNode.image!.width / imageNode.image!.height).toBeCloseTo(672 / 544, 1)

      // Shrink to small live -> updates image aspect to shadowless 5:4 without crashing.
      writeFileSync(paths.file, `[splash]\nart = "icon"\nicon_size = "small"\n`)
      await until(() => loader.current.style.splash.icon_size === "small")
      await app.waitFor(() => {
        const img = findImage()?.image
        return img != null && Math.abs(img.width / img.height - 640 / 512) < 0.02
      })

      // Capabilities drop back to plain terminal -> falls back to half blocks.
      app.renderer.emit(
        CliRenderEvents.CAPABILITIES,
        setRendererCapabilities(app.renderer, { kitty_graphics: false, sixel: false }),
      )
      await app.waitFor(() => findImage() === undefined)
      await app.renderOnce()
      expect(app.captureCharFrame()).toContain("█")
    } finally {
      app.renderer.destroy()
      loader.close()
    }
  })

  test("falls back to mi when theme is omarchy and Omarchy is not installed", async () => {
    await using temporary = await tmpdir()
    const paths = {
      file: path.join(temporary.path, "config", "style.toml"),
      themes: path.join(temporary.path, "config", "themes"),
      omarchy: path.join(temporary.path, "missing-omarchy", "current", "theme"),
    }
    mkdirSync(path.dirname(paths.file), { recursive: true })
    writeFileSync(paths.file, `[colors]\ntheme = "omarchy"\n`)
    const loader = new StyleLoader(paths, 10)
    let themes!: ReturnType<typeof useThemes>
    function Probe() {
      themes = useThemes()
      return null
    }
    const app = await testRender(() => (
      <TestTuiContexts paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig({})}>
          <StyleProvider directory={path.dirname(paths.file)} loader={loader}>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <Probe />
            </ThemeProvider>
          </StyleProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ))
    try {
      await app.waitFor(() => themes !== undefined)
      expect(themes.selected).toBe("mi")
    } finally {
      app.renderer.destroy()
      loader.close()
    }
  })

  test("Home renders the default tagline and static prompt placeholder", async () => {
    takeDraft(undefined)
    await using setup = await createAppFixture({ width: 80, height: 30 })
    await setup.ready
    const frame = await setup.waitForFrame((value) => value.includes("every harness | one interface"))
    const line = frame.split("\n").find((entry) => entry.includes("every harness | one interface"))
    expect(line).toBeDefined()
    expect(frame).toContain("Ask anything… (@ files · / commands · ! shell)")
  })

  test("Home honors custom prompt placeholder overrides", async () => {
    takeDraft(undefined)
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    mkdirSync(path.dirname(paths.file), { recursive: true })
    writeFileSync(paths.file, `[prompt]\nplaceholder = "Ship something great"\n`)

    const { run } = await import("../../src/app")
    const { createTestRenderer } = await import("@opentui/core/testing")
    const { Effect, FileSystem } = await import("effect")
    const { Global } = await import("../../src/util/global")
    const { createEventStream, createFetch } = await import("../fixture/tui-client")
    const rendererSetup = await createTestRenderer({ width: 80, height: 30, kittyKeyboard: true, targetFps: 60 })
    await rendererSetup.renderer.setupTerminal()
    rendererSetup.renderer.start()
    const ready = Promise.withResolvers<void>()
    const events = createEventStream()
    const calls = createFetch(undefined, events)
    const server = Bun.serve({ port: 0, fetch: (request) => calls.fetch(request) })
    let config: Info = { animations: false }
    const task = Effect.runPromise(
      run({
        app: { name: "test", version: "test", channel: "test" },
        client: createApi(globalThis.fetch, server.url.toString()), url: server.url.toString(),
        config: {
          get: async () => config,
          update: async (mutate) => {
            const next = structuredClone(config)
            mutate(next)
            config = next
            return next
          },
        },
        terminalHandoff: async () => ({ renderer: rendererSetup.renderer, mode: "dark", complete: ready.resolve }),
        args: {},
        style: true,
        log: () => {},
      }).pipe(
        Effect.provide(
          Global.layerWith({
            home: path.join(temporary.path, "home"),
            data: path.join(temporary.path, "data"),
            cache: path.join(temporary.path, "cache"),
            config: path.dirname(paths.file),
            state: path.join(temporary.path, "state"),
            bin: path.join(temporary.path, "cache", "bin"),
            log: path.join(temporary.path, "data", "log"),
            repos: path.join(temporary.path, "data", "repos"),
            tmp: path.join(temporary.path, "tmp"),
          }),
        ),
        Effect.provide(FileSystem.layerNoop({})),
      ),
    )

    try {
      await ready.promise
      const custom = await rendererSetup.waitForFrame((value) => value.includes("Ship something great"))
      expect(custom).toContain("Ship something great")

      writeFileSync(paths.file, `[prompt]\nplaceholder = ""\n`)
      const cleared = await rendererSetup.waitForFrame((value) => !value.includes("Ship something great"))
      expect(cleared).not.toContain("Ship something great")
    } finally {
      try {
        if (!rendererSetup.renderer.isDestroyed) rendererSetup.renderer.destroy()
        await task
      } finally {
        await server.stop()
      }
    }
  })

  test("shares a single StyleLoader per (directory, omarchyDir) across windows and disposes on last unmount", async () => {
    await using temporary = await tmpdir()
    const paths = setup(temporary.path)
    const dir = path.dirname(paths.file)
    const environment = { MI_OMARCHY_THEME_DIR: paths.omarchy }
    let first!: ReturnType<typeof useStyle>
    let second!: ReturnType<typeof useStyle>
    function First() {
      first = useStyle()
      return null
    }
    function Second() {
      second = useStyle()
      return null
    }
    const app1 = await testRender(() => (
      <TestTuiContexts paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig({})}>
          <StyleProvider directory={dir} environment={environment}>
            <First />
          </StyleProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ))
    const app2 = await testRender(() => (
      <TestTuiContexts paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig({})}>
          <StyleProvider directory={dir} environment={environment}>
            <Second />
          </StyleProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ))
    try {
      await app1.waitFor(() => first !== undefined)
      await app2.waitFor(() => second !== undefined)
      expect(first.loader).toBeDefined()
      expect(first.loader).toBe(second.loader)

      // Destroying the first window keeps the shared loader alive for the second.
      app1.renderer.destroy()
      writeFileSync(paths.file, `[spacing]\ntranscript_padding = 5\n`)
      await until(() => second.style.spacing.transcript_padding === 5)

      // Destroying the last window closes the shared loader; a subsequent window gets a fresh one.
      const shared = second.loader
      app2.renderer.destroy()
      let third!: ReturnType<typeof useStyle>
      function Third() {
        third = useStyle()
        return null
      }
      const app3 = await testRender(() => (
        <TestTuiContexts paths={{ state: temporary.path }}>
          <ConfigProvider config={createTuiResolvedConfig({})}>
            <StyleProvider directory={dir} environment={environment}>
              <Third />
            </StyleProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ))
      try {
        await app3.waitFor(() => third !== undefined)
        expect(third.loader).toBeDefined()
        expect(third.loader).not.toBe(shared)
      } finally {
        app3.renderer.destroy()
      }
    } finally {
      if (!app1.renderer.isDestroyed) app1.renderer.destroy()
      if (!app2.renderer.isDestroyed) app2.renderer.destroy()
    }
  })
})
