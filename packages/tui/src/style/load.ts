// Mi: loads style.toml, custom presets, the TOML themes beside it and the active Omarchy palette, and reloads them on change.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unwatchFile, watchFile, writeFileSync, type FSWatcher, type Stats } from "node:fs"
import os from "node:os"
import path from "node:path"
import { safeWatch } from "../util/watch"
import { defaults, starter, validate, validatePreset, type Issue, type Style, type StylePatch } from "./schema"
import { paletteColor, paletteTheme, resolvePalette, type Palette } from "./palette"
import { locate, parseToml, setValue, unsetValue, type TomlValue } from "./toml"

export type StyleChange = {
  readonly section: string | undefined
  readonly key: string
  readonly value: TomlValue | undefined
}
import type { ThemeDocument } from "@opencode/theme/tui"

export type StylePaths = {
  /** style.toml */
  file: string
  /** Directory of <name>.toml themes (and OpenCode's <name>.json themes). */
  themes: string
  /** Directory of <name>.toml custom presets. Defaults to `presets/` beside style.toml. */
  presets?: string
  /** Omarchy's current theme directory, holding colors.toml. */
  omarchy: string
}

export type PaletteTheme = { palette: Palette; overrides: Record<string, string>; source: ThemeDocument }

export type StyleSnapshot = {
  style: Style
  /** Problems in style.toml from the last read, with the file's path. */
  issues: readonly (Issue & { file: string })[]
  /** Custom presets by name from presets/<name>.toml. */
  presets: Readonly<Record<string, StylePatch>>
  /** Problems in preset files from the last read. */
  presetIssues: readonly (Issue & { file: string })[]
  /** Palette themes by name: "omarchy" (while Omarchy has a current theme) and themes/<name>.toml. */
  themes: Readonly<Record<string, PaletteTheme>>
  /** Problems in theme files. */
  themeIssues: readonly { file: string; message: string }[]
  /** Bumped each time style.toml is read, so consumers can tell a fresh report from a repeat. */
  revision: number
  /** Bumped each time presets/*.toml are read. */
  presetRevision: number
}

export function defaultOmarchyDirectory(environment: Readonly<Record<string, string | undefined>> = process.env) {
  if (environment.MI_OMARCHY_THEME_DIR) return environment.MI_OMARCHY_THEME_DIR
  const state = environment.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  return path.join(state, "omarchy", "current", "theme")
}

export function stylePaths(
  configDirectory: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): StylePaths {
  return {
    file: path.join(configDirectory, "style.toml"),
    themes: path.join(configDirectory, "themes"),
    presets: path.join(configDirectory, "presets"),
    omarchy: defaultOmarchyDirectory(environment),
  }
}

/** Reads a presets/<name>.toml file into a style patch and any validation issues. */
export function readPresetFile(file: string): { patch?: StylePatch; issues: readonly (Issue & { file: string })[] } {
  const text = readFileSync(file, "utf8")
  const parsed = parseToml(text)
  if ("error" in parsed) return { issues: [{ kind: "error", file, line: parsed.line, message: parsed.error }] }
  const result = validatePreset(parsed.value, (section, key) => locate(text, section, key))
  return { patch: result.patch, issues: result.issues.map((issue) => ({ ...issue, file })) }
}

/** Reads a colors.toml-shaped file into a palette theme. */
export function readPaletteTheme(file: string, accent?: string): PaletteTheme {
  const parsed = parseToml(readFileSync(file, "utf8"))
  if ("error" in parsed) throw new Error(`${parsed.line ? `line ${parsed.line}: ` : ""}${parsed.error}`)
  const { overrides: rawOverrides, ...colors } = parsed.value
  const overrides: Record<string, string> = {}
  if (rawOverrides && typeof rawOverrides === "object" && !Array.isArray(rawOverrides)) {
    for (const [key, value] of Object.entries(rawOverrides)) if (typeof value === "string") overrides[key] = value
  }
  const lightModeFile = existsSync(path.join(path.dirname(file), "light.mode"))
  const resolved = resolvePalette(colors, { lightModeFile })
  const override = accent ? paletteColor(resolved, accent) : undefined
  const palette = override ? ({ ...resolved, accent: override } as Palette) : resolved
  return { palette, overrides, source: paletteTheme(palette, overrides) }
}

export class StyleLoader {
  readonly paths: StylePaths & { presets: string }
  private snapshot: StyleSnapshot
  private listeners = new Set<(snapshot: StyleSnapshot) => void>()
  private watchers: (FSWatcher | undefined)[] = []
  private themesWatcher: FSWatcher | undefined
  private presetsWatcher: FSWatcher | undefined
  private omarchyWatcher: FSWatcher | undefined
  private polled: Array<{ file: string; listener: (current: Stats, previous: Stats) => void }> = []
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private source = ""
  private watching = false
  private closed = false

  constructor(paths: StylePaths, private readonly delay = 60) {
    this.paths = { ...paths, presets: paths.presets ?? path.join(path.dirname(paths.file), "presets") }
    this.snapshot = {
      style: defaults(),
      issues: [],
      presets: {},
      presetIssues: [],
      themes: {},
      themeIssues: [],
      revision: 0,
      presetRevision: 0,
    }
    this.readPresets(false)
    this.readStyle()
    this.readThemes()
  }

  get current() {
    return this.snapshot
  }

  subscribe(listener: (snapshot: StyleSnapshot) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Writes the commented starter file when style.toml does not exist yet. Returns whether it wrote one. */
  ensureStarter(values: { theme?: string; mode?: string } = {}) {
    if (existsSync(this.paths.file)) return false
    mkdirSync(path.dirname(this.paths.file), { recursive: true })
    writeFileSync(this.paths.file, starter({ mode: values.mode, theme: values.theme }))
    this.readStyle()
    this.emit()
    return true
  }

  /** Sets `[section] key = value` (or top-level `key = value` when `section` is `undefined`) in style.toml and reloads. */
  set(section: string | undefined, key: string, value: TomlValue) {
    this.apply([{ section, key, value }])
  }

  /** Removes `[section] key` (or top-level `key`) from style.toml so it falls back to preset/defaults, and reloads. */
  unset(section: string | undefined, key: string) {
    this.apply([{ section, key, value: undefined }])
  }

  /** Applies a batch of style.toml edits in a single write, keeping comments and layout, and reloads once. */
  apply(changes: readonly StyleChange[]) {
    if (changes.length === 0) return
    mkdirSync(path.dirname(this.paths.file), { recursive: true })
    let text = existsSync(this.paths.file) ? readFileSync(this.paths.file, "utf8") : starter()
    for (const change of changes) {
      text =
        change.value === undefined
          ? unsetValue(text, change.section, change.key)
          : setValue(text, change.section, change.key, change.value)
    }
    writeFileSync(this.paths.file, text)
    this.readStyle()
    this.emit()
  }

  /** Whether style.toml sets `[section] key` (or top-level `key`) itself. */
  has(section: string | undefined, key: string) {
    return locate(this.source, section, key) !== undefined
  }

  watch() {
    if (this.watching || this.closed) return
    this.watching = true
    const config = path.dirname(this.paths.file)
    mkdirSync(config, { recursive: true })
    this.watchers.push(
      safeWatch(config, (_event, name) => {
        if (name === null || name === path.basename(this.paths.file)) this.schedule("style", () => this.readStyle())
        if (name === null || name === path.basename(this.paths.themes)) this.watchThemesDirectory(true)
        if (name === null || name === path.basename(this.paths.presets)) this.watchPresetsDirectory(true)
      }),
    )
    this.watchThemesDirectory(false)
    this.watchPresetsDirectory(false)
    // `omarchy theme set` replaces the theme directory (rm -rf, then mv), so watch its parent for the swap, the
    // directory itself for edits in place, and poll colors.toml as a backstop for anything inotify misses.
    const omarchyParent = path.dirname(this.paths.omarchy)
    if (existsSync(omarchyParent)) {
      this.watchers.push(
        safeWatch(omarchyParent, (_event, name) => {
          if (name === null || name === path.basename(this.paths.omarchy)) this.schedule("themes", () => this.readThemes())
        }),
      )
    }
    this.watchOmarchyDirectory()
    this.poll(path.join(this.paths.omarchy, "colors.toml"))
    this.poll(this.paths.file, "style")
  }

  close() {
    this.closed = true
    this.watching = false
    for (const watcher of this.watchers) watcher?.close()
    this.watchers.length = 0
    this.themesWatcher?.close()
    this.themesWatcher = undefined
    this.presetsWatcher?.close()
    this.presetsWatcher = undefined
    this.omarchyWatcher?.close()
    this.omarchyWatcher = undefined
    for (const { file, listener } of this.polled) unwatchFile(file, listener)
    this.polled.length = 0
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.listeners.clear()
  }

  private watchThemesDirectory(reload: boolean) {
    this.themesWatcher?.close()
    this.themesWatcher = existsSync(this.paths.themes)
      ? safeWatch(this.paths.themes, () => this.schedule("themes", () => this.readThemes()))
      : undefined
    if (reload) this.schedule("themes", () => this.readThemes())
  }

  private watchPresetsDirectory(reload: boolean) {
    this.presetsWatcher?.close()
    this.presetsWatcher = existsSync(this.paths.presets)
      ? safeWatch(this.paths.presets, () => this.schedule("presets", () => this.readPresets()))
      : undefined
    if (reload) this.schedule("presets", () => this.readPresets())
  }

  private watchOmarchyDirectory() {
    this.omarchyWatcher?.close()
    this.omarchyWatcher = existsSync(this.paths.omarchy)
      ? safeWatch(this.paths.omarchy, (_event, name) => {
          if (name === null || name === "colors.toml" || name === "light.mode") this.schedule("themes", () => this.readThemes())
        })
      : undefined
  }

  private poll(file: string, kind: "themes" | "style" = "themes") {
    const listener = (current: Stats, previous: Stats) => {
      if (current.mtimeMs === previous.mtimeMs && current.ino === previous.ino && current.size === previous.size) return
      this.schedule(kind, () => (kind === "style" ? this.readStyle() : this.readThemes()))
    }
    this.polled.push({ file, listener })
    watchFile(file, { interval: 1000, persistent: false }, listener)
  }

  private schedule(kind: string, run: () => void) {
    if (this.closed) return
    const pending = this.timers.get(kind)
    if (pending) clearTimeout(pending)
    this.timers.set(
      kind,
      setTimeout(() => {
        this.timers.delete(kind)
        if (this.closed) return
        if (kind === "themes") this.watchOmarchyDirectory()
        run()
        this.emit()
      }, this.delay),
    )
  }

  private emit() {
    for (const listener of this.listeners) listener(this.snapshot)
  }

  /** Reads presets/*.toml and re-evaluates style.toml against them. */
  readPresets(reloadStyle = true) {
    const presets: Record<string, StylePatch> = {}
    const presetIssues: (Issue & { file: string })[] = []
    let entries: string[] = []
    try {
      entries = readdirSync(this.paths.presets).filter((name) => name.endsWith(".toml")).sort()
    } catch {}
    for (const entry of entries) {
      const file = path.join(this.paths.presets, entry)
      const name = path.basename(entry, ".toml")
      try {
        if (!statSync(file).isFile()) continue
        const result = readPresetFile(file)
        if (result.patch) presets[name] = result.patch
        else if (Object.hasOwn(this.snapshot.presets, name)) presets[name] = this.snapshot.presets[name]!
        presetIssues.push(...result.issues)
      } catch (error) {
        if (Object.hasOwn(this.snapshot.presets, name)) presets[name] = this.snapshot.presets[name]!
        presetIssues.push({ kind: "error", file, message: String((error as Error).message ?? error) })
      }
    }
    this.snapshot = { ...this.snapshot, presets, presetIssues, presetRevision: this.snapshot.presetRevision + 1 }
    if (reloadStyle) this.readStyle(true)
  }

  /** Reads style.toml. A syntax error keeps the previous style; an invalid value keeps its previous or default value. */
  readStyle(force = false) {
    const file = this.paths.file
    let text = ""
    try {
      text = readFileSync(file, "utf8")
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code !== "ENOENT") {
        this.update({ issues: [{ kind: "error", file, message: String((error as Error).message ?? error) }] })
        return
      }
    }
    if (!force && text === this.source && this.snapshot.revision > 0) return
    this.source = text
    const parsed = parseToml(text)
    if ("error" in parsed) {
      this.update({ issues: [{ kind: "error", file, line: parsed.line, message: parsed.error }] })
      return
    }
    const previous = this.snapshot.style
    const hasPrevious = this.snapshot.revision > 0
    const locateKey = (section: string | undefined, key: string) => locate(text, section, key)
    const result = validate(parsed.value, locateKey, this.snapshot.presets)
    let style = result.style
    // Keep what worked before for a value that is now invalid (only after an initial style has loaded, so initial load
    // keeps preset defaults instead of overwriting them with opencode defaults).
    if (hasPrevious) {
      const presetError = result.issues.some((issue) => issue.kind === "error" && issue.message.startsWith("preset "))
      if (presetError) {
        style = validate({ ...parsed.value, preset: previous.preset }, locateKey, this.snapshot.presets).style
      }
      const next = style as unknown as Record<string, Record<string, unknown>>
      const prev = previous as unknown as Record<string, Record<string, unknown>>
      for (const issue of result.issues) {
        if (issue.kind !== "error") continue
        const sectionMatch = /^\[([a-z_]+)\] must be a table$/.exec(issue.message)
        if (sectionMatch) {
          const section = sectionMatch[1]!
          if (prev[section] !== undefined) next[section] = structuredClone(prev[section])
          continue
        }
        const match = /^([a-z_]+)\.([a-z_]+) /.exec(issue.message)
        if (!match) continue
        const [, section, key] = match
        const before = prev[section!]?.[key!]
        if (before !== undefined) next[section!]![key!] = structuredClone(before)
      }
    }
    this.update({ style, issues: result.issues.map((issue) => ({ ...issue, file })) })
  }

  /** Reads the Omarchy palette and themes/*.toml. */
  readThemes() {
    const themes: Record<string, PaletteTheme> = {}
    const themeIssues: { file: string; message: string }[] = []
    const accent = this.snapshot.style.colors.accent || undefined
    const omarchy = path.join(this.paths.omarchy, "colors.toml")
    // While `omarchy theme set` swaps the directory, keep the last palette instead of flashing another theme.
    const previous = this.snapshot.themes.omarchy
    if (!existsSync(omarchy) && previous) themes.omarchy = previous
    if (existsSync(omarchy)) {
      try {
        themes.omarchy = readPaletteTheme(omarchy, accent)
      } catch (error) {
        themeIssues.push({ file: omarchy, message: (error as Error).message })
      }
    }
    let entries: string[] = []
    try {
      entries = readdirSync(this.paths.themes).filter((name) => name.endsWith(".toml")).sort()
    } catch {}
    for (const entry of entries) {
      const file = path.join(this.paths.themes, entry)
      try {
        if (!statSync(file).isFile()) continue
        themes[path.basename(entry, ".toml")] = readPaletteTheme(file, accent)
      } catch (error) {
        themeIssues.push({ file, message: (error as Error).message })
      }
    }
    this.snapshot = { ...this.snapshot, themes, themeIssues }
  }

  private update(patch: Partial<StyleSnapshot>) {
    const accent = this.snapshot.style.colors.accent
    this.snapshot = { ...this.snapshot, ...patch, revision: this.snapshot.revision + 1 }
    // The accent override feeds the palette themes.
    if (patch.style && patch.style.colors.accent !== accent) this.readThemes()
  }
}
