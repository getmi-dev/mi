// Mi: the style.toml schema. One table drives the defaults, the presets, validation and the starter file.
import { ICON_SIZES, ICON_STYLES } from "./icon"

export const BORDER_STYLES = ["none", "single", "rounded", "double", "heavy", "bar", "rule", "ascii"] as const
export type BorderStyle = (typeof BORDER_STYLES)[number]

export const SPLASH_ART = ["icon", "text", "compact"] as const
export const SPINNERS = ["braille", "dots", "line", "arc", "circle", "bounce", "blocks", "none"] as const
export const FOOTER_ITEMS = ["agent", "auto", "model", "harness", "effort", "mode", "limits"] as const
export const STATUS_ITEMS = ["location", "model", "usage", "hints"] as const
export const DEFAULT_STATUS_ITEMS = ["location", "usage", "hints"] as const
export const PRESETS = ["opencode", "claude", "codex", "pi", "gemini", "fx"] as const
export type BuiltinPreset = (typeof PRESETS)[number]
export type Preset = BuiltinPreset | (string & {})

type Value = string | number | boolean | readonly string[]

type Field =
  | { kind: "enum"; values: readonly string[]; default: string; doc: string }
  | { kind: "bool"; default: boolean; doc: string }
  | { kind: "int"; min: number; max: number; default: number; doc: string }
  /** Free text. `maxLength` caps symbols and labels. */
  | { kind: "string"; default: string; doc: string; maxLength?: number }
  /** A hex color or a palette name; "" means "the theme decides". */
  | { kind: "color"; default: string; doc: string }
  | { kind: "colors"; default: readonly string[]; doc: string }
  | { kind: "strings"; default: readonly string[]; doc: string; values?: readonly string[] }

const border = (value: BorderStyle, doc: string) => ({ kind: "enum" as const, values: BORDER_STYLES, default: value, doc })
const color = (doc: string, value = "") => ({ kind: "color" as const, default: value, doc })
const symbol = (doc: string) => ({ kind: "string" as const, default: "", doc, maxLength: 8 })

export const SCHEMA = {
  layout: {
    doc: "Interface layout and chrome",
    fields: {
      sidebar: { kind: "enum", values: ["auto", "hide"], default: "auto", doc: "auto | hide (default inspector sidebar visibility when sidebar.inspector is auto)" },
      surfaces: { kind: "enum", values: ["panel", "flat"], default: "panel", doc: "panel (raised prompt and tool surfaces) | flat (transparent terminal surfaces)" },
      prompt_footer: { kind: "enum", values: ["inside", "below", "hidden"], default: "inside", doc: "Where agent/model/mode metadata sits: inside | below | hidden" },
    },
  },
  colors: {
    doc: "Colors. Values are hex (#rrggbb) or palette names: accent, foreground (or text), muted, background, red, yellow, orange, green, cyan, blue, magenta, bright_*, selection, …",
    fields: {
      theme: {
        kind: "string",
        default: "mi",
        doc: 'Built-in theme ("mi", "catppuccin", "tokyonight", …), "omarchy" (follows the active Omarchy theme live), or a file in themes/<name>.toml. /themes writes this line',
      },
      mode: { kind: "enum", values: ["auto", "dark", "light"], default: "auto", doc: "auto follows the theme or terminal" },
      accent: color("Replaces the palette accent (Omarchy and TOML themes); also the default focus color"),
      text: color("Body text"),
      muted: color("Secondary text: tool lines, hints, metadata"),
      background: color("App background"),
      panel: color("Raised surfaces: prompt, user messages, sidebar, dialogs"),
      border: color("Borders and separators"),
      border_focused: color("The prompt bar and dialog frames; empty uses the agent color"),
      selection: color("Text selection background"),
      user_message: color("User message bar; empty uses the agent color"),
      assistant_text: color("Assistant answers"),
      tool: color("Tool call lines"),
      reasoning: color("Reasoning text"),
      diff_added: color("Added lines"),
      diff_removed: color("Removed lines"),
      markdown_heading: color("Markdown headings"),
      link: color("Links"),
      code: color("Inline code"),
      error: color("Errors"),
      warning: color("Warnings, running tools, permissions"),
      success: color("Success"),
      info: color("Info"),
    },
  },
  borders: {
    doc: "Border per element: none | single | rounded | double | heavy | bar (left bar) | rule (top and bottom lines) | ascii",
    fields: {
      default: { kind: "enum", values: ["", ...BORDER_STYLES], default: "", doc: "When set, every element below that is not set itself" },
      prompt: border("bar", "The prompt"),
      dialog: border("none", "Dialogs and pickers"),
      sidebar: border("none", "The session sidebar"),
      tool: border("bar", "Tool blocks (shell, edits, todos)"),
      toast: border("bar", "Notifications"),
      user_message: border("bar", "User messages (with messages.user_style = bar or box)"),
      code: border("none", "Diffs inside edit blocks"),
    },
  },
  splash: {
    doc: "The home screen splash: the Mi icon, block text, or compact header",
    fields: {
      show: { kind: "bool", default: true, doc: "Show the splash" },
      art: { kind: "enum", values: SPLASH_ART, default: "icon", doc: "icon (the Mi icon) | text (block wordmark) | compact (left-aligned header)" },
      icon_size: { kind: "enum", values: ICON_SIZES, default: "large", doc: "large (9 rows, see icon_style) | small (6 rows)" },
      icon_style: {
        kind: "enum",
        values: ICON_STYLES,
        default: "shadow",
        doc: "The large icon: shadow (drop shadow) | bevel (lit edges) | gradient (light to dark)",
      },
      text: { kind: "string", default: "mi", doc: 'Wordmark text, with art = "text" or "compact"', maxLength: 40 },
      art_file: { kind: "string", default: "", doc: "A text file with your own ASCII art; replaces the icon and text (~ expands)" },
      colors: { kind: "colors", default: ["accent"], doc: "One color or gradient stops" },
      gradient: { kind: "enum", values: ["none", "horizontal", "vertical"], default: "none", doc: "Blend colors across the art" },
      tagline: { kind: "string", default: "every harness | one interface", doc: 'Text below the splash (\\n stacks lines); "" hides it', maxLength: 120 },
      align: { kind: "enum", values: ["center", "left"], default: "center", doc: "center | left" },
    },
  },
  spacing: {
    doc: "Spacing in cells",
    fields: {
      density: { kind: "enum", values: ["comfortable", "compact"], default: "comfortable", doc: "compact lowers every default below" },
      transcript_padding: { kind: "int", min: 0, max: 8, default: 2, doc: "Left and right padding of the transcript" },
      prompt_padding: { kind: "int", min: 0, max: 8, default: 2, doc: "Left and right padding inside the prompt" },
      dialog_padding: { kind: "int", min: 0, max: 6, default: 0, doc: "Extra padding inside dialogs" },
      sidebar_width: { kind: "int", min: 20, max: 72, default: 28, doc: "Session inspector sidebar width" },
    },
  },
  icons: {
    doc: "Glyphs. An empty symbol uses the set's",
    fields: {
      set: { kind: "enum", values: ["unicode", "mi", "nerd", "ascii"], default: "unicode", doc: "unicode | mi | nerd (needs a Nerd Font) | ascii" },
      spinner: { kind: "enum", values: SPINNERS, default: "braille", doc: SPINNERS.join(" | ") },
      tool: symbol("Uniform glyph for all tool lines (empty uses the set's per-tool glyphs)"),
      user: symbol("Before user messages (user_style = plain)"),
      assistant: symbol("Before the assistant label"),
    },
  },
  prompt: {
    doc: "The prompt",
    fields: {
      prefix: { kind: "string", default: "", doc: 'Prefix before the input, e.g. "❯ ", "› ", "> "', maxLength: 8 },
      placeholder: {
        kind: "string",
        default: "Ask anything… (@ files · / commands · ! shell)",
        doc: 'Text shown in the empty prompt ("" hides it)',
        maxLength: 120,
      },
      footer: { kind: "strings", values: FOOTER_ITEMS, default: FOOTER_ITEMS, doc: `Items under the input, in order: ${FOOTER_ITEMS.join(", ")}` },
      separator: { kind: "string", default: "·", doc: "Between footer items", maxLength: 4 },
      status: { kind: "strings", values: STATUS_ITEMS, default: DEFAULT_STATUS_ITEMS, doc: `Line below the prompt: ${STATUS_ITEMS.join(", ")}` },
    },
  },
  messages: {
    doc: "The transcript",
    fields: {
      user_style: { kind: "enum", values: ["bar", "box", "background", "plain"], default: "bar", doc: "bar | box | background | plain" },
      tool_style: { kind: "enum", values: ["bar", "bullet", "box", "plain"], default: "bar", doc: "bar (OpenCode left bar) | bullet (compact bullets) | box (bordered cards) | plain (minimal lines)" },
      assistant_label: { kind: "string", default: "agent", doc: '"agent" (Build · model · time), "none", or your own text', maxLength: 40 },
      timestamps: { kind: "enum", values: ["off", "on", "relative"], default: "off", doc: "off | on (14:05) | relative (3m ago)" },
      spacing: { kind: "int", min: 0, max: 4, default: 1, doc: "Blank lines between messages" },
    },
  },
  cursor: {
    doc: "Terminal cursor in prompt and inputs",
    fields: {
      style: {
        kind: "enum",
        values: ["block", "underline", "line", "default"],
        default: "block",
        doc: "block | underline | line | default (preserve the terminal setting)",
      },
      blinking: { kind: "bool", default: true, doc: "Whether the cursor blinks (no effect when style is default)" },
    },
  },
} as const satisfies Record<string, { doc: string; fields: Record<string, Field> }>

type Schema = typeof SCHEMA
type FieldValue<F> = F extends { kind: "bool" }
  ? boolean
  : F extends { kind: "int" }
    ? number
    : F extends { kind: "strings"; values: readonly (infer V)[] }
      ? readonly V[]
      : F extends { kind: "colors" | "strings" }
        ? readonly string[]
        : F extends { kind: "enum"; values: readonly (infer V)[] }
          ? V
          : string
export type Style = { [S in keyof Schema]: { [K in keyof Schema[S]["fields"]]: FieldValue<Schema[S]["fields"][K]> } } & {
  preset: Preset
}

export type StylePatch = { [S in keyof Schema]?: Partial<Style[S]> }

const COMPACT: StylePatch = {
  spacing: { transcript_padding: 1, prompt_padding: 1, sidebar_width: 24 },
  messages: { spacing: 0 },
}

/** What each preset changes from the defaults. "opencode" is the defaults. */
export const PRESET_VALUES: Record<BuiltinPreset, StylePatch> = {
  opencode: {},
  claude: {
    layout: { sidebar: "hide", surfaces: "flat", prompt_footer: "below" },
    colors: { border_focused: "muted" },
    borders: { prompt: "rule", dialog: "rounded", sidebar: "none", tool: "none", toast: "rounded", user_message: "none", code: "none" },
    splash: { art: "compact", align: "left", tagline: "every harness · one interface" },
    icons: {
      set: "unicode",
      spinner: "dots",
      tool: "●",
      user: "❯",
      assistant: "●",
    },
    prompt: { prefix: "❯ ", separator: "·", status: ["location", "usage", "hints"] },
    messages: { user_style: "background", tool_style: "bullet" },
  },
  codex: {
    layout: { sidebar: "hide", surfaces: "panel", prompt_footer: "below" },
    colors: { border_focused: "muted" },
    borders: { prompt: "single", dialog: "single", sidebar: "none", tool: "none", toast: "single", user_message: "none", code: "single" },
    splash: { art: "compact", align: "left", tagline: "every harness · one interface" },
    icons: {
      set: "unicode",
      spinner: "arc",
      tool: "•",
      user: "›",
    },
    prompt: { prefix: "› ", separator: "·", status: ["location", "usage"] },
    messages: { user_style: "plain", tool_style: "bullet" },
  },
  pi: {
    layout: { sidebar: "hide", surfaces: "flat", prompt_footer: "hidden" },
    colors: { border_focused: "accent" },
    borders: { prompt: "rule", dialog: "single", sidebar: "none", tool: "none", toast: "single", user_message: "none", code: "none" },
    splash: { show: false },
    spacing: { density: "compact", transcript_padding: 1, prompt_padding: 1 },
    icons: { set: "mi", spinner: "braille", user: "▸" },
    prompt: { prefix: "", separator: "│", status: ["location", "model", "usage"] },
    messages: { user_style: "background", tool_style: "plain", assistant_label: "none", spacing: 0 },
  },
  gemini: {
    layout: { sidebar: "hide", surfaces: "panel", prompt_footer: "below" },
    colors: { border_focused: "accent", user_message: "accent" },
    borders: { prompt: "rounded", dialog: "rounded", sidebar: "rounded", tool: "rounded", toast: "rounded", user_message: "rounded", code: "rounded" },
    splash: { art: "text", text: "mi", colors: ["blue", "cyan", "magenta"], gradient: "horizontal", align: "left" },
    icons: { set: "unicode", spinner: "braille", user: ">" },
    prompt: { prefix: "> ", separator: "·", status: ["location", "usage", "hints"] },
    messages: { user_style: "box", tool_style: "box" },
  },
  fx: {
    layout: { sidebar: "hide", surfaces: "flat", prompt_footer: "hidden" },
    borders: { prompt: "none", dialog: "single", sidebar: "none", tool: "none", toast: "none", user_message: "none", code: "none" },
    splash: { show: false },
    spacing: { density: "compact", transcript_padding: 1, prompt_padding: 0 },
    icons: { set: "ascii", spinner: "line", user: ">" },
    prompt: { prefix: "> ", separator: " ", status: ["location", "model"] },
    messages: { user_style: "plain", tool_style: "plain", assistant_label: "none", spacing: 0 },
  },
}

export function defaults(): Style {
  const style = { preset: "opencode" } as Record<string, unknown>
  for (const [section, spec] of Object.entries(SCHEMA)) {
    style[section] = Object.fromEntries(Object.entries(spec.fields).map(([key, field]) => [key, field.default]))
  }
  return style as Style
}

export type Issue = { line?: number; message: string; kind: "error" | "unknown" }

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const PALETTE_NAME = /^[a-z][a-z0-9_]*$/

export function isColorValue(value: string) {
  return value === "" || HEX.test(value) || PALETTE_NAME.test(value)
}

function isBuiltinPreset(value: unknown): value is BuiltinPreset {
  return typeof value === "string" && (PRESETS as readonly string[]).includes(value)
}

/**
 * Validates a custom preset file (presets/<name>.toml). Supports an optional built-in `preset` to inherit from and any
 * style.toml section. Invalid values are skipped and reported; `[borders] default` expands into unset border elements.
 */
export function validatePreset(raw: unknown, locate: (section: string | undefined, key: string) => number | undefined = () => undefined) {
  const issues: Issue[] = []
  const input = isRecord(raw) ? raw : {}
  let basePreset: BuiltinPreset = "opencode"
  if (input.preset !== undefined) {
    if (isBuiltinPreset(input.preset)) basePreset = input.preset
    else issues.push({ kind: "error", line: locate(undefined, "preset"), message: `preset must be one of ${PRESETS.join(", ")}` })
  }
  const patch = structuredClone(PRESET_VALUES[basePreset]) as Record<string, Record<string, Value>>
  let borderDefault = ""
  const explicitBorders = new Set<string>()

  for (const [section, value] of Object.entries(input)) {
    if (section === "preset") continue
    const spec = (SCHEMA as Record<string, { fields: Record<string, Field> }>)[section]
    if (!spec) {
      issues.push({ kind: "unknown", line: locate(undefined, section), message: `unknown ${isRecord(value) ? "section" : "key"} "${section}"` })
      continue
    }
    if (!isRecord(value)) {
      issues.push({ kind: "error", line: locate(undefined, section), message: `[${section}] must be a table` })
      continue
    }
    const target = (patch[section] ??= {})
    for (const [key, item] of Object.entries(value)) {
      const field = spec.fields[key]
      if (!field) {
        issues.push({ kind: "unknown", line: locate(section, key), message: `unknown key "${section}.${key}"` })
        continue
      }
      const problem = check(field, item)
      if (problem) {
        issues.push({ kind: "error", line: locate(section, key), message: `${section}.${key} ${problem}` })
        continue
      }
      if (section === "borders" && key === "default") {
        borderDefault = item as string
        continue
      }
      if (section === "borders") explicitBorders.add(key)
      target[key] = item as Value
    }
  }
  if (borderDefault) {
    const borders = (patch.borders ??= {})
    for (const key of Object.keys(SCHEMA.borders.fields)) {
      if (key === "default" || explicitBorders.has(key)) continue
      borders[key] = borderDefault
    }
  }
  return { patch: patch as StylePatch, issues }
}

/**
 * Validates parsed TOML against the schema. Invalid values keep the default (or the preset's); unknown keys are
 * reported once as "unknown". `locate` maps a section and key to a line in the source for messages.
 */
export function validate(
  raw: unknown,
  locate: (section: string | undefined, key: string) => number | undefined = () => undefined,
  customPresets: Readonly<Record<string, StylePatch>> = {},
) {
  const issues: Issue[] = []
  const input = isRecord(raw) ? raw : {}
  const presetValue = input.preset
  let preset: Preset = "opencode"
  if (presetValue !== undefined) {
    if (typeof presetValue === "string" && (Object.hasOwn(customPresets, presetValue) || isBuiltinPreset(presetValue))) {
      preset = presetValue
    } else {
      const available = [...PRESETS, ...Object.keys(customPresets).filter((name) => !isBuiltinPreset(name)).sort()]
      issues.push({ kind: "error", line: locate(undefined, "preset"), message: `preset must be one of ${available.join(", ")}` })
    }
  }
  const presetPatch: StylePatch = Object.hasOwn(customPresets, preset)
    ? customPresets[preset]!
    : isBuiltinPreset(preset)
      ? PRESET_VALUES[preset]
      : {}
  const inputDensity = isRecord(input.spacing) ? input.spacing.density : undefined
  const compact = inputDensity === "compact" || (inputDensity !== "comfortable" && presetPatch.spacing?.density === "compact")
  const base = merge(merge(defaults(), compact ? COMPACT : {}), presetPatch)
  base.preset = preset

  for (const [section, value] of Object.entries(input)) {
    if (section === "preset") continue
    const spec = (SCHEMA as Record<string, { fields: Record<string, Field> }>)[section]
    if (!spec) {
      issues.push({ kind: "unknown", line: locate(undefined, section), message: `unknown ${isRecord(value) ? "section" : "key"} "${section}"` })
      continue
    }
    if (!isRecord(value)) {
      issues.push({ kind: "error", line: locate(undefined, section), message: `[${section}] must be a table` })
      continue
    }
    const target = (base as unknown as Record<string, Record<string, Value>>)[section]!
    for (const [key, item] of Object.entries(value)) {
      const field = spec.fields[key]
      if (!field) {
        issues.push({ kind: "unknown", line: locate(section, key), message: `unknown key "${section}.${key}"` })
        continue
      }
      const problem = check(field, item)
      if (problem) {
        issues.push({ kind: "error", line: locate(section, key), message: `${section}.${key} ${problem}` })
        continue
      }
      target[key] = item as Value
    }
  }
  // An explicit [borders] default fills every element the file leaves unset.
  const borders = isRecord(input.borders) ? input.borders : {}
  const fallback = base.borders.default
  if (fallback) {
    for (const key of Object.keys(SCHEMA.borders.fields)) {
      if (key === "default" || key in borders) continue
      ;(base.borders as Record<string, string>)[key] = fallback
    }
  }
  return { style: base, issues }
}

function check(field: Field, value: unknown): string | undefined {
  switch (field.kind) {
    case "enum":
      return typeof value === "string" && field.values.includes(value) ? undefined : `must be one of ${field.values.filter(Boolean).join(", ")}`
    case "bool":
      return typeof value === "boolean" ? undefined : "must be true or false"
    case "int":
      return typeof value === "number" && Number.isInteger(value) && value >= field.min && value <= field.max
        ? undefined
        : `must be a whole number from ${field.min} to ${field.max}`
    case "string":
      if (typeof value !== "string") return "must be a string"
      return field.maxLength !== undefined && [...value].length > field.maxLength ? `must be at most ${field.maxLength} characters` : undefined
    case "color":
      return typeof value === "string" && isColorValue(value) ? undefined : 'must be a hex color like "#a78bda" or a palette name like "accent"'
    case "colors":
      return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item && isColorValue(item))
        ? undefined
        : "must be a list of hex colors or palette names"
    case "strings":
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return "must be a list of strings"
      if (field.values) {
        const bad = value.find((item) => !field.values!.includes(item))
        if (bad !== undefined) return `has unknown item "${bad}" (use ${field.values.join(", ")})`
      }
      return undefined
  }
}

function merge(style: Style, patch: StylePatch): Style {
  const next = structuredClone(style) as unknown as Record<string, Record<string, unknown>>
  for (const [section, values] of Object.entries(patch)) {
    if (!isRecord(values)) continue
    Object.assign(next[section]!, values)
  }
  return next as unknown as Style
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function tomlValue(value: Value): string {
  if (Array.isArray(value)) return `[${value.map((item) => tomlValue(item as Value)).join(", ")}]`
  if (typeof value === "string") return JSON.stringify(value)
  return String(value)
}

/** The starter style.toml: every option commented out with its default and a short explanation. */
export function starter(values: { theme?: string; mode?: string } = {}): string {
  const lines = [
    "# Mi style. Saved changes apply immediately; delete this file to get a fresh copy.",
    "# Every option is commented out with its default. Uncomment a line to change it.",
    "# Reference: https://getmi.dev/styling.html",
    "",
    "# Start from a preset, then override single options below.",
    '#   opencode  OpenCode\'s panel & sidebar look (the defaults)',
    '#   claude    Claude Code: single-column, ─── ruled flat ❯ prompt, ● bullet tools',
    '#   codex     Codex CLI: single-column, thin single-box › prompt, • bullet tools',
    '#   pi        Pi: zero-splash compact ─── rule editor, pinned single-line status bar',
    '#   gemini    Gemini CLI: gradient ASCII splash, rounded boxes and tool cards',
    '#   fx        Vercel fx: raw Unix CLI, no splash, no borders, bare > prompt',
    '#   <name>    your own preset in presets/<name>.toml',
    '# preset = "opencode"',
    "",
  ]
  for (const [section, spec] of Object.entries(SCHEMA)) {
    lines.push(`# ${spec.doc}`, `[${section}]`)
    for (const [key, field] of Object.entries(spec.fields as Record<string, Field>)) {
      const set = section === "colors" && (key === "theme" || key === "mode") ? values[key] : undefined
      lines.push(`## ${field.doc}`, `${set !== undefined ? "" : "# "}${key} = ${tomlValue(set ?? field.default)}`)
    }
    lines.push("")
  }
  return lines.join("\n")
}
