// Mi: the Mi icon (assets/icon/mi.svg) as terminal art, the default splash. Terminals with Kitty or Sixel graphics
// rasterize the SVG's polygons into an anti-aliased RGBA image (`rasterizeIcon`); other terminals fall back to
// half blocks (▀ ▄ █), where each terminal cell is one pixel wide and two high. test/style/icon.test.ts checks
// ICON_SHAPES against assets/icon/mi.svg and every raster output against it.

export type Point = readonly [number, number]

/** Bounding box of the mark inside assets/icon/mi.svg's 800x800 viewBox (5:4 aspect ratio). */
export const ICON_BOUNDS = { x: 80, y: 144, width: 640, height: 512 } as const

/** The icon's vector subpaths from assets/icon/mi.svg: sharp flat-top M, colinear-slash i dot, and i stem. */
export const ICON_SHAPES: readonly (readonly Point[])[] = [
  [
    [80, 144],
    [202.88, 144],
    [400, 341.12],
    [543.36, 197.76],
    [543.36, 369.28],
    [400, 512.64],
    [202.88, 315.52],
    [202.88, 656],
    [80, 656],
  ],
  [
    [597.12, 144],
    [720, 144],
    [720, 192.64],
    [597.12, 315.52],
  ],
  [
    [597.12, 391.55],
    [720, 268.67],
    [720, 656],
    [597.12, 656],
  ],
] as const

export const ICON_SIZES = ["large", "small"] as const
export type IconSize = (typeof ICON_SIZES)[number]

/** Looks of the large icon. `shadow` is the default. */
export const ICON_STYLES = ["shadow", "bevel", "gradient"] as const
export type IconStyle = (typeof ICON_STYLES)[number]

/**
 * A pixel of the icon (`face`) or of its drop shadow. `tone` shades the face color: -1 lightest, 0 the color itself,
 * 1 darkest.
 */
export type Pixel = { part: "face" | "shadow"; tone: number }
export type Canvas = { scale: number; width: number; height: number; pixels: (Pixel | undefined)[][] }
/** A terminal cell: a block character, its foreground tone and, where two tones share the cell, its background tone. */
export type IconCell = { char: string; fg?: number; bg?: number }
/** An 8-bit RGB triple (0..255). */
export type IconRgb = readonly [number, number, number]
export type IconGradient = "none" | "horizontal" | "vertical"
export type RasterizeIconOptions = {
  width: number
  height: number
  size?: IconSize
  style?: IconStyle
  colors: readonly IconRgb[]
  gradient?: IconGradient
  background: IconRgb
  /** Composite onto `background` instead of transparent pixels (e.g. for Sixel). */
  opaqueBackground?: boolean
  /** Supersampling grid per axis on boundary pixels (default 4 -> 16 samples/pixel). */
  samples?: number
}
export type IconBitmap = { width: number; height: number; pixels: Uint8Array }

/** Base aspect units (5 wide by 4 high). `scale` multiplies this into square pixels. */
const BASE_WIDTH = 5
const BASE_HEIGHT = 4
const SCALE: Record<IconStyle, number> = { shadow: 4, bevel: 5, gradient: 5 }
/** Drop-shadow shift in SVG units: matches the 1-of-20 square-pixel offset of the half-block shadow. */
const SHADOW_OFFSET = ICON_BOUNDS.width / (BASE_WIDTH * SCALE.shadow)
/** Bevel band width in SVG units: matches the 1-of-25 square-pixel border of the half-block bevel. */
const BEVEL_WIDTH = ICON_BOUNDS.width / (BASE_WIDTH * SCALE.bevel)

type Edge = readonly [number, number, number, number, number, number, number]

const ICON_EDGES: readonly Edge[] = ICON_SHAPES.flatMap((shape) =>
  shape.map((start, index): Edge => {
    const end = shape[(index + 1) % shape.length]!
    const dx = end[0] - start[0]
    const dy = end[1] - start[1]
    return [start[0], start[1], end[0], end[1], dx, dy, dx * dx + dy * dy]
  }),
)

function distanceSqToEdges(px: number, py: number): number {
  let min = Infinity
  for (const [x1, y1, , , dx, dy, lenSq] of ICON_EDGES) {
    let t = lenSq > 0 ? ((px - x1) * dx + (py - y1) * dy) / lenSq : 0
    if (t < 0) t = 0
    else if (t > 1) t = 1
    const ex = x1 + t * dx - px
    const ey = y1 + t * dy - py
    const d = ex * ex + ey * ey
    if (d < min) min = d
  }
  return min
}

function blendRgb(a: IconRgb, b: IconRgb, alpha: number): IconRgb {
  return [a[0] + (b[0] - a[0]) * alpha, a[1] + (b[1] - a[1]) * alpha, a[2] + (b[2] - a[2]) * alpha]
}

export function shadeIconRgb(base: IconRgb, background: IconRgb, tone: number): IconRgb {
  if (tone === 0) return base
  if (tone < 0) return blendRgb(base, [255, 255, 255], -tone * 0.45)
  return blendRgb(base, background, tone * 0.6)
}

export function sampleIconColor(colors: readonly IconRgb[], gradient: IconGradient, u: number, v: number): IconRgb {
  const fallback = colors[0] ?? ([255, 255, 255] as const)
  if (gradient === "none" || colors.length < 2) return fallback
  const t = Math.max(0, Math.min(1, gradient === "vertical" ? v : u))
  const scaled = t * (colors.length - 1)
  const index = Math.min(colors.length - 2, Math.floor(scaled))
  return blendRgb(colors[index]!, colors[index + 1]!, scaled - index)
}

/** Width-to-height aspect ratio of the vector mark (including its drop shadow when present). */
export function iconAspect(size: IconSize = "large", style: IconStyle = "shadow"): number {
  const shadow = size === "large" && style === "shadow" ? SHADOW_OFFSET : 0
  return (ICON_BOUNDS.width + shadow) / (ICON_BOUNDS.height + shadow)
}

/** Target terminal row height for the icon, matching the half-block layout so graphics and fallback share geometry. */
export function iconRows(size: IconSize = "large", style: IconStyle = "shadow"): number {
  const scale = size === "small" ? 3 : SCALE[style]
  const shadow = size === "large" && style === "shadow" ? 1 : 0
  return Math.ceil((BASE_HEIGHT * scale + shadow) / 2)
}

/** Even-odd point-in-polygon test against the mark's vector shapes. */
export function insideIcon(px: number, py: number, shapes: readonly (readonly Point[])[] = ICON_SHAPES): boolean {
  let crossings = 0
  for (const shape of shapes)
    for (let i = 0, j = shape.length - 1; i < shape.length; j = i++) {
      const [xi, yi] = shape[i]!
      const [xj, yj] = shape[j]!
      if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) crossings++
    }
  return crossings % 2 === 1
}

/**
 * - small: 15x12 pixels (15 columns, 6 rows) in the face color.
 * - shadow: 20x16 face pixels with a drop shadow one pixel right and down (21 columns, 9 rows).
 * - bevel: 25x20 pixels lit from the top left: light top and left edges, dark bottom and right edges.
 * - gradient: 25x20 pixels, light at the top to dark at the bottom.
 */
export function iconCanvas(size: IconSize = "large", style: IconStyle = "shadow"): Canvas {
  const scale = size === "small" ? 3 : SCALE[style]
  const shadow = size === "large" && style === "shadow" ? 1 : 0
  const faceWidth = BASE_WIDTH * scale
  const faceHeight = BASE_HEIGHT * scale
  const width = faceWidth + shadow
  const height = faceHeight + shadow
  const face = (x: number, y: number) =>
    x >= 0 &&
    y >= 0 &&
    x < faceWidth &&
    y < faceHeight &&
    insideIcon(
      ICON_BOUNDS.x + ((x + 0.5) * ICON_BOUNDS.width) / faceWidth,
      ICON_BOUNDS.y + ((y + 0.5) * ICON_BOUNDS.height) / faceHeight,
    )
  const tone = (x: number, y: number) => {
    if (size === "small" || style === "shadow") return 0
    if (style === "gradient") return -0.6 + (1.2 * y) / (faceHeight - 1)
    if (!face(x, y - 1)) return -0.7
    if (!face(x - 1, y)) return -0.35
    if (!face(x, y + 1)) return 0.55
    if (!face(x + 1, y)) return 0.3
    return 0
  }
  const pixels = Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x): Pixel | undefined => {
      if (face(x, y)) return { part: "face", tone: tone(x, y) }
      if (shadow && face(x - shadow, y - shadow)) return { part: "shadow", tone: 1 }
      return undefined
    }),
  )
  return { scale, width, height, pixels }
}

/** The canvas in half blocks: each terminal row holds two pixel rows. */
export function iconCells(canvas: Canvas): IconCell[][] {
  const rows: IconCell[][] = []
  for (let y = 0; y < canvas.height; y += 2) {
    rows.push(
      Array.from({ length: canvas.width }, (_, x): IconCell => {
        const top = canvas.pixels[y]?.[x]
        const bottom = canvas.pixels[y + 1]?.[x]
        if (!top && !bottom) return { char: " " }
        if (!bottom) return { char: "▀", fg: top!.tone }
        if (!top) return { char: "▄", fg: bottom.tone }
        if (top.tone === bottom.tone) return { char: "█", fg: top.tone }
        return { char: "▀", fg: top.tone, bg: bottom.tone }
      }),
    )
  }
  return rows
}

export function renderIcon(size: IconSize = "large", style: IconStyle = "shadow") {
  return iconCells(iconCanvas(size, style))
}

/**
 * Compact 10x8 (4-row) or 11x9 shadowed (5-row) canvas for tight spaces like the exit banner.
 */
export function compactIconCanvas(style: IconStyle = "shadow", withShadow = style === "shadow"): Canvas {
  const scale = 2
  const shadow = withShadow ? 1 : 0
  const faceWidth = BASE_WIDTH * scale
  const faceHeight = BASE_HEIGHT * scale
  const width = faceWidth + shadow
  const height = faceHeight + shadow
  const face = (x: number, y: number) =>
    x >= 0 &&
    y >= 0 &&
    x < faceWidth &&
    y < faceHeight &&
    insideIcon(
      ICON_BOUNDS.x + ((x + 0.5) * ICON_BOUNDS.width) / faceWidth,
      ICON_BOUNDS.y + ((y + 0.5) * ICON_BOUNDS.height) / faceHeight,
    )
  const tone = (x: number, y: number) => {
    if (style === "gradient") return -0.6 + (1.2 * y) / (faceHeight - 1)
    if (style === "bevel") {
      if (!face(x, y - 1)) return -0.7
      if (!face(x - 1, y)) return -0.35
      if (!face(x, y + 1)) return 0.55
      if (!face(x + 1, y)) return 0.3
    }
    return 0
  }
  const pixels = Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x): Pixel | undefined => {
      if (face(x, y)) return { part: "face", tone: tone(x, y) }
      if (shadow && face(x - shadow, y - shadow)) return { part: "shadow", tone: 1 }
      return undefined
    }),
  )
  return { scale, width, height, pixels }
}

export function renderCompactIcon(style: IconStyle = "shadow", withShadow = style === "shadow") {
  return iconCells(compactIconCanvas(style, withShadow))
}

/** The characters alone, for measuring and plain output. */
export const iconText = (cells: IconCell[][]) => cells.map((row) => row.map((cell) => cell.char).join("").trimEnd())

/**
 * Rasterize the Mi SVG polygons directly into an anti-aliased straight-RGBA8 bitmap for pixel-capable terminals.
 * Interior and exterior pixels take a single sample; boundary pixels supersample on an `N×N` grid.
 */
export function rasterizeIcon(options: RasterizeIconOptions): IconBitmap {
  const width = Math.max(1, Math.round(options.width))
  const height = Math.max(1, Math.round(options.height))
  const size = options.size ?? "large"
  const style = options.style ?? "shadow"
  const gradient = options.gradient ?? "none"
  const samples = Math.max(1, Math.round(options.samples ?? 4))
  const totalSamples = samples * samples
  const opaqueBackground = options.opaqueBackground ?? false
  const bg = options.background
  const colors = options.colors

  const shadow = size === "large" && style === "shadow" ? SHADOW_OFFSET : 0
  const bevel = size === "large" && style === "bevel"
  const totalWidth = ICON_BOUNDS.width + shadow
  const totalHeight = ICON_BOUNDS.height + shadow
  const stepX = totalWidth / width
  const stepY = totalHeight / height
  const radiusSq = (stepX * 0.5) ** 2 + (stepY * 0.5) ** 2 + 1e-6

  const pixels = new Uint8Array(width * height * 4)

  const evaluate = (sx: number, sy: number): IconRgb | undefined => {
    const u = (sx - ICON_BOUNDS.x) / totalWidth
    const v = (sy - ICON_BOUNDS.y) / totalHeight
    if (insideIcon(sx, sy)) {
      let tone = 0
      if (size === "large" && style === "gradient") {
        const faceV = Math.max(0, Math.min(1, (sy - ICON_BOUNDS.y) / ICON_BOUNDS.height))
        tone = -0.6 + 1.2 * faceV
      } else if (bevel) {
        if (!insideIcon(sx, sy - BEVEL_WIDTH)) tone = -0.7
        else if (!insideIcon(sx - BEVEL_WIDTH, sy)) tone = -0.35
        else if (!insideIcon(sx, sy + BEVEL_WIDTH)) tone = 0.55
        else if (!insideIcon(sx + BEVEL_WIDTH, sy)) tone = 0.3
      }
      return shadeIconRgb(sampleIconColor(colors, gradient, u, v), bg, tone)
    }
    if (shadow > 0 && insideIcon(sx - shadow, sy - shadow)) {
      return shadeIconRgb(sampleIconColor(colors, gradient, u, v), bg, 1)
    }
    return undefined
  }

  for (let py = 0; py < height; py++) {
    const cy = ICON_BOUNDS.y + (py + 0.5) * stepY
    const rowOffset = py * width * 4
    for (let px = 0; px < width; px++) {
      const cx = ICON_BOUNDS.x + (px + 0.5) * stepX
      const offset = rowOffset + px * 4
      const nearBoundary =
        samples > 1 &&
        (distanceSqToEdges(cx, cy) <= radiusSq ||
          (shadow > 0 && distanceSqToEdges(cx - shadow, cy - shadow) <= radiusSq) ||
          (bevel &&
            (distanceSqToEdges(cx, cy - BEVEL_WIDTH) <= radiusSq ||
              distanceSqToEdges(cx - BEVEL_WIDTH, cy) <= radiusSq ||
              distanceSqToEdges(cx, cy + BEVEL_WIDTH) <= radiusSq ||
              distanceSqToEdges(cx + BEVEL_WIDTH, cy) <= radiusSq)))

      if (!nearBoundary) {
        const hit = evaluate(cx, cy)
        if (hit) {
          pixels[offset] = Math.round(hit[0])
          pixels[offset + 1] = Math.round(hit[1])
          pixels[offset + 2] = Math.round(hit[2])
          pixels[offset + 3] = 255
        } else if (opaqueBackground) {
          pixels[offset] = Math.round(bg[0])
          pixels[offset + 1] = Math.round(bg[1])
          pixels[offset + 2] = Math.round(bg[2])
          pixels[offset + 3] = 255
        }
        continue
      }

      let sumR = 0
      let sumG = 0
      let sumB = 0
      let hits = 0
      for (let syIndex = 0; syIndex < samples; syIndex++) {
        const sy = ICON_BOUNDS.y + (py + (syIndex + 0.5) / samples) * stepY
        for (let sxIndex = 0; sxIndex < samples; sxIndex++) {
          const sx = ICON_BOUNDS.x + (px + (sxIndex + 0.5) / samples) * stepX
          const hit = evaluate(sx, sy)
          if (!hit) continue
          sumR += hit[0]
          sumG += hit[1]
          sumB += hit[2]
          hits++
        }
      }

      if (hits === 0) {
        if (opaqueBackground) {
          pixels[offset] = Math.round(bg[0])
          pixels[offset + 1] = Math.round(bg[1])
          pixels[offset + 2] = Math.round(bg[2])
          pixels[offset + 3] = 255
        }
        continue
      }

      if (opaqueBackground) {
        const misses = totalSamples - hits
        pixels[offset] = Math.round((sumR + bg[0] * misses) / totalSamples)
        pixels[offset + 1] = Math.round((sumG + bg[1] * misses) / totalSamples)
        pixels[offset + 2] = Math.round((sumB + bg[2] * misses) / totalSamples)
        pixels[offset + 3] = 255
      } else {
        pixels[offset] = Math.round(sumR / hits)
        pixels[offset + 1] = Math.round(sumG / hits)
        pixels[offset + 2] = Math.round(sumB / hits)
        pixels[offset + 3] = Math.round((hits / totalSamples) * 255)
      }
    }
  }

  return { width, height, pixels }
}
