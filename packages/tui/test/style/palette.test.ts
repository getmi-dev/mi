import { describe, expect, test } from "bun:test"
import path from "node:path"
import { RGBA } from "@opentui/core"
import { resolveThemeDocument, themeModes } from "@opencode/theme/tui"
import { parseTheme } from "../../src/theme"
import { readPaletteTheme } from "../../src/style/load"
import { contrast, paletteColor, resolvePalette } from "../../src/style/palette"

const fixture = (name: string) => path.join(import.meta.dir, "fixtures", `${name}.toml`)
const hex = (color: RGBA) =>
  `#${color
    .toInts()
    .slice(0, 3)
    .map((part) => part.toString(16).padStart(2, "0"))
    .join("")}`

describe("Omarchy palettes", () => {
  test("a dark palette maps to a dark theme with its own colors", () => {
    const { palette, source } = readPaletteTheme(fixture("tokyo-night"))
    expect(palette.mode).toBe("dark")
    const document = parseTheme(source, "omarchy")
    expect(themeModes(document)).toEqual(["dark"])
    const theme = resolveThemeDocument(document, "dark")
    expect(hex(theme.background.base)).toBe("#1a1b26")
    expect(hex(theme.text.base)).toBe("#a9b1d6")
    expect(hex(theme.text.action.primary.selected)).toBe("#7aa2f7")
    expect(hex(theme.diff.text.added)).toBe("#9ece6a")
    expect(hex(theme.diff.text.removed)).toBe("#f7768e")
    expect(hex(theme.markdown.heading)).toBe("#7aa2f7")
    expect(hex(theme.syntax.keyword)).toBe("#ad8ee6")
  })

  test("a light palette maps to a light theme", () => {
    const { palette, source } = readPaletteTheme(fixture("catppuccin-latte"))
    expect(palette.mode).toBe("light")
    const document = parseTheme(source, "omarchy")
    expect(themeModes(document)).toEqual(["light"])
    expect(hex(resolveThemeDocument(document, "light").background.base)).toBe("#eff1f5")
  })

  test("text, muted text and borders stay readable", () => {
    for (const name of ["tokyo-night", "catppuccin-latte", "legacy"]) {
      const { palette, source } = readPaletteTheme(fixture(name))
      const resolved = resolveThemeDocument(parseTheme(source, name), palette.mode)
      const bg = hex(resolved.background.base)
      expect(contrast(hex(resolved.text.base), bg)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(hex(resolved.text.muted), bg)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(hex(resolved.border.base), bg)).toBeGreaterThan(1.3)
      expect(hex(resolved.diff.background.added)).not.toBe(bg)
    }
  })

  test("legacy colorN palettes resolve like omarchy-theme-color", () => {
    const { palette } = readPaletteTheme(fixture("legacy"))
    expect(palette).toMatchObject({
      mode: "dark",
      background: "#101010",
      foreground: "#e0e0e0",
      red: "#cc3333",
      accent: "#3366cc",
      muted: "#707070",
      orange: "#cccc33",
      // Derived shades: 25% and 50% toward black, 20% toward white.
      dark_background: "#0c0c0c",
      darker_background: "#080808",
      bright_red: "#d65c5c",
    })
  })

  test("mode falls back to the background's luminance and a light.mode file", () => {
    expect(resolvePalette({ background: "#fafafa", foreground: "#111111" }).mode).toBe("light")
    expect(resolvePalette({ background: "#202020", foreground: "#eeeeee" }, { lightModeFile: true }).mode).toBe("light")
    expect(() => resolvePalette({ accent: "#ffffff" })).toThrow()
  })

  test("[overrides] and the accent override take hex or palette names", () => {
    const base = readPaletteTheme(fixture("tokyo-night"))
    expect(paletteColor(base.palette, "text")).toBe("#a9b1d6")
    expect(paletteColor(base.palette, "nope")).toBeUndefined()
    expect(paletteColor(base.palette, "#xyz")).toBeUndefined()
    const accent = readPaletteTheme(fixture("tokyo-night"), "magenta")
    const resolved = resolveThemeDocument(parseTheme(accent.source, "omarchy"), "dark")
    expect(hex(resolved.text.action.primary.selected)).toBe("#ad8ee6")
    expect(hex(resolved.markdown.heading)).toBe("#ad8ee6")
  })

  test("drops invalid non-background/foreground hex entries before fallback resolution", () => {
    const palette = resolvePalette({
      background: "#1a1b26",
      foreground: "#a9b1d6",
      red: "not-a-hex",
      orange: "#zzz",
      color4: "invalid",
      mode: "dark",
    })
    for (const [key, value] of Object.entries(palette)) {
      if (key === "mode") continue
      expect(value).toMatch(/^#[0-9a-f]{6}$/)
      expect(value).not.toContain("NaN")
    }
  })
})
