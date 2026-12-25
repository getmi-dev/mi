import { describe, expect, test } from "bun:test"
import type { TerminalCapabilities } from "@opentui/core"
import {
  EPILOGUE_ICON_ROWS,
  encodePng,
  epilogue,
  resolveEpilogueAppearance,
  resolveEpilogueColorDepth,
  resolveEpilogueProtocol,
  rgbToAnsi256,
  type EpilogueAppearance,
} from "../../src/util/presentation"

const rows = (text: string | undefined) =>
  Bun.stripANSI(text ?? "")
    .split("\n")
    .filter((line) => line.trim() && !/[▀▄█]/.test(line))

const baseCaps = (overrides: Partial<TerminalCapabilities> = {}): TerminalCapabilities => ({
  kitty_keyboard: false,
  kitty_graphics: false,
  rgb: true,
  ansi256: true,
  unicode: "unicode",
  sgr_pixels: false,
  color_scheme_updates: false,
  explicit_width: false,
  scaled_text: false,
  sixel: false,
  focus_tracking: false,
  sync: false,
  bracketed_paste: false,
  hyperlinks: false,
  osc52: false,
  osc52_support: "unknown",
  notifications: false,
  explicit_cursor_positioning: false,
  remote: false,
  program_status: false,
  multiplexer: "none",
  terminal: { name: "test", version: "1.0", from_xtversion: false },
  ...overrides,
})

const sampleTheme = {
  colors: [[202, 166, 247] as const],
  gradient: "none" as const,
  style: "shadow" as const,
  background: [30, 30, 46] as const,
}

test("prints nothing without a session or update", () => {
  expect(epilogue({})).toBeUndefined()
})

test("formats session continuation summary", () => {
  expect(rows(epilogue({ session: { title: "A session", sessionID: "ses_123" } }))).toEqual([
    "  Session   A session",
    "  Continue  mi -s ses_123",
  ])
})

test("tells the user to start OpenCode again after an update", () => {
  expect(rows(epilogue({ updatedVersion: "2.0.0" }))).toEqual(["  Run mi to use 2.0.0"])
})

test("keeps the session continuation after an update", () => {
  expect(rows(epilogue({ session: { title: "A session", sessionID: "ses_123" }, updatedVersion: "2.0.0" }))).toEqual([
    "  Run mi to use 2.0.0",
    "  Session   A session",
    "  Continue  mi -s ses_123",
  ])
})

describe("epilogue protocol and color detection", () => {
  test("selects kitty on Kitty/Ghostty/WezTerm/Konsole", () => {
    expect(
      resolveEpilogueProtocol({
        capabilities: baseCaps({ kitty_graphics: true }),
        resolution: { width: 1200, height: 800 },
        width: 120,
        height: 40,
        isTTY: true,
      }),
    ).toBe("kitty")
  })

  test("selects iterm2 on iTerm2 even when sixel is also advertised", () => {
    expect(
      resolveEpilogueProtocol({
        capabilities: baseCaps({ sixel: true, terminal: { name: "iTerm2", version: "3.5", from_xtversion: true } }),
        resolution: { width: 1200, height: 800 },
        width: 120,
        height: 40,
        isTTY: true,
      }),
    ).toBe("iterm2")
    expect(
      resolveEpilogueProtocol({
        capabilities: baseCaps({}),
        isTTY: true,
        env: { TERM_PROGRAM: "iTerm.app" },
      }),
    ).toBe("iterm2")
    expect(
      resolveEpilogueProtocol({
        capabilities: baseCaps({}),
        isTTY: true,
        env: { LC_TERMINAL: "iTerm2" },
      }),
    ).toBe("iterm2")
  })

  test("selects sixel on Sixel-only terminals when pixel resolution is known, blocks otherwise", () => {
    expect(
      resolveEpilogueProtocol({
        capabilities: baseCaps({ sixel: true }),
        resolution: { width: 1200, height: 800 },
        width: 120,
        height: 40,
        isTTY: true,
      }),
    ).toBe("sixel")
    expect(
      resolveEpilogueProtocol({
        capabilities: baseCaps({ sixel: true }),
        resolution: null,
        width: 120,
        height: 40,
        isTTY: true,
      }),
    ).toBe("blocks")
  })

  test("falls back to blocks in multiplexers, non-TTY, NO_COLOR, or blocks override", () => {
    for (const multiplexer of ["tmux", "zellij", "screen"] as const) {
      expect(
        resolveEpilogueProtocol({
          capabilities: baseCaps({ kitty_graphics: true, multiplexer }),
          resolution: { width: 1200, height: 800 },
          width: 120,
          height: 40,
          isTTY: true,
        }),
      ).toBe("blocks")
    }
    expect(
      resolveEpilogueProtocol({
        capabilities: baseCaps({ kitty_graphics: true, image_protocol: "blocks" }),
        isTTY: true,
      }),
    ).toBe("blocks")
    expect(
      resolveEpilogueProtocol({
        capabilities: baseCaps({ kitty_graphics: true }),
        isTTY: false,
      }),
    ).toBe("blocks")
    expect(
      resolveEpilogueProtocol({
        capabilities: baseCaps({ kitty_graphics: true }),
        isTTY: undefined,
      }),
    ).toBe("blocks")
    expect(
      resolveEpilogueProtocol({
        capabilities: baseCaps({ kitty_graphics: true }),
        isTTY: true,
        env: { NO_COLOR: "1" },
      }),
    ).toBe("blocks")
  })

  test("resolves truecolor, ansi256 (macOS Terminal.app), and none color depths", () => {
    expect(resolveEpilogueColorDepth({ capabilities: baseCaps({ rgb: true, ansi256: true }), isTTY: true })).toBe(
      "truecolor",
    )
    expect(resolveEpilogueColorDepth({ capabilities: baseCaps({ rgb: false, ansi256: true }), isTTY: true })).toBe(
      "ansi256",
    )
    expect(resolveEpilogueColorDepth({ capabilities: baseCaps({ rgb: false, ansi256: false }), isTTY: true })).toBe(
      "none",
    )
    expect(resolveEpilogueColorDepth({ isTTY: true, env: { COLORTERM: "truecolor" } })).toBe("truecolor")
    expect(resolveEpilogueColorDepth({ isTTY: true, env: { TERM: "xterm-256color" } })).toBe("ansi256")
    expect(resolveEpilogueColorDepth({ isTTY: true, env: { COLORTERM: "truecolor", NO_COLOR: "1" } })).toBe("none")
    expect(resolveEpilogueColorDepth({ isTTY: false, env: { COLORTERM: "truecolor" } })).toBe("none")
  })
})

describe("epilogue rendering across protocols", () => {
  test("encodes a valid RGBA PNG buffer", () => {
    const png = encodePng({ width: 2, height: 2, pixels: new Uint8Array(16).fill(255) })
    expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
    expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR")
    expect(png.readUInt32BE(16)).toBe(2)
    expect(png.readUInt32BE(20)).toBe(2)
    expect(png.subarray(png.length - 8, png.length - 4).toString("ascii")).toBe("IEND")
  })

  test("renders Kitty inline PNG with quiet mode, compact row height, and aspect-preserving padding", () => {
    const appearance = resolveEpilogueAppearance(
      {
        capabilities: baseCaps({ kitty_graphics: true }),
        resolution: { width: 1200, height: 800 },
        width: 120,
        height: 40,
        isTTY: true,
      },
      sampleTheme,
    )
    const output = epilogue({ session: { title: "Demo", sessionID: "ses_1" }, appearance })!
    const lines = output.split("\n")
    expect(lines[0]).toBe("")
    const iconLine = lines[1]!
    expect(iconLine).toStartWith(`  \x1b_Ga=T,f=100,c=10,r=${EPILOGUE_ICON_ROWS},q=2,m=`)
    expect(output).not.toContain("every harness")

    // Reassemble chunk payloads and verify the embedded PNG is valid and padded to match the 10x4 cell box.
    const payloads = [...iconLine.matchAll(/\x1b_G[^;]*;([A-Za-z0-9+/=]+)\x1b\\/g)].map((m) => m[1]!)
    expect(payloads.length).toBeGreaterThan(0)
    const png = Buffer.from(payloads.join(""), "base64")
    expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
    const width = png.readUInt32BE(16)
    const height = png.readUInt32BE(20)
    // 10 cols * 10px wide vs 4 rows * 20px tall -> 1.25 box aspect ratio.
    expect(width / height).toBeCloseTo((10 * 10) / (4 * 20), 1)
    expect(rows(output)).toEqual(["  Session   Demo", "  Continue  mi -s ses_1"])
  })

  test("omits Kitty column count when pixel resolution is unknown so the terminal preserves aspect ratio", () => {
    const appearance: EpilogueAppearance = {
      ...sampleTheme,
      protocol: "kitty",
      colorDepth: "truecolor",
    }
    const output = epilogue({ session: { title: "Demo", sessionID: "ses_1" }, appearance })!
    expect(output.split("\n")[1]).toStartWith(`  \x1b_Ga=T,f=100,r=${EPILOGUE_ICON_ROWS},q=2,m=`)
  })

  test("renders iTerm2 OSC 1337 inline PNG with exact byte size and compact height", () => {
    const appearance: EpilogueAppearance = {
      ...sampleTheme,
      protocol: "iterm2",
      colorDepth: "truecolor",
      cellWidth: 10,
      cellHeight: 20,
      terminalWidth: 100,
    }
    const output = epilogue({ session: { title: "Demo", sessionID: "ses_1" }, appearance })!
    const iconLine = output.split("\n")[1]!
    const match = iconLine.match(
      new RegExp(`^  \\x1b\\]1337;File=inline=1;size=(\\d+);height=${EPILOGUE_ICON_ROWS};preserveAspectRatio=1:([A-Za-z0-9+/=]+)\\x07$`),
    )
    expect(match).not.toBeNull()
    const png = Buffer.from(match![2]!, "base64")
    expect(png.length).toBe(Number(match![1]!))
    expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
    expect(rows(output)).toEqual(["  Session   Demo", "  Continue  mi -s ses_1"])
  })

  test("renders transparent-background Sixel for Sixel-only terminals", () => {
    const appearance: EpilogueAppearance = {
      ...sampleTheme,
      protocol: "sixel",
      colorDepth: "truecolor",
      cellWidth: 10,
      cellHeight: 20,
      terminalWidth: 100,
    }
    const output = epilogue({ session: { title: "Demo", sessionID: "ses_1" }, appearance })!
    const iconLine = output.split("\n")[1]!
    expect(iconLine).toStartWith('  \x1bP0;1q"1;1;99;80#0;2;')
    expect(iconLine).toEndWith("\x1b\\")
    expect(rows(output)).toEqual(["  Session   Demo", "  Continue  mi -s ses_1"])
  })

  test("renders compact 5-row shadowed truecolor and ansi256 half-blocks when pixel graphics are unavailable", () => {
    const truecolor: EpilogueAppearance = {
      ...sampleTheme,
      protocol: "blocks",
      colorDepth: "truecolor",
    }
    const tcOut = epilogue({ session: { title: "Demo", sessionID: "ses_1" }, appearance: truecolor })!
    expect(tcOut.split("\n")[0]).toBe("")
    const tcArtLines = tcOut.split("\n").slice(1, 6)
    expect(tcArtLines.every((line) => /[▀▄█]/.test(line))).toBe(true)
    expect(tcOut).toContain("\x1b[38;2;202;166;247m")
    // Shaded drop shadow blended 60% toward [30, 30, 46] -> [99, 84, 126]
    expect(tcOut).toContain("99;84;126m")
    expect(rows(tcOut)).toEqual(["  Session   Demo", "  Continue  mi -s ses_1"])

    const ansi256: EpilogueAppearance = {
      ...sampleTheme,
      protocol: "blocks",
      colorDepth: "ansi256",
    }
    const a256Out = epilogue({ session: { title: "Demo", sessionID: "ses_1" }, appearance: ansi256 })!
    expect(a256Out).toContain(`\x1b[38;5;${rgbToAnsi256([202, 166, 247])}m`)
    expect(a256Out).not.toContain("\x1b[38;2;")
  })

  test("renders compact 4-row monochrome blocks when color is disabled or terminal is too narrow for graphics", () => {
    const mono: EpilogueAppearance = {
      ...sampleTheme,
      protocol: "blocks",
      colorDepth: "none",
    }
    const monoOut = epilogue({ session: { title: "Demo", sessionID: "ses_1" }, appearance: mono })!
    const monoArt = Bun.stripANSI(monoOut)
      .split("\n")
      .filter((line) => /[▀▄█]/.test(line))
    expect(monoArt.length).toBe(4)
    expect(Math.max(...monoArt.map((line) => [...line.trim()].length))).toBe(10)

    const narrow: EpilogueAppearance = {
      ...sampleTheme,
      protocol: "kitty",
      colorDepth: "truecolor",
      cellWidth: 10,
      cellHeight: 20,
      terminalWidth: 8,
    }
    const narrowOut = epilogue({ session: { title: "Demo", sessionID: "ses_1" }, appearance: narrow })!
    expect(narrowOut).not.toContain("\x1b_G")
    expect(narrowOut).toContain("\x1b[38;2;202;166;247m")
  })
})
