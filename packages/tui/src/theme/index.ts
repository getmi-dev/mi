import {
  migrateV1,
  migrateV1NewDesigns,
  parseThemeDocument,
  type ThemeDocument,
} from "@opencode/theme/tui"
import { resolveThemeColors } from "./resolve"
import { DEFAULT_THEMES, type Theme, type ThemeV1Json } from "./v1"

export { DEFAULT_THEMES, type Theme, type ThemeV1Json } from "./v1"

export type ThemeDocumentSource = Record<string, unknown>

let customThemes: Record<string, ThemeDocumentSource> = {}
// Mi: themes generated from Omarchy-style palettes ("omarchy", themes/<name>.toml).
let styleThemes: Record<string, ThemeDocumentSource> = {}
let systemTheme: ThemeDocumentSource | undefined
const listeners = new Set<(themes: Record<string, ThemeDocumentSource>) => void>()
const parsed = { current: new WeakMap<object, ThemeDocument>(), newDesigns: new WeakMap<object, ThemeDocument>() }

export function filterThemeSources(themes: Record<string, unknown>): Record<string, ThemeDocumentSource> {
  return Object.fromEntries(
    Object.entries(themes).filter((entry): entry is [string, ThemeDocumentSource] => isThemeSource(entry[1])),
  )
}

export function buildThemeMap(
  layers: {
    style?: Record<string, ThemeDocumentSource>
    custom?: Record<string, ThemeDocumentSource>
    system?: ThemeDocumentSource
  } = {},
): Record<string, ThemeDocumentSource> {
  // Priority: defaults < palette themes < custom files < generated system.
  const themes: Record<string, ThemeDocumentSource> = {
    ...DEFAULT_THEMES,
    ...layers.style,
    ...layers.custom,
  }
  return {
    ...themes,
    system: layers.system ?? themes.system ?? themes.mi!,
  }
}

function listThemes(): Record<string, ThemeDocumentSource> {
  return buildThemeMap({ style: styleThemes, custom: customThemes, system: systemTheme })
}

function syncThemes() {
  const themes = listThemes()
  for (const listener of listeners) listener(themes)
}

export function allThemes() {
  return listThemes()
}

export function isThemeSource(source: unknown): source is ThemeDocumentSource {
  if (typeof source !== "object" || source === null || Array.isArray(source)) return false
  return "theme" in source || "base" in source
}

import type { ColorValue, ThemeColor } from "./v1"

type HexColor = `#${string}`

const OPTIONAL_V1_KEYS = new Set<string>(["selectedListItemText", "backgroundMenu", "thinkingOpacity"])

let v1Defaults: Record<string, { dark: HexColor; light: HexColor }> | undefined

function rgbaToHex(color: { toInts(): [number, number, number, number] }): HexColor {
  const [r, g, b, a] = color.toInts()
  const hex = (n: number) => n.toString(16).padStart(2, "0")
  return (a < 255 ? `#${hex(r)}${hex(g)}${hex(b)}${hex(a)}` : `#${hex(r)}${hex(g)}${hex(b)}`) as HexColor
}

function defaultV1Colors(): Record<string, { dark: HexColor; light: HexColor }> {
  if (v1Defaults) return v1Defaults
  const base = DEFAULT_THEMES.mi!
  const dark = resolveThemeColors(base, "dark").theme
  const light = resolveThemeColors(base, "light").theme
  const map: Record<string, { dark: HexColor; light: HexColor }> = {}
  for (const key of Object.keys(base.theme)) {
    if (OPTIONAL_V1_KEYS.has(key)) continue
    const token = key as ThemeColor
    map[key] = {
      dark: rgbaToHex(dark[token]),
      light: rgbaToHex(light[token]),
    }
  }
  v1Defaults = map
  return map
}

function completeV1Theme(source: ThemeV1Json, name = "theme"): ThemeV1Json {
  const rawTheme = (source as { theme?: unknown }).theme
  if (!rawTheme || typeof rawTheme !== "object" || Array.isArray(rawTheme)) {
    throw new Error(`Invalid theme: ${name}`)
  }
  const input = rawTheme as Record<string, unknown>
  const defaults = defaultV1Colors()
  let changed = false
  const completed: Record<string, unknown> = { ...input }

  for (const [key, fallback] of Object.entries(defaults)) {
    const value = completed[key]
    if (value === undefined) {
      completed[key] = fallback
      changed = true
      continue
    }
    // Fill a partial dark/light variant object so migration never dereferences an undefined mode color.
    if (value !== null && typeof value === "object" && !Array.isArray(value) && ("dark" in value || "light" in value)) {
      const variant = value as { dark?: ColorValue; light?: ColorValue }
      if (variant.dark === undefined || variant.light === undefined) {
        completed[key] = {
          dark: variant.dark ?? variant.light ?? fallback.dark,
          light: variant.light ?? variant.dark ?? fallback.light,
        }
        changed = true
      }
    }
  }

  return changed ? ({ ...source, theme: completed } as ThemeV1Json) : source
}

export function parseTheme(source: ThemeDocumentSource, name = "theme", options: { newDesigns?: boolean } = {}) {
  const cache = options.newDesigns ? parsed.newDesigns : parsed.current
  const cached = cache.get(source)
  if (cached) return cached

  const migrate = options.newDesigns ? migrateV1NewDesigns : migrateV1
  const document = "theme" in source ? migrate(completeV1Theme(source as ThemeV1Json, name)) : parseThemeDocument(source, name)

  cache.set(source, document)
  return document
}

export function subscribeThemes(listener: (themes: Record<string, ThemeDocumentSource>) => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setCustomThemes(themes: Record<string, unknown>) {
  customThemes = filterThemeSources(themes)
  syncThemes()
}

/** Mi: replaces the palette themes. */
export function setStyleThemes(themes: Record<string, ThemeDocumentSource>) {
  styleThemes = themes
  syncThemes()
}

export function setSystemTheme(theme: ThemeDocumentSource | undefined) {
  systemTheme = theme
  syncThemes()
}

export function hasTheme(name: string) {
  if (!name) return false
  return allThemes()[name] !== undefined
}

export function resolveTheme(theme: ThemeV1Json, mode: "dark" | "light"): Theme {
  const resolved = resolveThemeColors(completeV1Theme(theme), mode)
  return {
    ...resolved.theme,
    _hasSelectedListItemText: resolved.hasSelectedListItemText,
    thinkingOpacity: resolved.thinkingOpacity,
  }
}
