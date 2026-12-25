import { describe, expect, test } from "bun:test"
import { artWidth, renderText } from "../../src/style/figlet"

describe("figlet", () => {
  test("the block font draws lowercase wordmark glyphs", () => {
    const art = renderText("mi code")
    // "m" and "i", a space, then "code", one column between glyphs.
    const left = ["      ▄", "█▀█▀▄ ▄", "█_█_█ █", "▀~▀~▀ ▀"]
    const right = ["             ▄     ", "█▀▀▀ █▀▀█ █▀▀█ █▀▀█", "█___ █__█ █__█ █^^^", "▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀"]
    expect(art.lines).toEqual(left.map((line, index) => `${line}   ${right[index]}`))
    expect(art.shadow).toBeTrue()
  })

  test("renders letters, digits, punctuation, and falls back to ? for unknown glyphs", () => {
    const art = renderText("Hello, World 42!")
    expect(art.lines).toHaveLength(4)
    expect(artWidth(art.lines)).toBeGreaterThan(10)
    expect(renderText("~").lines).toEqual(renderText("?").lines)
  })
})
