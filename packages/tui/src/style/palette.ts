// Mi: Omarchy colors.toml palettes and the native v2 ThemeDocuments generated from them.
//
// The key cascade mirrors Omarchy's `omarchy-theme-color` (legacy names, ANSI fallbacks, derived shades), so a palette
// resolves here as it does for Omarchy's own templates.
import type { ThemeDocument } from "@opencode/theme/tui"

export type Palette = Readonly<Record<string, string>> & { readonly mode: "dark" | "light" }

const HEX6 = /^#[0-9a-fA-F]{6}$/

/** Resolves a colors.toml table into a full palette, or throws when it has no usable background and foreground. */
export function resolvePalette(raw: Record<string, unknown>, options: { lightModeFile?: boolean } = {}): Palette {
  const colors: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") continue
    if (key === "mode" || key === "theme_type") {
      colors[key] = value.trim()
      continue
    }
    const normalized = normalize(value)
    if (HEX6.test(normalized)) colors[key] = normalized
  }
  const alias = (key: string, from: string) => {
    if (!colors[key] && colors[from]) colors[key] = colors[from]!
  }
  const legacyPalette: Record<string, string> = {
    background: "bg",
    dark_background: "dark_bg",
    darker_background: "darker_bg",
    lighter_background: "lighter_bg",
    foreground: "fg",
    dark_foreground: "dark_fg",
    light_foreground: "light_fg",
    bright_foreground: "bright_fg",
  }
  for (const [key, from] of Object.entries(legacyPalette)) alias(key, from)
  alias("background", "color0")
  alias("foreground", "color7")
  const ansi: Record<string, string> = {
    red: "color1",
    green: "color2",
    yellow: "color3",
    blue: "color4",
    magenta: "color5",
    cyan: "color6",
    bright_red: "color9",
    bright_green: "color10",
    bright_yellow: "color11",
    bright_blue: "color12",
    bright_magenta: "color13",
    bright_cyan: "color14",
  }
  for (const [key, from] of Object.entries(ansi)) alias(key, from)
  alias("magenta", "purple")
  alias("bright_magenta", "bright_purple")
  if (!HEX6.test(colors.background ?? "") || !HEX6.test(colors.foreground ?? "")) {
    throw new Error("colors.toml needs hex background and foreground colors")
  }
  const bg = colors.background!
  const fg = colors.foreground!
  colors.light_foreground ||= colors.color7 || fg
  colors.bright_foreground ||= colors.color15 || fg
  colors.lighter_background ||= colors.color0 || bg
  colors.dark_foreground ||= colors.color8 || fg
  colors.muted ||= colors.color8 || colors.dark_foreground
  colors.selection ||= colors.selection_background || colors.color8 || bg
  colors.selection_background ||= colors.selection
  colors.selection_foreground ||= colors.bright_foreground
  for (const hue of ["red", "yellow", "green", "cyan", "blue", "magenta"]) colors[hue] ||= fallbackHue(hue)
  colors.orange ||= colors.yellow!
  colors.brown ||= mix(colors.orange, "#000000", 0.5)
  colors.dark_background ||= mix(bg, "#000000", 0.25)
  colors.darker_background ||= mix(bg, "#000000", 0.5)
  for (const hue of ["red", "yellow", "green", "cyan", "blue", "magenta"]) {
    colors[`bright_${hue}`] ||= mix(colors[hue]!, "#ffffff", 0.2)
  }
  colors.accent ||= colors.color4 || colors.blue!
  colors.text = fg
  const declared = colors.mode === "light" || colors.mode === "dark" ? colors.mode : undefined
  const legacy = colors.theme_type === "light" || colors.theme_type === "dark" ? colors.theme_type : undefined
  const mode = declared ?? legacy ?? (options.lightModeFile ? "light" : luminanceSum(bg) > 382 ? "light" : "dark")
  return { ...colors, mode } as Palette
}

function fallbackHue(name: string) {
  return { red: "#cc6666", yellow: "#d7af5f", green: "#87af5f", cyan: "#5fafaf", blue: "#5f87d7", magenta: "#af87d7" }[name]!
}

/** A color value from style.toml or a theme's [overrides]: hex, or a palette name. */
export function paletteColor(palette: Record<string, string> | undefined, value: string): string | undefined {
  if (!value) return
  if (value.startsWith("#")) {
    const normalized = normalize(value)
    return HEX6.test(normalized) ? normalized : undefined
  }
  const key = value === "text" ? "foreground" : value
  const resolved = palette?.[key]
  return resolved && HEX6.test(resolved) ? resolved : undefined
}

export function hueScale(base: string, bg: string, fg: string) {
  return {
    "100": mix(base, fg, 0.72),
    "200": mix(base, fg, 0.45),
    "300": mix(base, fg, 0.28),
    "400": base,
    "500": mix(bg, base, 0.62),
    "600": mix(bg, base, 0.34),
    "700": mix(bg, base, 0.22),
    "800": mix(bg, base, 0.14),
    "900": mix(bg, base, 0.08),
  }
}

/** Maps a palette to a native v2 ThemeDocument with readable contrast for text, muted text, and borders. */
export function paletteTheme(palette: Palette, overrides: Record<string, string> = {}): ThemeDocument {
  const p = palette
  const bg = p.background!
  const fg = p.foreground!
  const dark = p.mode === "dark"
  const surface = (amount: number) => mix(bg, fg, amount)
  // Omarchy's own "muted" is often a comment gray; keep secondary text readable.
  const textMuted = readable(bg, fg, 0.6, 4.5)
  const comment = contrast(p.muted!, bg) >= 2.6 ? p.muted! : readable(bg, fg, 0.42, 2.6)
  const tintAmount = dark ? 0.16 : 0.2
  const tokens: Record<string, string> = {
    primary: p.accent!,
    secondary: p.magenta!,
    accent: p.accent!,
    error: p.red!,
    warning: p.yellow!,
    success: p.green!,
    info: p.cyan!,
    text: fg,
    textMuted,
    selectedListItemText: bg,
    background: bg,
    backgroundPanel: surface(dark ? 0.06 : 0.05),
    backgroundElement: surface(dark ? 0.11 : 0.09),
    border: surface(dark ? 0.22 : 0.25),
    borderActive: surface(dark ? 0.32 : 0.35),
    diffAdded: p.green!,
    diffRemoved: p.red!,
    diffContext: textMuted,
    diffHunkHeader: p.blue!,
    diffHighlightAdded: p.bright_green!,
    diffHighlightRemoved: p.bright_red!,
    diffAddedBg: mix(bg, p.green!, tintAmount),
    diffRemovedBg: mix(bg, p.red!, tintAmount),
    diffContextBg: surface(dark ? 0.06 : 0.05),
    diffLineNumber: textMuted,
    diffAddedLineNumberBg: mix(bg, p.green!, tintAmount * 0.7),
    diffRemovedLineNumberBg: mix(bg, p.red!, tintAmount * 0.7),
    markdownText: fg,
    markdownHeading: p.accent!,
    markdownLink: p.blue!,
    markdownLinkText: p.cyan!,
    markdownCode: p.green!,
    markdownBlockQuote: p.yellow!,
    markdownEmph: p.yellow!,
    markdownStrong: p.orange!,
    markdownHorizontalRule: comment,
    markdownListItem: p.accent!,
    markdownListEnumeration: p.cyan!,
    markdownImage: p.blue!,
    markdownImageText: p.cyan!,
    markdownCodeBlock: fg,
    syntaxComment: comment,
    syntaxKeyword: p.magenta!,
    syntaxFunction: p.blue!,
    syntaxVariable: fg,
    syntaxString: p.green!,
    syntaxNumber: p.orange!,
    syntaxType: p.yellow!,
    syntaxOperator: p.cyan!,
    syntaxPunctuation: textMuted,
  }
  for (const [key, value] of Object.entries(overrides)) {
    const token = camel(key)
    const color = paletteColor(p, value)
    if (token in tokens && color) tokens[token] = color
  }

  const baseBg = tokens.background!
  const baseFg = tokens.text!
  const panel = tokens.backgroundPanel!
  const element = tokens.backgroundElement!
  const raisedMax = mix(baseBg, baseFg, dark ? 0.18 : 0.16)
  const primary = tokens.primary!
  const secondary = tokens.secondary!
  const accent = tokens.accent!

  const neutral = {
    "100": baseFg,
    "200": tokens.textMuted!,
    "300": comment,
    "400": tokens.border!,
    "500": raisedMax,
    "600": element,
    "700": panel,
    "800": mix(baseBg, baseFg, dark ? 0.03 : 0.025),
    "900": baseBg,
  }

  const modeBlock = {
    hue: {
      gray: neutral,
      primary: hueScale(primary, baseBg, baseFg),
      accent: hueScale(accent, baseBg, baseFg),
      interactive: "$hue.primary",
      neutral: "$hue.gray",
      red: hueScale(tokens.error!, baseBg, baseFg),
      orange: hueScale(tokens.syntaxNumber!, baseBg, baseFg),
      yellow: hueScale(tokens.warning!, baseBg, baseFg),
      green: hueScale(tokens.success!, baseBg, baseFg),
      cyan: hueScale(tokens.info!, baseBg, baseFg),
      blue: hueScale(tokens.syntaxFunction!, baseBg, baseFg),
      purple: hueScale(secondary, baseBg, baseFg),
    },
  }

  return {
    base: {
      categorical: ["primary", "purple", "green", "yellow", "blue", "cyan", "red"],
      text: {
        base: "$hue.neutral.100",
        muted: "$hue.neutral.200",
        faint: "$hue.neutral.300",
        action: {
          primary: {
            base: "$text.base",
            $disabled: "$text.faint",
            $focused: "$text.base",
            $selected: "$hue.interactive.400",
          },
          secondary: {
            base: "$text.muted",
            $hovered: "$text.base",
            $focused: "$hue.interactive.200",
          },
          destructive: {
            base: tokens.selectedListItemText!,
            $disabled: "$text.faint",
          },
        },
        formfield: {
          base: "$text.base",
          $hovered: "$hue.interactive.400",
          $focused: "$hue.interactive.400",
          $pressed: "$hue.interactive.400",
          $disabled: "$text.faint",
          $selected: "$hue.interactive.400",
        },
        feedback: {
          error: { base: tokens.error! },
          warning: { base: tokens.warning! },
          success: { base: tokens.success! },
          info: { base: tokens.info! },
        },
      },
      background: {
        base: "$hue.neutral.900",
        raised: {
          base: "$hue.neutral.700",
          high: "$hue.neutral.600",
          max: "$hue.neutral.500",
        },
        action: {
          primary: {
            base: "transparent",
            $hovered: "$hue.neutral.700",
            $focused: "$hue.interactive.600",
            $selected: "transparent",
          },
          secondary: { base: "transparent" },
          destructive: { base: tokens.error! },
        },
        formfield: { base: "$background.base" },
        feedback: {
          error: { base: "$background.base" },
          warning: { base: "$background.base" },
          success: { base: "$background.base" },
          info: { base: "$background.base" },
        },
      },
      border: { base: tokens.border! },
      scrollbar: { base: tokens.borderActive! },
      diff: {
        text: {
          added: tokens.diffAdded!,
          removed: tokens.diffRemoved!,
          context: tokens.diffContext!,
          hunkHeader: tokens.diffHunkHeader!,
        },
        background: {
          added: tokens.diffAddedBg!,
          removed: tokens.diffRemovedBg!,
          context: tokens.diffContextBg!,
        },
        highlight: {
          added: tokens.diffHighlightAdded!,
          removed: tokens.diffHighlightRemoved!,
        },
        lineNumber: {
          text: tokens.diffLineNumber!,
          background: {
            added: tokens.diffAddedLineNumberBg!,
            removed: tokens.diffRemovedLineNumberBg!,
          },
        },
      },
      syntax: {
        comment: tokens.syntaxComment!,
        keyword: tokens.syntaxKeyword!,
        function: tokens.syntaxFunction!,
        variable: tokens.syntaxVariable!,
        string: tokens.syntaxString!,
        number: tokens.syntaxNumber!,
        type: tokens.syntaxType!,
        operator: tokens.syntaxOperator!,
        punctuation: tokens.syntaxPunctuation!,
      },
      markdown: {
        text: tokens.markdownText!,
        heading: tokens.markdownHeading!,
        link: tokens.markdownLink!,
        linkText: tokens.markdownLinkText!,
        code: tokens.markdownCode!,
        blockQuote: tokens.markdownBlockQuote!,
        emphasis: tokens.markdownEmph!,
        strong: tokens.markdownStrong!,
        horizontalRule: tokens.markdownHorizontalRule!,
        listItem: tokens.markdownListItem!,
        listEnumeration: tokens.markdownListEnumeration!,
        image: tokens.markdownImage!,
        imageText: tokens.markdownImageText!,
        codeBlock: tokens.markdownCodeBlock!,
      },
      "@dialog": {
        background: {
          base: "$background.raised.base",
          action: {
            primary: { $hovered: "$background.raised.max" },
            secondary: { $hovered: "$background.raised.max" },
          },
        },
      },
    },
    ...(dark ? { dark: modeBlock } : { light: modeBlock }),
  } as unknown as ThemeDocument
}

export function camel(key: string) {
  return key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
}

// ── Color math ──────────────────────────────────────────────────────────────────────────────────

function normalize(value: string) {
  const trimmed = value.trim()
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    return `#${[...trimmed.slice(1)].map((char) => char + char).join("")}`.toLowerCase()
  }
  return /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(trimmed) ? trimmed.slice(0, 7).toLowerCase() : trimmed
}

function rgb(hexColor: string): [number, number, number] {
  const value = Number.parseInt(hexColor.slice(1, 7), 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

function hex(r: number, g: number, b: number) {
  return `#${[r, g, b].map((part) => Math.round(Math.min(255, Math.max(0, part))).toString(16).padStart(2, "0")).join("")}`
}

/** Mixes `to` into `from` by `amount` (0 → from, 1 → to). */
export function mix(from: string, to: string, amount: number) {
  const [r1, g1, b1] = rgb(from)
  const [r2, g2, b2] = rgb(to)
  return hex(r1 + (r2 - r1) * amount, g1 + (g2 - g1) * amount, b1 + (b2 - b1) * amount)
}

function luminanceSum(hexColor: string) {
  const [r, g, b] = rgb(hexColor)
  return r + g + b
}

function relative(hexColor: string) {
  const channel = (value: number) => {
    const c = value / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = rgb(hexColor)
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** WCAG contrast ratio. */
export function contrast(a: string, b: string) {
  const [high, low] = [relative(a), relative(b)].sort((x, y) => y - x) as [number, number]
  return (high + 0.05) / (low + 0.05)
}

/** The first mix of background toward foreground, from `start`, that reaches `ratio` against the background. */
function readable(bg: string, fg: string, start: number, ratio: number) {
  for (let amount = start; amount < 1; amount += 0.04) {
    const color = mix(bg, fg, amount)
    if (contrast(color, bg) >= ratio) return color
  }
  return fg
}
