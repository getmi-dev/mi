// Mi: style.toml as a Solid context. Components read `useStyle().style`, which updates while Mi runs.
import path from "node:path"
import { batch, createContext, createEffect, createMemo, createSignal, on, onCleanup, useContext, type Accessor, type ParentProps } from "solid-js"
import { createStore, reconcile, unwrap } from "solid-js/store"
import { useToast } from "../ui/toast"
import { defaults, type Style } from "./schema"
import { StyleLoader, stylePaths, type StyleSnapshot } from "./load"

export type ThemeSettings = {
  /** The theme to show: style.toml's [colors] theme, falling back to "mi" when empty or when "omarchy" has no theme. */
  name: Accessor<string>
  mode: Accessor<"system" | "dark" | "light">
  setName(name: string): void
  setMode(mode: "system" | "dark" | "light"): void
}

export type MemoryStyleOptions = {
  readonly sidebar?: "auto" | "hide"
  readonly theme?: string
  readonly mode?: "auto" | "dark" | "light"
  readonly cursor?: Partial<Style["cursor"]>
}

export type StyleContextValue = {
  style: Style
  snapshot: Accessor<StyleSnapshot>
  theme: ThemeSettings
  setSidebar(mode: "auto" | "hide"): void
  loader?: StyleLoader
}

const StyleContext = createContext<StyleContextValue>()
const fallback: StyleContextValue = (() => {
  const style = defaults()
  const snapshot: StyleSnapshot = {
    style,
    issues: [],
    presets: {},
    presetIssues: [],
    themes: {},
    themeIssues: [],
    revision: 0,
    presetRevision: 0,
  }
  return {
    style,
    snapshot: () => snapshot,
    theme: { name: () => "mi", mode: () => "system", setName() {}, setMode() {} },
    setSidebar() {},
  }
})()

type SharedLoaderEntry = {
  loader: StyleLoader
  refs: number
}

const sharedLoaders = new Map<string, SharedLoaderEntry>()

function acquireSharedLoader(directory: string, environment?: Readonly<Record<string, string | undefined>>) {
  const paths = stylePaths(directory, environment)
  const key = `${path.resolve(directory)}\0${path.resolve(paths.omarchy)}`
  let entry = sharedLoaders.get(key)
  if (!entry) {
    entry = { loader: new StyleLoader(paths), refs: 0 }
    sharedLoaders.set(key, entry)
  }
  entry.refs += 1
  let released = false
  return {
    loader: entry.loader,
    release() {
      if (released) return
      released = true
      entry.refs -= 1
      if (entry.refs <= 0) {
        if (sharedLoaders.get(key) === entry) sharedLoaders.delete(key)
        entry.loader.close()
      }
    },
  }
}

export function StyleProvider(
  props: ParentProps<{
    directory: string
    loader?: StyleLoader
    environment?: Readonly<Record<string, string | undefined>>
  }>,
) {
  const acquired = props.loader ? undefined : acquireSharedLoader(props.directory, props.environment)
  if (acquired) onCleanup(() => acquired.release())
  const loader = props.loader ?? acquired!.loader
  loader.ensureStarter()

  const [snapshot, setSnapshot] = createSignal(loader.current, { equals: false })
  const [style, setStyle] = createStore<Style>(structuredClone(loader.current.style))
  const unsubscribe = loader.subscribe((next) => {
    batch(() => {
      setStyle(reconcile(structuredClone(next.style)))
      setSnapshot(next)
    })
  })
  loader.watch()
  onCleanup(() => {
    unsubscribe()
  })

  const theme: ThemeSettings = {
    name: () => {
      const name = style.colors.theme
      if (name === "omarchy" && !snapshot().themes.omarchy) return "mi"
      return name || "mi"
    },
    mode: () => (style.colors.mode === "auto" ? "system" : style.colors.mode),
    setName: (name) => loader.set("colors", "theme", name),
    setMode: (mode) => loader.set("colors", "mode", mode === "system" ? "auto" : mode),
  }
  const setSidebar = (mode: "auto" | "hide") => loader.set("layout", "sidebar", mode)
  return <StyleContext.Provider value={{ style, snapshot, theme, setSidebar, loader }}>{props.children}</StyleContext.Provider>
}

/** In-memory reactive StyleProvider for tests that don't read or write style.toml on disk. */
export function MemoryStyleProvider(props: ParentProps<{ initial?: MemoryStyleOptions }>) {
  const initial = structuredClone(defaults())
  const base: Style = {
    ...initial,
    layout: { ...initial.layout, ...(props.initial?.sidebar ? { sidebar: props.initial.sidebar } : {}) },
    colors: {
      ...initial.colors,
      ...(props.initial?.theme !== undefined ? { theme: props.initial.theme } : {}),
      ...(props.initial?.mode ? { mode: props.initial.mode } : {}),
    },
    cursor: {
      ...initial.cursor,
      ...(props.initial?.cursor ?? {}),
    },
  }
  const [style, setStyle] = createStore<Style>(base)
  createEffect(
    on(
      () => props.initial?.cursor,
      (cursor) => {
        const next: Style = {
          ...structuredClone(unwrap(style)),
          cursor: { ...defaults().cursor, ...(cursor ?? {}) },
        }
        setStyle(reconcile(next))
      },
      { defer: true },
    ),
  )
  const snapshot: StyleSnapshot = {
    style,
    issues: [],
    presets: {},
    presetIssues: [],
    themes: {},
    themeIssues: [],
    revision: 0,
    presetRevision: 0,
  }
  const patch = (update: Partial<{ theme: string; mode: Style["colors"]["mode"]; sidebar: Style["layout"]["sidebar"] }>) => {
    const current = unwrap(style)
    const next: Style = {
      ...structuredClone(current),
      ...(update.sidebar !== undefined ? { layout: { ...current.layout, sidebar: update.sidebar } } : {}),
      ...(update.theme !== undefined || update.mode !== undefined
        ? {
            colors: {
              ...current.colors,
              ...(update.theme !== undefined ? { theme: update.theme } : {}),
              ...(update.mode !== undefined ? { mode: update.mode } : {}),
            },
          }
        : {}),
    }
    setStyle(reconcile(next))
  }
  const theme: ThemeSettings = {
    name: () => style.colors.theme || "mi",
    mode: () => (style.colors.mode === "auto" ? "system" : style.colors.mode),
    setName: (name) => patch({ theme: name }),
    setMode: (mode) => patch({ mode: mode === "system" ? "auto" : mode }),
  }
  const setSidebar = (mode: "auto" | "hide") => patch({ sidebar: mode })
  return <StyleContext.Provider value={{ style, snapshot: () => snapshot, theme, setSidebar }}>{props.children}</StyleContext.Provider>
}

/** One toast per style.toml read with problems: errors every time, unknown keys once. Theme file errors once. */
export function StyleIssueToast() {
  const context = useStyleOptional()
  const toast = useToast()
  if (!context) return null
  const seen = new Set<string>()
  let revision = -1
  let presetRevision = -1
  createEffect(() => {
    const snapshot = context.snapshot()
    const lines: string[] = []
    if (snapshot.revision !== revision) {
      revision = snapshot.revision
      for (const issue of snapshot.issues) {
        const text = `${path.basename(issue.file)}${issue.line ? `:${issue.line}` : ""}: ${issue.message}`
        if (issue.kind === "unknown") {
          if (seen.has(text)) continue
          seen.add(text)
        }
        lines.push(text)
      }
    }
    if (snapshot.presetRevision !== presetRevision) {
      presetRevision = snapshot.presetRevision
      for (const issue of snapshot.presetIssues) {
        const text = `presets/${path.basename(issue.file)}${issue.line ? `:${issue.line}` : ""}: ${issue.message}`
        if (issue.kind === "unknown") {
          if (seen.has(text)) continue
          seen.add(text)
        }
        lines.push(text)
      }
    }
    for (const issue of snapshot.themeIssues) {
      const text = `${issue.file}: ${issue.message}`
      if (seen.has(text)) continue
      seen.add(text)
      lines.push(text)
    }
    if (lines.length === 0) return
    const shown = lines.slice(0, 3)
    if (lines.length > 3) shown.push(`+${lines.length - 3} more`)
    toast.show({ variant: "warning", title: "Style", message: shown.join("\n"), duration: 8000 })
  })
  return null
}

/** The style; defaults outside a StyleProvider (tests, plugins rendered alone). */
export function useStyle(): StyleContextValue {
  return useContext(StyleContext) ?? fallback
}

export function useStyleOptional() {
  return useContext(StyleContext)
}

/**
 * The configured textarea cursor, replaced only when the cursor style changes. A fresh object on every render effect
 * would restyle the textarea whenever an unrelated prop changes, discarding a style a plugin set on it.
 */
export function useCursorStyle() {
  const { style } = useStyle()
  return createMemo(() => ({ style: style.cursor.style, blinking: style.cursor.blinking }))
}
