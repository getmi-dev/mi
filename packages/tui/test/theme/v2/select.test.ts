import { expect, test } from "bun:test"
import { selectTheme, selectThemeMode, supportsThemeMode, themeModes } from "@opencode/theme/tui"
import { sampleThemeV2 } from "../../fixture/theme"

test("selects complete light and dark themes independently", () => {
  const sample = sampleThemeV2()
  const light = selectTheme(sample, "light")
  const dark = selectTheme(sample, "dark")
  expect(selectTheme(sample)).toEqual(light)
  expect(light.hue).toEqual(sample.light.hue)
  expect(dark.text).toEqual(sample.base.text)
  expect(dark.hue).toEqual(sample.dark.hue)
  expect(selectThemeMode(sample, "dark")).toEqual({ theme: dark, mode: "dark" })
})

test("selects the available mode when the requested mode is missing", () => {
  const sample = sampleThemeV2()
  const lightOnly = { base: sample.base, light: sample.light } as const
  const darkOnly = { base: sample.base, dark: sample.dark } as const

  expect(themeModes(lightOnly)).toEqual(["light"])
  expect(themeModes(darkOnly)).toEqual(["dark"])
  expect(supportsThemeMode(lightOnly, "light")).toBeTrue()
  expect(supportsThemeMode(lightOnly, "dark")).toBeFalse()
  expect(selectThemeMode(lightOnly, "dark")).toEqual({ theme: selectTheme(sample, "light"), mode: "light" })
  expect(selectThemeMode(darkOnly, "light")).toEqual({ theme: selectTheme(sample, "dark"), mode: "dark" })
})
