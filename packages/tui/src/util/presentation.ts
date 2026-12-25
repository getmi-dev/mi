import { deflateSync } from "node:zlib"
import { resolveImageRenderProtocol, type TerminalCapabilities } from "@opentui/core"
import {
  iconAspect,
  iconText,
  rasterizeIcon,
  renderCompactIcon,
  sampleIconColor,
  shadeIconRgb,
  type IconBitmap,
  type IconCell,
  type IconGradient,
  type IconRgb,
  type IconStyle,
} from "../style/icon"

const reset = "\x1b[0m"
const bold = "\x1b[1m"
const dim = "\x1b[90m"

/** Target height in terminal rows for the compact exit icon (smaller than the 9-row splash and previous 6-row mark). */
export const EPILOGUE_ICON_ROWS = 4

export type SessionEpilogue = { readonly title: string; readonly sessionID?: string }
export type EpilogueProtocol = "kitty" | "iterm2" | "sixel" | "blocks"
export type EpilogueColorDepth = "truecolor" | "ansi256" | "none"

export type EpilogueTheme = {
  readonly colors: readonly IconRgb[]
  readonly gradient?: IconGradient
  readonly style?: IconStyle
  readonly background: IconRgb
}

export type EpilogueAppearance = EpilogueTheme & {
  readonly protocol: EpilogueProtocol
  readonly colorDepth: EpilogueColorDepth
  readonly cellWidth?: number
  readonly cellHeight?: number
  readonly terminalWidth?: number
}

export type EpilogueTerminalSnapshot = {
  readonly capabilities?: TerminalCapabilities | null
  readonly resolution?: { readonly width: number; readonly height: number } | null
  readonly width?: number
  readonly height?: number
  readonly isTTY?: boolean
  readonly env?: Record<string, string | undefined>
}

const DEFAULT_ACCENT: IconRgb = [202, 166, 247]
const DEFAULT_BACKGROUND: IconRgb = [30, 30, 46]

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

/** Encode a straight-RGBA8 bitmap into a standard PNG buffer using zlib deflate. */
export function encodePng(bitmap: IconBitmap): Buffer {
  const { width, height, pixels } = bitmap
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = new Uint8Array(13)
  const view = new DataView(ihdr.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  ihdr[8] = 8 // 8-bit depth
  ihdr[9] = 6 // RGBA
  const stride = width * 4
  const raw = new Uint8Array((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0 // None filter
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  }
  const idat = deflateSync(raw)
  return Buffer.concat([signature, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", new Uint8Array(0))])
}

/** Pad an RGBA bitmap on the right with transparent pixels so a Kitty `c × r` cell box never stretches the icon. */
function padBitmapRight(bitmap: IconBitmap, targetWidth: number): IconBitmap {
  if (targetWidth <= bitmap.width) return bitmap
  const out = new Uint8Array(targetWidth * bitmap.height * 4)
  const srcStride = bitmap.width * 4
  const dstStride = targetWidth * 4
  for (let y = 0; y < bitmap.height; y++) {
    out.set(bitmap.pixels.subarray(y * srcStride, (y + 1) * srcStride), y * dstStride)
  }
  return { width: targetWidth, height: bitmap.height, pixels: out }
}

/** Encode a PNG as inline Kitty graphics (`a=T`, `f=100`, `q=2` quiet) split into <=4096-byte base64 chunks. */
export function encodeKittyPng(png: Buffer, rows: number, cols?: number): string {
  const base64 = png.toString("base64")
  const chunkSize = 4096
  const sizeParams = cols !== undefined ? `c=${cols},r=${rows}` : `r=${rows}`
  const parts: string[] = []
  for (let offset = 0; offset < base64.length || offset === 0; offset += chunkSize) {
    const slice = base64.slice(offset, offset + chunkSize)
    const more = offset + chunkSize < base64.length ? 1 : 0
    if (offset === 0) parts.push(`\x1b_Ga=T,f=100,${sizeParams},q=2,m=${more};${slice}\x1b\\`)
    else parts.push(`\x1b_Gm=${more};${slice}\x1b\\`)
  }
  return parts.join("")
}

/** Encode a PNG as an iTerm2 inline image (OSC 1337) scaled to `rows` character rows. */
export function encodeITerm2Png(png: Buffer, rows: number): string {
  return `\x1b]1337;File=inline=1;size=${png.length};height=${rows};preserveAspectRatio=1:${png.toString("base64")}\x07`
}

function encodeSixelRun(count: number, ch: string): string {
  if (count <= 0) return ""
  if (count >= 4) return `!${count}${ch}`
  return ch.repeat(count)
}

/**
 * Encode an RGBA8 bitmap as a transparent-background Sixel stream (`P2=1`).
 * Pixels with alpha < 128 stay transparent; semi-opaque edge pixels composite onto `background`.
 */
export function encodeSixel(bitmap: IconBitmap, background: IconRgb): string {
  const { width, height, pixels } = bitmap
  const palette: Array<[number, number, number]> = []
  const paletteMap = new Map<number, number>()
  const indexed = new Int16Array(width * height).fill(-1)

  const register = (r: number, g: number, b: number, step: number): number => {
    const rq = Math.min(100, Math.round((r * 100) / 255 / step) * step)
    const gq = Math.min(100, Math.round((g * 100) / 255 / step) * step)
    const bq = Math.min(100, Math.round((b * 100) / 255 / step) * step)
    const key = (rq << 16) | (gq << 8) | bq
    const existing = paletteMap.get(key)
    if (existing !== undefined) return existing
    const id = palette.length
    palette.push([rq, gq, bq])
    paletteMap.set(key, id)
    return id
  }

  // Quantize to 2% Sixel RGB steps; fall back to coarser steps if a multi-stop gradient exceeds 64 colors.
  let step = 2
  while (true) {
    palette.length = 0
    paletteMap.clear()
    indexed.fill(-1)
    let overflow = false
    for (let i = 0; i < width * height; i++) {
      const o = i * 4
      const a = pixels[o + 3]!
      if (a < 128) continue
      const r = a === 255 ? pixels[o]! : Math.round((pixels[o]! * a + background[0] * (255 - a)) / 255)
      const g = a === 255 ? pixels[o + 1]! : Math.round((pixels[o + 1]! * a + background[1] * (255 - a)) / 255)
      const b = a === 255 ? pixels[o + 2]! : Math.round((pixels[o + 2]! * a + background[2] * (255 - a)) / 255)
      const id = register(r, g, b, step)
      if (palette.length > 64 && step < 10) {
        overflow = true
        break
      }
      indexed[i] = id
    }
    if (!overflow) break
    step *= 2
  }

  const out: string[] = [`\x1bP0;1q"1;1;${width};${height}`]
  for (let id = 0; id < palette.length; id++) {
    const [r, g, b] = palette[id]!
    out.push(`#${id};2;${r};${g};${b}`)
  }

  const masks = new Uint8Array(width)
  for (let bandY = 0; bandY < height; bandY += 6) {
    if (bandY > 0) out.push("-")
    const active = new Set<number>()
    const bandHeight = Math.min(6, height - bandY)
    for (let dy = 0; dy < bandHeight; dy++) {
      const rowOffset = (bandY + dy) * width
      for (let x = 0; x < width; x++) {
        const id = indexed[rowOffset + x]!
        if (id >= 0) active.add(id)
      }
    }
    let firstColor = true
    for (const id of active) {
      if (!firstColor) out.push("$")
      firstColor = false
      masks.fill(0)
      let lastNonZero = -1
      for (let dy = 0; dy < bandHeight; dy++) {
        const bit = 1 << dy
        const rowOffset = (bandY + dy) * width
        for (let x = 0; x < width; x++) {
          if (indexed[rowOffset + x] === id) {
            masks[x] = masks[x]! | bit
            if (x > lastNonZero) lastNonZero = x
          }
        }
      }
      if (lastNonZero < 0) continue
      out.push(`#${id}`)
      let runChar = String.fromCharCode(63 + masks[0]!)
      let runLen = 1
      for (let x = 1; x <= lastNonZero; x++) {
        const ch = String.fromCharCode(63 + masks[x]!)
        if (ch === runChar) {
          runLen++
        } else {
          out.push(encodeSixelRun(runLen, runChar))
          runChar = ch
          runLen = 1
        }
      }
      out.push(encodeSixelRun(runLen, runChar))
    }
  }
  out.push("\x1b\\")
  return out.join("")
}

/** Map an 8-bit RGB triple to the closest xterm 256-color index (6×6×6 cube or 24-step grayscale ramp). */
export function rgbToAnsi256(rgb: IconRgb): number {
  const r = Math.max(0, Math.min(255, Math.round(rgb[0])))
  const g = Math.max(0, Math.min(255, Math.round(rgb[1])))
  const b = Math.max(0, Math.min(255, Math.round(rgb[2])))

  const cubeIndex = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40)))
  const cubeValue = (i: number) => (i === 0 ? 0 : 55 + i * 40)

  const cr = cubeIndex(r)
  const cg = cubeIndex(g)
  const cb = cubeIndex(b)
  const cubeCode = 16 + 36 * cr + 6 * cg + cb
  const cubeDist = (r - cubeValue(cr)) ** 2 + (g - cubeValue(cg)) ** 2 + (b - cubeValue(cb)) ** 2

  const gray = Math.round((r + g + b) / 3)
  const gi = Math.max(0, Math.min(23, Math.round((gray - 8) / 10)))
  const gv = 8 + gi * 10
  const grayDist = (r - gv) ** 2 + (g - gv) ** 2 + (b - gv) ** 2

  return grayDist < cubeDist ? 232 + gi : cubeCode
}

function ansiColor(rgb: IconRgb, depth: "truecolor" | "ansi256", background: boolean): string {
  const prefix = background ? 48 : 38
  if (depth === "truecolor") {
    return `\x1b[${prefix};2;${Math.round(rgb[0])};${Math.round(rgb[1])};${Math.round(rgb[2])}m`
  }
  return `\x1b[${prefix};5;${rgbToAnsi256(rgb)}m`
}

function renderColoredCells(
  cells: IconCell[][],
  pad: string,
  appearance: Pick<EpilogueAppearance, "colors" | "gradient" | "background" | "colorDepth">,
): string[] {
  const depth = appearance.colorDepth
  if (depth === "none") {
    return iconText(cells).map((line) => `${pad}${bold}${line}${reset}`)
  }
  const rows = cells.length
  const width = Math.max(1, ...cells.map((row) => row.length))
  const colors = appearance.colors.length > 0 ? appearance.colors : [DEFAULT_ACCENT]
  const gradient = appearance.gradient ?? "none"
  const bg = appearance.background

  return cells.map((row, rowIndex) => {
    let lastEnd = row.length - 1
    while (lastEnd >= 0 && row[lastEnd]!.char === " ") lastEnd--
    if (lastEnd < 0) return ""

    let line = pad
    let activeKey = ""
    for (let col = 0; col <= lastEnd; col++) {
      const cell = row[col]!
      if (cell.char === " ") {
        if (activeKey !== "") {
          line += reset
          activeKey = ""
        }
        line += " "
        continue
      }
      const u = col / Math.max(1, width - 1)
      const v = rowIndex / Math.max(1, rows - 1)
      const base = sampleIconColor(colors, gradient, u, v)
      const fgRgb = cell.fg === undefined ? base : shadeIconRgb(base, bg, cell.fg)
      const bgRgb = cell.bg === undefined ? undefined : shadeIconRgb(base, bg, cell.bg)
      const fgCode = ansiColor(fgRgb, depth, false)
      const bgCode = bgRgb ? ansiColor(bgRgb, depth, true) : ""
      const key = `${fgCode}|${bgCode}`
      if (key !== activeKey) {
        if (activeKey !== "" && !bgCode) line += reset
        line += fgCode + bgCode
        activeKey = key
      }
      line += cell.char
    }
    if (activeKey !== "") line += reset
    return line
  })
}

function isITerm2(capabilities?: TerminalCapabilities | null, env?: Record<string, string | undefined>): boolean {
  const name = capabilities?.terminal?.name ?? ""
  if (/iterm/i.test(name)) return true
  if (env?.TERM_PROGRAM === "iTerm.app") return true
  if (env?.LC_TERMINAL === "iTerm2") return true
  return false
}

function noColor(env?: Record<string, string | undefined>): boolean {
  return Boolean(env?.NO_COLOR)
}

export function resolveEpilogueProtocol(input: EpilogueTerminalSnapshot): EpilogueProtocol {
  if (!input.isTTY || noColor(input.env)) return "blocks"
  const caps = input.capabilities
  if (!caps) return "blocks"
  if (caps.multiplexer !== "none") return "blocks"
  if (caps.image_protocol === "blocks") return "blocks"

  const resolution = input.resolution
  const hasResolution =
    resolution !== null &&
    resolution !== undefined &&
    resolution.width > 0 &&
    resolution.height > 0 &&
    (input.width ?? 0) > 0 &&
    (input.height ?? 0) > 0
  const resolved = resolveImageRenderProtocol("auto", caps, hasResolution)
  if (resolved === "kitty") return "kitty"
  if (caps.image_protocol !== "sixel" && isITerm2(caps, input.env)) return "iterm2"
  if (resolved === "sixel") return "sixel"
  return "blocks"
}

export function resolveEpilogueColorDepth(input: EpilogueTerminalSnapshot): EpilogueColorDepth {
  if (!input.isTTY || noColor(input.env)) return "none"
  const caps = input.capabilities
  if (caps) {
    if (caps.rgb) return "truecolor"
    if (caps.ansi256) return "ansi256"
    return "none"
  }
  const colorterm = input.env?.COLORTERM?.toLowerCase() ?? ""
  if (colorterm === "truecolor" || colorterm === "24bit") return "truecolor"
  const term = input.env?.TERM?.toLowerCase() ?? ""
  if (term.includes("256color") || term.includes("truecolor") || term.includes("direct")) return "ansi256"
  return "none"
}

export function resolveEpilogueAppearance(
  terminal: EpilogueTerminalSnapshot,
  theme?: EpilogueTheme,
): EpilogueAppearance {
  const resolution = terminal.resolution
  const hasPixels =
    resolution !== null &&
    resolution !== undefined &&
    resolution.width > 0 &&
    resolution.height > 0 &&
    (terminal.width ?? 0) > 0 &&
    (terminal.height ?? 0) > 0
  const cellWidth = hasPixels ? resolution.width / terminal.width! : undefined
  const cellHeight = hasPixels ? resolution.height / terminal.height! : undefined

  return {
    protocol: resolveEpilogueProtocol(terminal),
    colorDepth: resolveEpilogueColorDepth(terminal),
    colors: theme?.colors.length ? theme.colors : [DEFAULT_ACCENT],
    gradient: theme?.gradient ?? "none",
    style: theme?.style ?? "shadow",
    background: theme?.background ?? DEFAULT_BACKGROUND,
    cellWidth,
    cellHeight,
    terminalWidth: terminal.width,
  }
}

function renderPixelMark(pad: string, appearance: EpilogueAppearance): string[] | undefined {
  const style = appearance.style ?? "shadow"
  const colors = appearance.colors.length > 0 ? appearance.colors : [DEFAULT_ACCENT]
  const gradient = appearance.gradient ?? "none"
  const aspect = iconAspect("large", style)
  const cellWidth = appearance.cellWidth ?? 0
  const cellHeight = appearance.cellHeight ?? 0
  const hasCell = cellWidth > 0 && cellHeight > 0
  const cellAspect = hasCell ? cellHeight / cellWidth : 2
  const cols = Math.ceil(EPILOGUE_ICON_ROWS * aspect * cellAspect)
  const available = appearance.terminalWidth ?? 0
  if (available > 0 && cols + pad.length > available) return undefined

  if (appearance.protocol === "kitty") {
    const pixelHeight = hasCell ? Math.min(256, Math.max(96, Math.round(EPILOGUE_ICON_ROWS * cellHeight))) : 128
    const iconPixelWidth = Math.max(1, Math.round(pixelHeight * aspect))
    const bitmap = rasterizeIcon({
      width: iconPixelWidth,
      height: pixelHeight,
      size: "large",
      style,
      colors,
      gradient,
      background: appearance.background,
      opaqueBackground: false,
    })
    const padded = hasCell
      ? padBitmapRight(bitmap, Math.round(((cols * cellWidth) / (EPILOGUE_ICON_ROWS * cellHeight)) * pixelHeight))
      : bitmap
    const png = encodePng(padded)
    return [`${pad}${encodeKittyPng(png, EPILOGUE_ICON_ROWS, hasCell ? cols : undefined)}`]
  }

  if (appearance.protocol === "iterm2") {
    const pixelHeight = hasCell ? Math.min(256, Math.max(96, Math.round(EPILOGUE_ICON_ROWS * cellHeight))) : 128
    const pixelWidth = Math.max(1, Math.round(pixelHeight * aspect))
    const bitmap = rasterizeIcon({
      width: pixelWidth,
      height: pixelHeight,
      size: "large",
      style,
      colors,
      gradient,
      background: appearance.background,
      opaqueBackground: false,
    })
    return [`${pad}${encodeITerm2Png(encodePng(bitmap), EPILOGUE_ICON_ROWS)}`]
  }

  if (appearance.protocol === "sixel") {
    if (!hasCell) return undefined
    const pixelHeight = Math.max(18, Math.round(EPILOGUE_ICON_ROWS * cellHeight))
    const pixelWidth = Math.max(1, Math.round(pixelHeight * aspect))
    const bitmap = rasterizeIcon({
      width: pixelWidth,
      height: pixelHeight,
      size: "large",
      style,
      colors,
      gradient,
      background: appearance.background,
      opaqueBackground: false,
    })
    return [`${pad}${encodeSixel(bitmap, appearance.background)}`]
  }

  return undefined
}

function wordmark(pad = "", appearance?: EpilogueAppearance): string[] {
  if (appearance && appearance.protocol !== "blocks") {
    const pixel = renderPixelMark(pad, appearance)
    if (pixel) return pixel
  }
  const style = appearance?.style ?? "shadow"
  const depth = appearance?.colorDepth ?? "none"
  const cells = renderCompactIcon(style, depth !== "none" && style === "shadow")
  if (!appearance || depth === "none") {
    return iconText(cells).map((line) => `${pad}${bold}${line}${reset}`)
  }
  return renderColoredCells(cells, pad, appearance)
}

// Printed after the TUI closes.
export function epilogue(input: {
  readonly session?: SessionEpilogue
  readonly updatedVersion?: string
  readonly appearance?: EpilogueAppearance
}) {
  if (!input.session && !input.updatedVersion) return
  const row = (label: string, value: string) => `  ${dim}${label.padEnd(10, " ")}${reset}${bold}${value}${reset}`
  return [
    "",
    ...wordmark("  ", input.appearance),
    "",
    ...(input.updatedVersion
      ? [`  ${dim}Run ${reset}${bold}mi${reset}${dim} to use ${reset}${bold}${input.updatedVersion}${reset}`, ""]
      : []),
    ...(input.session
      ? [row("Session", input.session.title), row("Continue", `mi -s ${input.session.sessionID}`), ""]
      : []),
  ].join("\n")
}
