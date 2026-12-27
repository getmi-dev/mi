import { CliRenderEvents, SyntaxStyle, type TerminalColors } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import {
  generateSyntax,
  resolveThemeDocument,
  themeModes,
  type ResolvedTheme,
  type SurfaceName,
} from "@opencode/theme/tui"
import {
  allThemes,
  buildThemeMap,
  filterThemeSources,
  hasTheme,
  parseTheme,
  type ThemeDocumentSource,
} from "../theme"
import { useStyleOptional, type ThemeSettings } from "../style/context"
import type { StyleSnapshot } from "../style/load"
import { derivePalette, overlayTheme, resolveStyleColors, type StyleColors } from "../style/colors"
import { generateThinkingSyntax } from "../routes/session/thinking-syntax"
import { generateSystem, terminalMode } from "../theme/system"
import { discoverThemes, watchThemes } from "../theme/discovery"
import { createComponentTheme, type ComponentTheme } from "../theme/component"
import {
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  type Accessor,
  type ParentProps,
} from "solid-js"
import { createStore, produce } from "solid-js/store"
import { createSimpleContext } from "./helper"
import { useStorageOptional } from "./storage"
import { configDirectories } from "../util/config-directories"

export type ThemeError = { name: string; error: Error }
type ThemeErrorHandler = (event: ThemeError) => void

function createThemeErrors() {
  let handler: ThemeErrorHandler | undefined
  let pending: ThemeError | undefined

  return {
    emit(name: string, cause: unknown) {
      const event = { name, error: cause instanceof Error ? cause : new Error(String(cause)) }
      if (handler) {
        handler(event)
        return
      }
      pending = event
    },
    onError(next: ThemeErrorHandler) {
      handler = next
      if (pending) {
        next(pending)
        pending = undefined
      }
      return () => {
        if (handler === next) handler = undefined
      }
    },
  }
}

export type ThemeSource = Readonly<{
  discover(): Promise<Record<string, unknown>>
  subscribeRefresh?(refresh: () => void): () => void
  watch?(onChange: () => void): () => void
}>

export const createThemeSource = (
  config: string,
  options?: { cwd?: string; subscribeRefresh?: (refresh: () => void) => () => void },
): ThemeSource => {
  const cwd = options?.cwd ?? process.cwd()
  const directories = () => configDirectories(config, cwd)
  return {
    async discover() {
      return discoverThemes(directories())
    },
    subscribeRefresh(refresh) {
      if (options?.subscribeRefresh) return options.subscribeRefresh(refresh)
      process.on("SIGUSR2", refresh)
      return () => process.off("SIGUSR2", refresh)
    },
    watch(onChange) {
      return watchThemes(directories(), onChange, { cwd })
    },
  }
}

const THEME_REFRESH_DELAYS = [250, 1000] as const

type State = {
  mode: "dark" | "light"
  lock: "dark" | "light" | undefined
  active: string
  ready: boolean
}

type Themes = {
  current: ComponentTheme
  currentTokens: Accessor<ResolvedTheme>
  readonly selected: string
  all: typeof allThemes
  has: typeof hasTheme
  currentSyntax: Accessor<SyntaxStyle>
  /** Mi: single shared thinking SyntaxStyle instead of one per mounted ReasoningBody. */
  thinkingSyntax: Accessor<SyntaxStyle>
  /** Mi: the active theme's palette (or one derived from it), for style.toml color names. */
  palette: Accessor<Record<string, string>>
  /** Mi: style.toml [colors] values resolved against the palette. */
  styleColors: Accessor<StyleColors>
  mode: Accessor<"dark" | "light">
  modes: Accessor<readonly ("dark" | "light")[]>
  supports(mode: "dark" | "light"): boolean
  locked: Accessor<boolean>
  lock(): void
  unlock(): void
  setMode(mode?: "dark" | "light", persist?: boolean): boolean
  /** `persist: false` previews a theme without saving it. */
  set(theme: string, persist?: boolean): boolean
  afterPaint(): void
  onError(handler: ThemeErrorHandler): () => void
  readonly ready: boolean
}

type ThemeContextValue = {
  current: ComponentTheme
  themes: Themes
  readonly ready: boolean
}

const themeContext = createSimpleContext({
  name: "Theme",
  init: (props: {
    mode: "dark" | "light"
    source: ThemeSource
    initialTheme?: { readonly name?: string; readonly mode?: "system" | "dark" | "light" }
  }): ThemeContextValue => {
    const renderer = useRenderer()
    const themes = props.source
    const themeErrors = createThemeErrors()
    const [store, setStore] = createStore<State>({
      mode: "dark",
      lock: undefined,
      active: "mi",
      ready: false,
    })
    const [localStyleThemes, setLocalStyleThemes] = createSignal<Record<string, ThemeDocumentSource>>({})
    const [localCustomThemes, setLocalCustomThemes] = createSignal<Record<string, ThemeDocumentSource>>({})
    const [localSystemTheme, setLocalSystemTheme] = createSignal<ThemeDocumentSource | undefined>(undefined)
    const available = createMemo(() =>
      buildThemeMap({
        style: localStyleThemes(),
        custom: localCustomThemes(),
        system: localSystemTheme(),
      }),
    )
    // Mi: style.toml (via StyleProvider / MemoryStyleProvider) holds theme and mode; standalone tests use local signals.
    const style = useStyleOptional()
    const [fallbackName, setFallbackName] = createSignal(props.initialTheme?.name || "mi")
    const [fallbackMode, setFallbackMode] = createSignal<"system" | "dark" | "light">(props.initialTheme?.mode ?? "system")
    const settings: ThemeSettings = style?.theme ?? {
      name: fallbackName,
      mode: fallbackMode,
      setName: (name) => setFallbackName(name),
      setMode: (mode) => setFallbackMode(mode),
    }
    const styleThemes = createMemo(() => style?.snapshot().themes)
    if (style) {
      const syncStyleThemes = (loaded: StyleSnapshot["themes"]) =>
        setLocalStyleThemes(Object.fromEntries(Object.entries(loaded).map(([name, theme]) => [name, theme.source])))
      // Mi: register palette themes synchronously before tokens() runs, then only re-sync when themes change.
      syncStyleThemes(style.snapshot().themes)
      createEffect(
        on(
          styleThemes,
          (loaded) => {
            if (loaded) syncStyleThemes(loaded)
          },
          { defer: true },
        ),
      )
    }
    const cache = useStorageOptional()?.store<{ colors?: TerminalColors }>("system-theme", { initial: {} })

    setStore(
      produce((draft) => {
        const configured = settings.mode()
        const lock = configured === "dark" || configured === "light" ? configured : undefined
        const mode = lock ?? renderer.themeMode ?? props.mode
        draft.mode = mode
        draft.lock = lock
        draft.active = settings.name()
        draft.ready = false
      }),
    )

    createEffect(
      on(
        () => settings.name(),
        (name) => {
          const theme = name || "mi"
          if (store.active === theme) return
          setStore("active", theme)
          if (theme === "system") refreshPalette()
        },
        { defer: true },
      ),
    )

    createEffect(() => {
      const mode = settings.mode()
      if (mode === "dark" || mode === "light") {
        pin(mode, false)
        return
      }
      if (mode === "system" && store.lock !== undefined) free(false)
    })

    let disposed = false

    function syncCustomThemes() {
      return themes
        .discover()
        .then((discovered) => {
          if (disposed) return
          setLocalCustomThemes(filterThemeSources(discovered))
        })
        .catch(() => {
          if (!disposed) setStore("active", "mi")
        })
    }

    onMount(() => {
      // Terminal palette queries serialize with frame output. First paint uses the cached palette or built-in fallback.
      void syncCustomThemes().finally(() => {
        if (disposed) return
        tokens()
        setStore("ready", true)
      })
    })

    const cachedPalette = cache?.[0].colors
    let palette = usablePalette(cachedPalette) ? cachedPalette : undefined
    const applyPalette = () => {
      if (palette) setLocalSystemTheme(generateSystem(palette, store.mode))
    }
    if (palette) {
      const mode = store.lock ?? renderer.themeMode ?? terminalMode(palette) ?? store.mode
      if (store.mode !== mode) setStore("mode", mode)
      applyPalette()
    } else setLocalSystemTheme(undefined)

    let canProbe = false
    let probing = false
    let queued = false
    // OpenTUI emits palette for each query result and again for a reply that arrives after its query ended.
    const handlePalette = (colors: TerminalColors) => {
      if (disposed || !usablePalette(colors)) return
      palette = colors
      const mode = store.lock ?? terminalMode(colors) ?? store.mode
      if (store.mode !== mode) setStore("mode", mode)
      applyPalette()
      void cache?.[1]((draft) => {
        draft.colors = colors
      }).catch(() => {})
    }
    renderer.on(CliRenderEvents.PALETTE, handlePalette)
    function refreshPalette() {
      if (store.active !== "system") return
      queued = true
      if (!canProbe || probing || disposed) return

      queued = false
      probing = true
      // Clearing does not cancel a query already owned by the renderer. Share it, then run one fresh query.
      const retry = renderer.paletteDetectionStatus === "detecting"
      renderer.clearPaletteCache()
      void renderer
        .getPalette({ size: 16 })
        .then(handlePalette)
        .catch(() => {})
        .finally(() => {
          probing = false
          if (disposed || (!retry && !queued)) return
          refreshPalette()
        })
    }

    function afterPaint() {
      canProbe = true
      refreshPalette()
    }

    function apply(mode: "dark" | "light") {
      if (store.mode !== mode) {
        setStore("mode", mode)
        applyPalette()
      }
      refreshPalette()
    }

    function pin(mode: "dark" | "light" = store.mode, persist = true) {
      setStore("lock", mode)
      apply(mode)
      if (!persist) return
      settings.setMode(mode)
    }

    function free(persist = true) {
      setStore("lock", undefined)
      apply(renderer.themeMode ?? store.mode)
      if (!persist) return
      settings.setMode("system")
    }

    const handleMode = (mode: "dark" | "light") => {
      if (store.lock) return
      apply(mode)
    }
    renderer.on(CliRenderEvents.THEME_MODE, handleMode)

    const handleThemeNotification = (sequence: string) => {
      if (sequence !== "\x1b[?997;1n" && sequence !== "\x1b[?997;2n") return false
      queueMicrotask(refreshPalette)
      return false
    }
    renderer.prependInputHandler(handleThemeNotification)

    let themeRefreshTimeouts: ReturnType<typeof setTimeout>[] = []
    const refreshThemes = () => {
      for (const timeout of themeRefreshTimeouts) clearTimeout(timeout)
      themeRefreshTimeouts = THEME_REFRESH_DELAYS.map((delay) =>
        setTimeout(() => {
          refreshPalette()
          if (delay === THEME_REFRESH_DELAYS[THEME_REFRESH_DELAYS.length - 1]) void syncCustomThemes()
        }, delay),
      )
    }
    const unsubscribeRefresh = themes.subscribeRefresh?.(refreshThemes)
    const unsubscribeWatch = themes.watch?.(() => {
      void syncCustomThemes()
    })

    onCleanup(() => {
      disposed = true
      renderer.off(CliRenderEvents.THEME_MODE, handleMode)
      renderer.off(CliRenderEvents.PALETTE, handlePalette)
      renderer.removeInputHandler(handleThemeNotification)
      unsubscribeRefresh?.()
      unsubscribeWatch?.()
      for (const timeout of themeRefreshTimeouts) clearTimeout(timeout)
      themeRefreshTimeouts.length = 0
    })

    const has = (name: string) => Boolean(name) && available()[name] !== undefined

    const selected = createMemo(() => {
      const sources = available()
      const active = store.active
      const name = sources[active] ? active : "mi"
      try {
        return loadTheme(sources[name], name, store.mode)
      } catch (error) {
        if (name === "mi") throw error
        themeErrors.emit(name, error)
        setStore("active", "mi")
        return loadTheme(sources.mi, "mi", store.mode)
      }
    })
    const modes = () => selected().modes
    const mode = () => selected().mode
    // Mi: names in style.toml resolve against the palette theme's palette, or one derived from the theme.
    const stylePalette = createMemo(
      () => styleThemes()?.[store.active]?.palette ?? derivePalette(selected().theme),
    )
    const styleColors = createMemo(() => (style ? resolveStyleColors(style.style.colors, stylePalette()) : {}))
    const overlaid = createMemo(() => overlayTheme(selected().theme, styleColors()))
    const tokens = () => overlaid()
    tokens()
    const current = createComponentTheme(tokens)

    createEffect(() => renderer.setBackgroundColor(tokens().background.base))
    createEffect(() => renderer.setSelectionColors(tokens().background.selection, tokens().text.selection))

    const currentSyntax = createSyntaxStyleMemo(() => generateSyntax(tokens(), renderer.nativeScene))
    // Mi: shared thinking syntax style reused across all ReasoningBody instances.
    const thinkingSyntax = createSyntaxStyleMemo(() =>
      generateThinkingSyntax(currentSyntax(), styleColors().reasoning ?? tokens().text.muted, renderer.nativeScene),
    )
    const service: Themes = {
      current,
      currentTokens: tokens,
      currentSyntax,
      thinkingSyntax,
      palette: stylePalette,
      styleColors,
      get selected() {
        return store.active
      },
      all: available,
      has,
      mode,
      modes,
      supports: (requested) => modes().includes(requested),
      locked: () => store.lock !== undefined,
      lock: () => pin(mode()),
      unlock: free,
      setMode(requested = mode(), persist = true) {
        if (!modes().includes(requested)) return false
        pin(requested, persist)
        return true
      },
      set(requested: string, persist = true) {
        if (!has(requested)) return false
        setStore("active", requested)
        if (requested === "system") refreshPalette()
        if (persist) settings.setName(requested)
        return true
      },
      afterPaint,
      onError: themeErrors.onError,
      get ready() {
        return store.ready
      },
    }
    return {
      current,
      themes: service,
      get ready() {
        return service.ready
      },
    }
  },
})

export function useThemes() {
  return themeContext.use().themes
}
export function useTheme(): ComponentTheme {
  return themeContext.use().current
}
export const ThemeProvider = themeContext.provider

/** Switches the ambient theme surface without remounting children; undefined inherits the enclosing view. */
export function ThemeContextProvider(props: ParentProps<{ context: SurfaceName | undefined }>) {
  const value = themeContext.use()
  const current = createComponentTheme(() => {
    const name = props.context
    return name ? value.themes.currentTokens().surface(name) : value.current
  })
  return (
    <themeContext.context.Provider value={{ current, themes: value.themes, ready: value.ready }}>
      {props.children}
    </themeContext.context.Provider>
  )
}

function usablePalette(colors: TerminalColors | undefined): colors is TerminalColors {
  return Boolean(
    colors && (colors.defaultBackground ?? colors.palette[0]) && (colors.defaultForeground ?? colors.palette[7]),
  )
}

function loadTheme(source: ThemeDocumentSource, name: string, requested: "dark" | "light") {
  const document = parseTheme(source, name, { newDesigns: true })
  const modes = themeModes(document)
  const mode = modes.includes(requested) ? requested : (modes[0] ?? requested)
  return { modes, mode, theme: resolveThemeDocument(document, mode) }
}

export function createSyntaxStyleMemo(factory: () => SyntaxStyle) {
  const renderer = useRenderer()
  const retained = new Set<SyntaxStyle>()
  let current: SyntaxStyle | undefined

  const release = (style: SyntaxStyle) => {
    retained.add(style)
    void renderer
      .idle()
      .catch(() => {})
      .finally(() => {
        if (!retained.delete(style)) return
        style.destroy()
      })
  }

  onCleanup(() => {
    if (current) release(current)
  })

  return createMemo(() => {
    const previous = current
    current = factory()
    if (previous) release(previous)
    return current
  })
}
