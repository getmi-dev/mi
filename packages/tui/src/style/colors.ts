// Mi: [colors] overrides on top of any theme, and palette names for themes that have no palette.
import { RGBA } from "@opentui/core"
import type { ResolvedTheme, SurfaceName } from "@opencode/theme/tui"
import type { Style } from "./schema"
import { paletteColor } from "./palette"

export type StyleColors = Partial<Record<keyof Style["colors"], RGBA>>

const TOKEN_KEYS = [
  "text",
  "muted",
  "background",
  "panel",
  "border",
  "selection",
  "assistant_text",
  "diff_added",
  "diff_removed",
  "markdown_heading",
  "link",
  "code",
  "error",
  "warning",
  "success",
  "info",
] as const

/** A palette for resolving names like "accent" or "blue" against a theme that was not made from one. */
export function derivePalette(theme: ResolvedTheme): Record<string, string> {
  const hex = (color: RGBA) =>
    `#${color
      .toInts()
      .slice(0, 3)
      .map((part) => part.toString(16).padStart(2, "0"))
      .join("")}`
  const palette: Record<string, string> = {
    foreground: hex(theme.text.base),
    muted: hex(theme.text.muted),
    background: hex(theme.background.base),
    selection: hex(theme.background.selection),
    accent: hex(theme.text.action.primary.selected),
    red: hex(theme.text.feedback.error.base),
    yellow: hex(theme.text.feedback.warning.base),
    green: hex(theme.text.feedback.success.base),
    cyan: hex(theme.text.feedback.info.base),
    blue: hex(theme.syntax.function),
    magenta: hex(theme.syntax.keyword),
    orange: hex(theme.syntax.number),
  }
  for (const hue of ["red", "yellow", "green", "cyan", "blue", "magenta"]) palette[`bright_${hue}`] = palette[hue]!
  return palette
}

/** Resolves every set [colors] value to a color; unset or unknown names are left out. */
export function resolveStyleColors(colors: Style["colors"], palette: Record<string, string>): StyleColors {
  const result: StyleColors = {}
  for (const [key, value] of Object.entries(colors)) {
    if (key === "theme" || key === "mode" || typeof value !== "string" || !value) continue
    const hex = paletteColor(palette, value)
    if (hex) result[key as keyof StyleColors] = RGBA.fromHex(hex)
  }
  return result
}

/** The theme with token-level [colors] overrides applied; the same object when there are none. */
export function overlayTheme(theme: ResolvedTheme, colors: StyleColors): ResolvedTheme {
  if (!TOKEN_KEYS.some((key) => colors[key])) return theme
  const c = colors
  const feedback = (kind: "error" | "warning" | "success" | "info") =>
    c[kind] ? { ...theme.text.feedback[kind], base: c[kind]! } : theme.text.feedback[kind]
  const surfaces = new Map<SurfaceName, ResolvedTheme>()
  return {
    ...theme,
    text: {
      ...theme.text,
      base: c.text ?? theme.text.base,
      muted: c.muted ?? theme.text.muted,
      feedback: { error: feedback("error"), warning: feedback("warning"), success: feedback("success"), info: feedback("info") },
    },
    background: {
      ...theme.background,
      base: c.background ?? theme.background.base,
      selection: c.selection ?? theme.background.selection,
      raised: { ...theme.background.raised, base: c.panel ?? theme.background.raised.base },
    },
    border: { ...theme.border, base: c.border ?? theme.border.base },
    diff: {
      ...theme.diff,
      text: { ...theme.diff.text, added: c.diff_added ?? theme.diff.text.added, removed: c.diff_removed ?? theme.diff.text.removed },
    },
    markdown: {
      ...theme.markdown,
      text: c.assistant_text ?? theme.markdown.text,
      heading: c.markdown_heading ?? theme.markdown.heading,
      link: c.link ?? theme.markdown.link,
      linkText: c.link ?? theme.markdown.linkText,
      code: c.code ?? theme.markdown.code,
    },
    surface(name) {
      const cached = surfaces.get(name)
      if (cached) return cached
      const view = overlayTheme(theme.surface(name), colors)
      surfaces.set(name, view)
      return view
    },
  }
}
