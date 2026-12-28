import { describe, expect, test } from "bun:test"
import { iconSet } from "../../src/style/icons"
import { defaults, PRESET_VALUES, SCHEMA, starter, validate, validatePreset, type StylePatch } from "../../src/style/schema"
import { locate, parseToml, setValue, unsetValue } from "../../src/style/toml"

const parse = (text: string, customPresets: Readonly<Record<string, StylePatch>> = {}) => {
  const parsed = parseToml(text)
  if ("error" in parsed) throw new Error(parsed.error)
  return validate(parsed.value, (section, key) => locate(text, section, key), customPresets)
}

const parsePreset = (text: string) => {
  const parsed = parseToml(text)
  if ("error" in parsed) throw new Error(parsed.error)
  return validatePreset(parsed.value, (section, key) => locate(text, section, key))
}

describe("style schema", () => {
  test("defaults use OpenCode's look and the mi theme", () => {
    const style = defaults()
    expect(style.preset).toBe("opencode")
    expect(style.colors.theme).toBe("mi")
    expect(style.colors.border_focused).toBe("")
    expect(style.colors.user_message).toBe("")
    expect(style.borders).toEqual({
      default: "",
      prompt: "bar",
      dialog: "none",
      tool: "bar",
      toast: "bar",
      user_message: "bar",
      code: "none",
    })
    expect(style.splash).toMatchObject({
      art: "icon",
      icon_size: "large",
      icon_style: "shadow",
      text: "mi",
      colors: ["accent"],
      tagline: "every harness | one interface",
    })
    expect(style.icons.set).toBe("unicode")
    expect(style.prompt.placeholder).toBe("Ask anything… (@ files · / commands · ! shell)")
    expect(style.prompt.separator).toBe("·")
    expect(style.spacing.transcript_padding).toBe(2)
    expect(style.messages.user_style).toBe("bar")
    expect(style.cursor).toEqual({ style: "block", blinking: true })
  })

  test("the six built-in harness presets each define a distinct layout", () => {
    const claude = parse(`preset = "claude"\n`)
    expect(claude.issues).toEqual([])
    expect(claude.style.preset).toBe("claude")
    expect(claude.style.layout).toEqual({ surfaces: "flat", prompt_footer: "below" })
    expect(claude.style.borders.prompt).toBe("rule")
    expect(claude.style.prompt.prefix).toBe("❯ ")
    expect(claude.style.messages.tool_style).toBe("bullet")
    expect(claude.style.splash.art).toBe("compact")

    const codex = parse(`preset = "codex"\n`)
    expect(codex.issues).toEqual([])
    expect(codex.style.borders.prompt).toBe("single")
    expect(codex.style.prompt.prefix).toBe("› ")
    expect(codex.style.messages.user_style).toBe("plain")
    expect(codex.style.messages.tool_style).toBe("bullet")

    const pi = parse(`preset = "pi"\n`)
    expect(pi.issues).toEqual([])
    expect(pi.style.layout).toEqual({ surfaces: "flat", prompt_footer: "hidden" })
    expect(pi.style.splash.show).toBe(false)
    expect(pi.style.borders.prompt).toBe("rule")
    expect(pi.style.prompt.status).toEqual(["location", "model", "usage"])
    expect(pi.style.messages.tool_style).toBe("plain")

    const gemini = parse(`preset = "gemini"\n`)
    expect(gemini.issues).toEqual([])
    expect(gemini.style.splash.art).toBe("text")
    expect(gemini.style.splash.gradient).toBe("horizontal")
    expect(gemini.style.borders.prompt).toBe("rounded")
    expect(gemini.style.messages.user_style).toBe("box")
    expect(gemini.style.messages.tool_style).toBe("box")

    const fx = parse(`preset = "fx"\n`)
    expect(fx.issues).toEqual([])
    expect(fx.style.layout).toEqual({ surfaces: "flat", prompt_footer: "hidden" })
    expect(fx.style.splash.show).toBe(false)
    expect(fx.style.borders.prompt).toBe("none")
    expect(fx.style.prompt.prefix).toBe("> ")
    expect(fx.style.icons.set).toBe("ascii")
    expect(fx.style.messages.tool_style).toBe("plain")
  })

  test("the mi icon set provides sharp geometric glyphs and allows tool, user, and assistant overrides", () => {
    const icons = iconSet({ ...defaults().icons, set: "mi" })
    expect(icons).toEqual({
      tool_read: "▸",
      tool_write: "◂",
      tool_search: "◇",
      tool_fetch: "↗",
      tool_web_search: "◈",
      tool_todo: "▪",
      tool_question: "▸",
      todo_done: "[✓]",
      todo_active: "[▸]",
      todo_pending: "[ ]",
      todo_cancelled: "[╱]",
      permission: "△",
      user: "▸",
      assistant: "",
    })
    const custom = iconSet({ ...defaults().icons, set: "mi", tool: "●", user: "❯", assistant: "●" })
    expect(custom.tool_read).toBe("●")
    expect(custom.tool_write).toBe("●")
    expect(custom.tool_question).toBe("●")
    expect(custom.user).toBe("❯")
    expect(custom.assistant).toBe("●")
  })

  test("the starter file lists every option commented out and parses to the defaults", () => {
    const text = starter()
    for (const [section, spec] of Object.entries(SCHEMA)) {
      expect(text).toContain(`[${section}]`)
      for (const key of Object.keys(spec.fields)) expect(text).toMatch(new RegExp(`^# ${key} = `, "m"))
    }
    const result = parse(text)
    expect(result.issues).toEqual([])
    expect(result.style).toEqual(defaults())
  })

  test("the starter can carry migrated values", () => {
    const result = parse(starter({ mode: "light" }))
    expect(result.style.colors.mode).toBe("light")
  })

  test("invalid values keep the default and report the line", () => {
    const result = parse(`[colors]\naccent = "purple!"\n\n[borders]\nprompt = "zigzag"\n[spacing]\ntranscript_padding = 500\n`)
    expect(result.style.colors.accent).toBe("")
    expect(result.style.borders.prompt).toBe("bar")
    expect(result.style.spacing.transcript_padding).toBe(2)
    expect(result.issues.map((issue) => [issue.kind, issue.line])).toEqual([
      ["error", 2],
      ["error", 5],
      ["error", 7],
    ])
    expect(result.issues[1]!.message).toContain("borders.prompt must be one of")
  })

  test("unknown keys and sections are reported as unknown", () => {
    const result = parse(`[colors]\nfoo = "#fff"\n[wat]\nx = 1\n`)
    expect(result.issues).toEqual([
      { kind: "unknown", line: 2, message: 'unknown key "colors.foo"' },
      { kind: "unknown", line: 3, message: 'unknown section "wat"' },
    ])
  })

  test("presets apply under the file's own values", () => {
    const result = parse(`preset = "gemini"\n[borders]\ntool = "double"\n`)
    expect(result.style.preset).toBe("gemini")
    expect(result.style.borders.prompt).toBe("rounded")
    expect(result.style.borders.tool).toBe("double")
    expect(result.style.colors.border_focused).toBe(PRESET_VALUES.gemini.colors!.border_focused!)
    expect(parse(`preset = "nope"`).issues[0]).toMatchObject({ kind: "error", line: 1 })
  })

  test("custom presets can extend a built-in preset, expand [borders] default, and be overridden in style.toml", () => {
    const custom = parsePreset(`
preset = "claude"
[borders]
default = "single"
toast = "none"
[spacing]
density = "compact"
[icons]
set = "nerd"
`)
    expect(custom.issues).toEqual([])
    const presets = { "compact-claude": custom.patch }

    const styled = parse(`preset = "compact-claude"\n[borders]\nprompt = "rounded"\n[spacing]\nprompt_padding = 4\n`, presets)
    expect(styled.issues).toEqual([])
    expect(styled.style.preset).toBe("compact-claude")
    expect(styled.style.layout.surfaces).toBe("flat")
    expect(styled.style.prompt.prefix).toBe("❯ ")
    expect(styled.style.icons.set).toBe("nerd")
    expect(styled.style.borders.prompt).toBe("rounded")
    expect(styled.style.borders.dialog).toBe("single")
    expect(styled.style.borders.toast).toBe("none")
    expect(styled.style.borders.code).toBe("single")
    expect(styled.style.spacing.density).toBe("compact")
    expect(styled.style.spacing.transcript_padding).toBe(1)
    expect(styled.style.spacing.prompt_padding).toBe(4)
    expect(styled.style.messages.spacing).toBe(0)

    // style.toml can revert a custom preset's compact density back to comfortable.
    const comfy = parse(`preset = "compact-claude"\n[spacing]\ndensity = "comfortable"\n`, presets)
    expect(comfy.style.spacing.density).toBe("comfortable")
    expect(comfy.style.spacing.transcript_padding).toBe(2)
    expect(comfy.style.messages.spacing).toBe(1)

    // A custom preset with the same name as a built-in preset overrides it while still inheriting from the built-in.
    const claudeCustom = parsePreset(`preset = "claude"\n[borders]\ndialog = "single"\n`)
    const overridden = parse(`preset = "claude"\n`, { claude: claudeCustom.patch })
    expect(overridden.style.borders.dialog).toBe("single")
    expect(overridden.style.borders.prompt).toBe("rule")
    expect(overridden.style.prompt.prefix).toBe("❯ ")
  })

  test("validatePreset reports invalid base preset, invalid values and unknown keys with lines", () => {
    const result = parsePreset(`preset = "unknown"\n[borders]\nprompt = "zigzag"\nfoo = "bar"\n[extra]\nx = 1\n`)
    expect(result.issues).toEqual([
      { kind: "error", line: 1, message: "preset must be one of opencode, claude, codex, pi, gemini, fx" },
      { kind: "error", line: 3, message: "borders.prompt must be one of none, single, rounded, double, heavy, bar, rule, ascii" },
      { kind: "unknown", line: 4, message: 'unknown key "borders.foo"' },
      { kind: "unknown", line: 5, message: 'unknown section "extra"' },
    ])
  })

  test("[borders] default fills the elements the file leaves unset", () => {
    const result = parse(`[borders]\ndefault = "heavy"\nprompt = "bar"\n`)
    expect(result.style.borders.prompt).toBe("bar")
    expect(result.style.borders.dialog).toBe("heavy")
    expect(result.style.borders.code).toBe("heavy")
  })

  test("compact density lowers the spacing defaults", () => {
    const result = parse(`[spacing]\ndensity = "compact"\nprompt_padding = 3\n`)
    expect(result.style.spacing.transcript_padding).toBe(1)
    expect(result.style.spacing.prompt_padding).toBe(3)
    expect(result.style.messages.spacing).toBe(0)
  })

  test("prompt placeholder can be overridden or hidden", () => {
    const custom = parse(`[prompt]\nplaceholder = "What are we building?"\n`)
    expect(custom.issues).toEqual([])
    expect(custom.style.prompt.placeholder).toBe("What are we building?")

    const hidden = parse(`[prompt]\nplaceholder = ""\n`)
    expect(hidden.issues).toEqual([])
    expect(hidden.style.prompt.placeholder).toBe("")
  })

  test("colors accept hex and palette names, lists are checked item by item", () => {
    const result = parse(`[colors]\nborder = "#a78bda"\nlink = "blue"\n[splash]\ncolors = ["accent", "#fff"]\n[prompt]\nfooter = ["model", "agent"]\nstatus = ["nope"]\n`)
    expect(result.style.colors.border).toBe("#a78bda")
    expect(result.style.colors.link).toBe("blue")
    expect(result.style.splash.colors).toEqual(["accent", "#fff"])
    expect(result.style.prompt.footer).toEqual(["model", "agent"])
    expect(result.issues).toHaveLength(1)
    expect(result.issues[0]!.message).toContain('prompt.status has unknown item "nope"')
  })

  test("[cursor] validates shape and blinking, and removed [messages] tool_output is reported unknown", () => {
    const valid = parse(`[cursor]\nstyle = "line"\nblinking = false\n`)
    expect(valid.issues).toEqual([])
    expect(valid.style.cursor).toEqual({ style: "line", blinking: false })

    const invalid = parse(`[cursor]\nstyle = "beam"\nblinking = "yes"\n[messages]\ntool_output = "expanded"\n`)
    expect(invalid.style.cursor).toEqual({ style: "block", blinking: true })
    expect(invalid.issues).toEqual([
      { kind: "error", line: 2, message: "cursor.style must be one of block, underline, line, default" },
      { kind: "error", line: 3, message: "cursor.blinking must be true or false" },
      { kind: "unknown", line: 5, message: 'unknown key "messages.tool_output"' },
    ])
  })
})

describe("toml edits", () => {
  test("setValue adds a line under the commented example and replaces it later", () => {
    const text = starter()
    const once = setValue(text, "colors", "theme", "nord")
    expect(once).toContain('# theme = "mi"\ntheme = "nord"')
    const twice = setValue(once, "colors", "theme", "gruvbox")
    expect(twice.match(/^theme = /gm)).toHaveLength(1)
    expect(parse(twice).style.colors.theme).toBe("gruvbox")
  })

  test("setValue creates a missing section and keeps comments", () => {
    const text = "# mine\n[splash]\ntext = \"hi\" # keep\n"
    const next = setValue(text, "colors", "mode", "dark")
    expect(next).toContain('text = "hi" # keep')
    expect(parse(next).style.colors.mode).toBe("dark")
    expect(setValue(next, "splash", "align", "left")).toContain('[splash]\ntext = "hi" # keep\nalign = "left"')
  })

  test("setValue handles top-level keys, booleans, ints, arrays, and unsetValue removes active lines", () => {
    const text = starter()
    const withPreset = setValue(text, undefined, "preset", "claude")
    expect(withPreset).toContain('# preset = "opencode"\npreset = "claude"')
    const withTyped = setValue(
      setValue(setValue(withPreset, "cursor", "blinking", false), "spacing", "transcript_padding", 4),
      "prompt",
      "footer",
      ["agent", "model"],
    )
    const parsed = parse(withTyped)
    expect(parsed.issues).toEqual([])
    expect(parsed.style.preset).toBe("claude")
    expect(parsed.style.cursor.blinking).toBe(false)
    expect(parsed.style.spacing.transcript_padding).toBe(4)
    expect(parsed.style.prompt.footer).toEqual(["agent", "model"])

    const unset = unsetValue(unsetValue(withTyped, undefined, "preset"), "cursor", "blinking")
    expect(unset).toContain('# preset = "opencode"')
    expect(unset).not.toMatch(/^preset = /m)
    expect(unset).not.toMatch(/^blinking = /m)
    const reparsed = parse(unset)
    expect(reparsed.style.preset).toBe("opencode")
    expect(reparsed.style.cursor.blinking).toBe(true)
  })

  test("syntax errors carry a line", () => {
    expect(parseToml(`[colors]\ntheme = "x\n`)).toMatchObject({ line: 2 })
  })

  test("silently ignores removed v0.1.0 sidebar keys in style.toml and custom presets", () => {
    const legacy = `[layout]\nsidebar = "hide"\n[borders]\nsidebar = "none"\n[spacing]\nsidebar_width = 28\n`
    const parsed = parseToml(legacy)
    expect("value" in parsed).toBe(true)
    if (!("value" in parsed)) return
    expect(validate(parsed.value).issues).toEqual([])
    expect(validatePreset(parsed.value).issues).toEqual([])
  })
})
