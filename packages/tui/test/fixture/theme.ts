import { parseThemeDocument, type ModeDefinition, type ThemeDocument } from "@opencode/theme/tui"

export type DualModeThemeDocument = ThemeDocument & {
  readonly light: ModeDefinition
  readonly dark: ModeDefinition
}

const LIGHT_HUES = {
  gray: {
    100: "#141414",
    200: "#262626",
    300: "#404040",
    400: "#666666",
    500: "#8c8c8c",
    600: "#cccccc",
    700: "#e6e6e6",
    800: "#f5f5f5",
    900: "#ffffff",
  },
  red: {
    100: "#450a0a",
    200: "#991b1b",
    300: "#b91c1c",
    400: "#dc2626",
    500: "#ef4444",
    600: "#f87171",
    700: "#fca5a5",
    800: "#fecaca",
    900: "#fee2e2",
  },
  orange: {
    100: "#431407",
    200: "#9a3412",
    300: "#c2410c",
    400: "#ea580c",
    500: "#f97316",
    600: "#fb923c",
    700: "#fdba74",
    800: "#fed7aa",
    900: "#ffedd5",
  },
  yellow: {
    100: "#422006",
    200: "#854d0e",
    300: "#a16207",
    400: "#ca8a04",
    500: "#eab308",
    600: "#facc15",
    700: "#fde047",
    800: "#fef08a",
    900: "#fef9c3",
  },
  green: {
    100: "#052e16",
    200: "#166534",
    300: "#15803d",
    400: "#16a34a",
    500: "#22c55e",
    600: "#4ade80",
    700: "#86efac",
    800: "#bbf7d0",
    900: "#dcfce7",
  },
  cyan: {
    100: "#083344",
    200: "#155e75",
    300: "#0e7490",
    400: "#0891b2",
    500: "#06b6d4",
    600: "#22d3ee",
    700: "#67e8f9",
    800: "#a5f3fc",
    900: "#cffafe",
  },
  blue: {
    100: "#172554",
    200: "#1e40af",
    300: "#1d4ed8",
    400: "#2563eb",
    500: "#3b82f6",
    600: "#60a5fa",
    700: "#93c5fd",
    800: "#bfdbfe",
    900: "#dbeafe",
  },
  purple: {
    100: "#3b0764",
    200: "#6b21a8",
    300: "#7e22ce",
    400: "#9333ea",
    500: "#a855f7",
    600: "#c084fc",
    700: "#d8b4fe",
    800: "#e9d5ff",
    900: "#f3e8ff",
  },
} as const

function invertScale(scale: Record<number, string>) {
  return {
    100: scale[900],
    200: scale[800],
    300: scale[700],
    400: scale[600],
    500: scale[500],
    600: scale[400],
    700: scale[300],
    800: scale[200],
    900: scale[100],
  }
}

const DARK_HUES = {
  gray: {
    100: "#ffffff",
    200: "#e6e6e6",
    300: "#cccccc",
    400: "#999999",
    500: "#737373",
    600: "#333333",
    700: "#1f1f1f",
    800: "#121212",
    900: "#080808",
  },
  red: invertScale(LIGHT_HUES.red),
  orange: invertScale(LIGHT_HUES.orange),
  yellow: invertScale(LIGHT_HUES.yellow),
  green: invertScale(LIGHT_HUES.green),
  cyan: invertScale(LIGHT_HUES.cyan),
  blue: invertScale(LIGHT_HUES.blue),
  purple: invertScale(LIGHT_HUES.purple),
} as const

const RAW_SAMPLE_V2 = {
  base: {
    categorical: ["blue", "purple", "green", "orange", "cyan", "red"],
    text: {
      base: "$hue.neutral.200",
      muted: "$hue.neutral.400",
      action: {
        primary: {
          base: "$text.base",
          $hovered: "$text.base",
          $pressed: "$hue.neutral.800",
          $focused: "$hue.neutral.800",
          $selected: "$hue.interactive.200",
          $disabled: "$hue.neutral.400",
        },
        secondary: {
          base: "$text.muted",
          $hovered: "$text.base",
          $pressed: "$text.base",
          $focused: "$text.base",
          $selected: "$text.base",
          $disabled: "$hue.neutral.400",
        },
        destructive: {
          base: "$hue.neutral.800",
          $disabled: "$hue.neutral.400",
        },
      },
      formfield: {
        base: "$hue.neutral.200",
        $hovered: "$hue.interactive.200",
        $pressed: "$hue.interactive.200",
        $focused: "$hue.interactive.200",
        $selected: "$hue.interactive.200",
        $disabled: "$hue.neutral.400",
      },
      feedback: {
        error: { base: "$hue.red.200", muted: "$hue.red.400" },
        warning: { base: "$hue.orange.200", muted: "$hue.orange.400" },
        success: { base: "$hue.green.200", muted: "$hue.green.400" },
        info: { base: "$hue.cyan.200", muted: "$hue.cyan.400" },
      },
    },
    background: {
      base: "$hue.neutral.800",
      raised: {
        base: "$hue.neutral.700",
        high: "$hue.neutral.600",
        max: "$hue.neutral.500",
      },
      action: {
        primary: {
          base: "transparent",
          $hovered: "$hue.neutral.700",
          $pressed: "$hue.interactive.200",
          $focused: "$hue.interactive.200",
          $selected: "transparent",
          $disabled: "transparent",
        },
        secondary: {
          base: "transparent",
          $hovered: "$hue.neutral.700",
          $pressed: "$hue.neutral.600",
          $focused: "$hue.neutral.600",
          $selected: "$hue.neutral.700",
          $disabled: "transparent",
        },
        destructive: {
          base: "$hue.red.200",
          $disabled: "$hue.neutral.700",
        },
      },
      formfield: {
        base: "$background.base",
        $hovered: "$hue.neutral.700",
        $pressed: "$hue.neutral.700",
        $focused: "$background.base",
        $selected: "$background.base",
        $disabled: "$background.base",
      },
      feedback: {
        error: { base: "$background.base" },
        warning: { base: "$background.base" },
        success: { base: "$background.base" },
        info: { base: "$background.base" },
      },
    },
    border: {
      base: "$hue.neutral.600",
    },
    scrollbar: {
      base: "$hue.neutral.500",
    },
    diff: {
      text: {
        added: "$hue.green.200",
        removed: "$hue.red.200",
        context: "$hue.neutral.400",
        hunkHeader: "$hue.neutral.400",
      },
      background: {
        added: "$hue.green.800",
        removed: "$hue.red.800",
        context: "$hue.neutral.700",
      },
      highlight: {
        added: "$hue.green.200",
        removed: "$hue.red.200",
      },
      lineNumber: {
        text: "$hue.neutral.400",
        background: {
          added: "$hue.green.800",
          removed: "$hue.red.800",
        },
      },
    },
    markdown: {
      text: "$hue.neutral.200",
      heading: "$hue.blue.200",
      link: "$hue.cyan.200",
      linkText: "$hue.cyan.200",
      code: "$hue.green.200",
      blockQuote: "$hue.neutral.400",
      emphasis: "$hue.orange.200",
      strong: "$hue.neutral.100",
      horizontalRule: "$hue.neutral.600",
      listItem: "$hue.blue.200",
      listEnumeration: "$hue.cyan.200",
      image: "$hue.cyan.200",
      imageText: "$hue.cyan.200",
      codeBlock: "$hue.neutral.200",
    },
    syntax: {
      comment: "$hue.neutral.400",
      keyword: "$hue.purple.200",
      function: "$hue.blue.200",
      variable: "$hue.red.200",
      string: "$hue.green.200",
      number: "$hue.orange.200",
      type: "$hue.yellow.200",
      operator: "$hue.cyan.200",
      punctuation: "$hue.neutral.300",
    },
    "@dialog": {
      background: {
        base: "$background.raised.base",
        action: { primary: { $hovered: "$background.raised.high" } },
      },
    },
  },
  light: {
    hue: {
      ...LIGHT_HUES,
      neutral: "$hue.gray",
      accent: "$hue.blue",
      interactive: "$hue.blue",
    },
  },
  dark: {
    hue: {
      ...DARK_HUES,
      neutral: "$hue.gray",
      accent: "$hue.blue",
      interactive: "$hue.blue",
    },
  },
}

let cached: DualModeThemeDocument | undefined

/** A complete dual-mode V2 ThemeDocument fixture for theme unit tests. */
export function sampleThemeV2(): DualModeThemeDocument {
  cached ??= parseThemeDocument(RAW_SAMPLE_V2, "sample-v2") as DualModeThemeDocument
  return cached
}
