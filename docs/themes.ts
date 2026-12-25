// Resolves the docs site's themes to CSS variables using the TUI's own theme code, so the site's colors match the
// terminal's.
import path from "node:path"
import { allThemes, parseTheme } from "../packages/tui/src/theme"

// The theme package is the TUI's dependency, not the repo root's.
const { resolveThemeDocument, themeModes } = await import(
  Bun.resolveSync("@opencode/theme/tui", path.join(import.meta.dir, "../packages/tui"))
)

type Mode = "dark" | "light"
export type SiteTheme = { name: string; modes: Partial<Record<Mode, Record<string, string>>> }

export const DEFAULT_THEME = "mi"

// Exclude the terminal-derived system theme from the docs site.
const EXCLUDED = new Set(["system"])

// CSS variable → path in OpenCode's resolved theme.
const TOKENS: Record<string, string> = {
  bg: "background.base",
  panel: "background.raised.base",
  element: "background.raised.high",
  selection: "background.selection",
  fg: "text.base",
  muted: "text.muted",
  border: "border.base",
  accent: "text.action.primary.selected",
  error: "text.feedback.error.base",
  warning: "text.feedback.warning.base",
  success: "text.feedback.success.base",
  info: "text.feedback.info.base",
  heading: "markdown.heading",
  link: "markdown.link",
  code: "markdown.code",
  strong: "markdown.strong",
  "diff-add": "diff.text.added",
  "diff-del": "diff.text.removed",
  "diff-add-bg": "diff.background.added",
  "diff-del-bg": "diff.background.removed",
  "syn-comment": "syntax.comment",
  "syn-keyword": "syntax.keyword",
  "syn-function": "syntax.function",
  "syn-string": "syntax.string",
  "syn-number": "syntax.number",
  "syn-type": "syntax.type",
  "syn-operator": "syntax.operator",
  "syn-punct": "syntax.punctuation",
}

function pick(resolved: unknown, dotted: string) {
  const value = dotted.split(".").reduce<any>((node, key) => node?.[key], resolved)
  if (typeof value?.r !== "number" || value.a === 0) return
  const byte = (channel: number) => Math.round(channel * 255).toString(16).padStart(2, "0")
  return `#${byte(value.r)}${byte(value.g)}${byte(value.b)}`
}

function resolve(source: Record<string, unknown>, name: string): SiteTheme["modes"] {
  const document = parseTheme(source as any, name)
  const modes: SiteTheme["modes"] = {}
  for (const mode of themeModes(document) as Mode[]) {
    const resolved = resolveThemeDocument(document, mode)
    const vars: Record<string, string> = {}
    for (const [cssVar, dotted] of Object.entries(TOKENS)) {
      const hex = pick(resolved, dotted)
      if (hex) vars[cssVar] = hex
    }
    modes[mode] = vars
  }
  return modes
}

export async function loadThemes(): Promise<SiteTheme[]> {
  const themes: SiteTheme[] = []
  for (const [name, source] of Object.entries(allThemes())) {
    if (EXCLUDED.has(name)) continue
    themes.push({ name, modes: resolve(source as Record<string, unknown>, name) })
  }
  themes.sort((a, b) => (a.name === DEFAULT_THEME ? -1 : b.name === DEFAULT_THEME ? 1 : a.name.localeCompare(b.name)))
  return themes
}

/** One rule per theme and mode: `[data-theme="x"][data-mode="dark"]`, plus single-mode themes for both modes. */
export function themeCss(themes: SiteTheme[]) {
  const block = (selector: string, vars: Record<string, string>) =>
    `${selector}{${Object.entries(vars)
      .map(([key, value]) => `--${key}:${value}`)
      .join(";")}}`
  const rules: string[] = []
  const fallback = themes.find((theme) => theme.name === DEFAULT_THEME)
  if (fallback?.modes.dark) rules.push(block(":root", fallback.modes.dark))
  if (fallback?.modes.light) rules.push(block(':root[data-mode="light"]', fallback.modes.light))
  for (const theme of themes) {
    const only = Object.keys(theme.modes).length === 1
    for (const [mode, vars] of Object.entries(theme.modes)) {
      const selector = only ? `[data-theme="${theme.name}"]` : `[data-theme="${theme.name}"][data-mode="${mode}"]`
      rules.push(block(selector, vars))
    }
  }
  return rules.join("\n")
}
