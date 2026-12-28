import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import type { TerminalColors } from "@opentui/core"
import { resolveThemeDocument, themeModes } from "@opencode/theme/tui"
import { allThemes, DEFAULT_THEMES, hasTheme, parseTheme } from "../src/theme"
import { discoverThemes } from "../src/theme/discovery"
import { configDirectories } from "../src/util/config-directories"
import { generateSystem, terminalMode } from "../src/theme/system"
import { tmpdir } from "./fixture/fixture"
import { sampleThemeV2 } from "./fixture/theme"

test("rejects unrecognized theme structures", () => {
  expect(() => parseTheme({})).toThrow()
  expect(() => parseTheme({ version: 3 })).toThrow("Invalid theme")
  expect(() => parseTheme({ theme: { primary: "#ffffff" } })).toThrow("Invalid theme")
})

test("registers mi as a built-in theme and excludes removed vendor themes", () => {
  expect(allThemes().mi).toBeDefined()
  expect(hasTheme("mi")).toBe(true)
  expect(hasTheme("opencode")).toBe(false)
  expect(hasTheme("opencode-classic")).toBe(false)
  expect(hasTheme("orng")).toBe(false)
  expect(hasTheme("vercel")).toBe(false)
})

test("all bundled themes are valid native V2 ThemeDocuments", () => {
  for (const [name, source] of Object.entries(DEFAULT_THEMES)) {
    const doc = parseTheme(source, name)
    const modes = themeModes(doc)
    expect(modes.length).toBeGreaterThan(0)
    for (const mode of modes) {
      const resolved = resolveThemeDocument(doc, mode)
      expect(resolved.background.base).toBeDefined()
      expect(resolved.text.base).toBeDefined()
    }
  }
})

test("decodes native V2 themes lazily once", () => {
  const sample = sampleThemeV2()
  const source = {
    base: sample.base,
    light: { ...sample.light, categorical: ["red"] },
  } as const

  const document = parseTheme(source)
  expect(document.light?.categorical).toEqual(["red"])
  expect(parseTheme(source)).toBe(document)
})

test("rejects invalid V2 themes when parsing", () => {
  expect(() => parseTheme({ light: { categorical: [] } }, "invalid-v2")).toThrow("Invalid theme: invalid-v2")
})

test("replacement sources receive independent parse caches", () => {
  const first = structuredClone(DEFAULT_THEMES.tokyonight!)
  const second = { ...first, base: { ...first.base, border: { base: "#123456" } } }

  const previous = parseTheme(first)
  const next = parseTheme(second)
  expect(next).not.toBe(previous)
  expect(parseTheme(second)).toBe(next)
})

test("hasTheme checks theme presence", () => {
  expect(hasTheme("missing-theme")).toBe(false)
  expect(hasTheme("mi")).toBe(true)
})

function terminalColors(defaultBackground: string | null, palette: Array<string | null> = []): TerminalColors {
  return {
    palette,
    defaultForeground: null,
    defaultBackground,
    cursorColor: null,
    mouseForeground: null,
    mouseBackground: null,
    tekForeground: null,
    tekBackground: null,
    highlightBackground: null,
    highlightForeground: null,
  }
}

test("generateSystem builds a valid native V2 ThemeDocument", () => {
  const doc = generateSystem(
    { ...terminalColors("#1a1b26"), defaultForeground: "#a9b1d6" },
    "dark",
  )
  const parsed = parseTheme(doc, "system")
  expect(themeModes(parsed)).toEqual(["dark"])
  const resolved = resolveThemeDocument(parsed, "dark")
  expect(resolved.background.base.a).toBe(0)
  expect(resolved.text.base.toInts().slice(0, 3)).toEqual([0xa9, 0xb1, 0xd6])
})

test("terminalMode derives mode from refreshed background", () => {
  expect(terminalMode(terminalColors("#fbf1c7"))).toBe("light")
  expect(terminalMode(terminalColors("#1a1b26"))).toBe("dark")
})

test("terminalMode does not derive mode from ANSI slot zero", () => {
  expect(terminalMode(terminalColors(null, ["#000000"]))).toBeUndefined()
})

test("custom theme precedence follows directory order", async () => {
  await using tmp = await tmpdir()
  const global = path.join(tmp.path, "global")
  const project = path.join(tmp.path, "project")
  await mkdir(path.join(global, "themes"), { recursive: true })
  await mkdir(path.join(project, "themes"), { recursive: true })
  await writeFile(path.join(global, "themes", "custom.json"), JSON.stringify({ source: "global" }))
  await writeFile(path.join(project, "themes", "custom.json"), JSON.stringify({ source: "project" }))

  await expect(discoverThemes([global, project])).resolves.toEqual({ custom: { source: "project" } })
})

test("theme directories include global config before project directories", async () => {
  await using tmp = await tmpdir()
  const global = path.join(tmp.path, "global")
  const project = path.join(tmp.path, "repo", "package")
  await mkdir(path.join(global, "themes"), { recursive: true })
  await mkdir(path.join(project, ".mi", "themes"), { recursive: true })
  await writeFile(path.join(global, "themes", "global.json"), JSON.stringify({ source: "global" }))
  await writeFile(path.join(project, ".mi", "themes", "project.json"), JSON.stringify({ source: "project" }))

  await expect(discoverThemes(configDirectories(global, project))).resolves.toEqual({
    global: { source: "global" },
    project: { source: "project" },
  })
})

test("discoverThemes loads TOML palette themes from project .mi/themes directories", async () => {
  await using tmp = await tmpdir()
  const global = path.join(tmp.path, "global")
  const project = path.join(tmp.path, "repo")
  await mkdir(path.join(project, ".mi", "themes"), { recursive: true })
  await writeFile(
    path.join(project, ".mi", "themes", "proj-toml.toml"),
    'background = "#10141c"\nforeground = "#d8dee9"\naccent = "#88c0d0"\n',
  )

  const themes = await discoverThemes(configDirectories(global, project))
  expect(themes["proj-toml"]).toMatchObject({ base: expect.any(Object) })
})
