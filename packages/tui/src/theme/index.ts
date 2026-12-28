import { parseThemeDocument, type ThemeDocument } from "@opencode/theme/tui"
import { DEFAULT_THEMES } from "./themes"

export { DEFAULT_THEMES } from "./themes"

export type ThemeDocumentSource = Record<string, unknown>

let customThemes: Record<string, ThemeDocumentSource> = {}
// Mi: themes generated from Omarchy-style palettes ("omarchy", themes/<name>.toml).
let styleThemes: Record<string, ThemeDocumentSource> = {}
let systemTheme: ThemeDocumentSource | undefined
const listeners = new Set<(themes: Record<string, ThemeDocumentSource>) => void>()
const parsed = new WeakMap<object, ThemeDocument>()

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
    system: layers.system ?? themes.system ?? DEFAULT_THEMES.mi!,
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
  return "base" in source
}

export function parseTheme(source: ThemeDocumentSource, name = "theme"): ThemeDocument {
  const cached = parsed.get(source)
  if (cached) return cached

  const document = parseThemeDocument(source, name)
  parsed.set(source, document)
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
