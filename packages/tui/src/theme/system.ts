import { RGBA, type TerminalColors } from "@opentui/core"
import type { ThemeDocument } from "@opencode/theme/tui"
import { ansiToRgba, tint } from "./color"
import { hueScale } from "../style/palette"

export function terminalMode(colors: TerminalColors): "dark" | "light" | undefined {
  const bg = colors.defaultBackground
  if (!bg) return
  const { r, g, b } = RGBA.fromHex(bg)
  return 0.299 * r + 0.587 * g + 0.114 * b > 0.5 ? "light" : "dark"
}

function toHex(color: RGBA): string {
  const [r, g, b] = color.toInts()
  return `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`
}

export function generateSystem(colors: TerminalColors, mode: "dark" | "light"): ThemeDocument {
  const bg = RGBA.fromHex(colors.defaultBackground ?? colors.palette[0]!)
  const fg = RGBA.fromHex(colors.defaultForeground ?? colors.palette[7]!)
  const isDark = mode === "dark"

  const col = (index: number) => {
    const value = colors.palette[index]
    if (value) return RGBA.fromHex(value)
    return ansiToRgba(index)
  }

  const grays = generateGrayScale(bg, isDark)
  const textMuted = generateMutedTextColor(bg, isDark)
  const ansiColors = {
    red: col(1),
    green: col(2),
    yellow: col(3),
    blue: col(4),
    magenta: col(5),
    cyan: col(6),
    redBright: col(9),
    greenBright: col(10),
  }

  const diffAlpha = isDark ? 0.22 : 0.14
  const diffAddedBg = tint(bg, ansiColors.green, diffAlpha)
  const diffRemovedBg = tint(bg, ansiColors.red, diffAlpha)
  const diffContextBg = grays[2]!
  const diffAddedLineNumberBg = tint(diffContextBg, ansiColors.green, diffAlpha)
  const diffRemovedLineNumberBg = tint(diffContextBg, ansiColors.red, diffAlpha)

  const bgHex = toHex(bg)
  const fgHex = toHex(fg)
  const cyanHex = toHex(ansiColors.cyan)
  const magentaHex = toHex(ansiColors.magenta)
  const redHex = toHex(ansiColors.red)
  const yellowHex = toHex(ansiColors.yellow)
  const greenHex = toHex(ansiColors.green)
  const blueHex = toHex(ansiColors.blue)
  const mutedHex = toHex(textMuted)

  const neutral = {
    "100": fgHex,
    "200": mutedHex,
    "300": toHex(grays[7]!),
    "400": toHex(grays[7]!),
    "500": toHex(grays[4]!),
    "600": toHex(grays[3]!),
    "700": toHex(grays[2]!),
    "800": toHex(grays[1]!),
    "900": bgHex,
  }

  const modeBlock = {
    hue: {
      gray: neutral,
      cyan: hueScale(cyanHex, bgHex, fgHex),
      purple: hueScale(magentaHex, bgHex, fgHex),
      red: hueScale(redHex, bgHex, fgHex),
      yellow: hueScale(yellowHex, bgHex, fgHex),
      green: hueScale(greenHex, bgHex, fgHex),
      blue: hueScale(blueHex, bgHex, fgHex),
      accent: "$hue.cyan",
      interactive: "$hue.cyan",
      neutral: "$hue.gray",
    },
  }

  return {
    base: {
      categorical: ["cyan", "purple", "green", "yellow", "blue", "red"],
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
            base: bgHex,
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
          error: { base: redHex },
          warning: { base: yellowHex },
          success: { base: greenHex },
          info: { base: cyanHex },
        },
      },
      background: {
        base: "transparent",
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
          destructive: { base: redHex },
        },
        formfield: { base: "$background.base" },
        feedback: {
          error: { base: "$background.base" },
          warning: { base: "$background.base" },
          success: { base: "$background.base" },
          info: { base: "$background.base" },
        },
      },
      border: { base: toHex(grays[7]!) },
      scrollbar: { base: toHex(grays[8]!) },
      diff: {
        text: {
          added: greenHex,
          removed: redHex,
          context: toHex(grays[7]!),
          hunkHeader: toHex(grays[7]!),
        },
        background: {
          added: toHex(diffAddedBg),
          removed: toHex(diffRemovedBg),
          context: toHex(diffContextBg),
        },
        highlight: {
          added: toHex(ansiColors.greenBright),
          removed: toHex(ansiColors.redBright),
        },
        lineNumber: {
          text: mutedHex,
          background: {
            added: toHex(diffAddedLineNumberBg),
            removed: toHex(diffRemovedLineNumberBg),
          },
        },
      },
      syntax: {
        comment: mutedHex,
        keyword: magentaHex,
        function: blueHex,
        variable: fgHex,
        string: greenHex,
        number: yellowHex,
        type: cyanHex,
        operator: cyanHex,
        punctuation: fgHex,
      },
      markdown: {
        text: fgHex,
        heading: fgHex,
        link: blueHex,
        linkText: cyanHex,
        code: greenHex,
        blockQuote: yellowHex,
        emphasis: yellowHex,
        strong: fgHex,
        horizontalRule: toHex(grays[7]!),
        listItem: blueHex,
        listEnumeration: cyanHex,
        image: blueHex,
        imageText: cyanHex,
        codeBlock: fgHex,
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
    ...(isDark ? { dark: modeBlock } : { light: modeBlock }),
  } as unknown as ThemeDocument
}

function generateGrayScale(bg: RGBA, isDark: boolean): Record<number, RGBA> {
  const grays: Record<number, RGBA> = {}
  const bgR = bg.r * 255
  const bgG = bg.g * 255
  const bgB = bg.b * 255
  const luminance = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB

  for (let i = 1; i <= 12; i++) {
    const factor = i / 12

    if (isDark && luminance < 10) {
      const gray = Math.floor(factor * 0.4 * 255)
      grays[i] = RGBA.fromInts(gray, gray, gray)
      continue
    }

    if (!isDark && luminance > 245) {
      const gray = Math.floor(255 - factor * 0.4 * 255)
      grays[i] = RGBA.fromInts(gray, gray, gray)
      continue
    }

    const next = isDark ? luminance + (255 - luminance) * factor * 0.4 : luminance * (1 - factor * 0.4)
    const ratio = next / luminance
    grays[i] = RGBA.fromInts(
      Math.floor(Math.min(Math.max(bgR * ratio, 0), 255)),
      Math.floor(Math.min(Math.max(bgG * ratio, 0), 255)),
      Math.floor(Math.min(Math.max(bgB * ratio, 0), 255)),
    )
  }

  return grays
}

function generateMutedTextColor(bg: RGBA, isDark: boolean): RGBA {
  const luminance = 0.299 * bg.r * 255 + 0.587 * bg.g * 255 + 0.114 * bg.b * 255
  if (isDark) {
    const gray = luminance < 10 ? 180 : Math.min(Math.floor(160 + luminance * 0.3), 200)
    return RGBA.fromInts(gray, gray, gray)
  }

  const gray = luminance > 245 ? 75 : Math.max(Math.floor(100 - (255 - luminance) * 0.2), 60)
  return RGBA.fromInts(gray, gray, gray)
}
