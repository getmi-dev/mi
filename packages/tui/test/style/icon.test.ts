import { describe, expect, test } from "bun:test"
import path from "node:path"
import {
  ICON_BOUNDS,
  ICON_SHAPES,
  ICON_STYLES,
  iconAspect,
  iconCanvas,
  iconCells,
  iconRows,
  iconText,
  insideIcon,
  rasterizeIcon,
  renderIcon,
} from "../../src/style/icon"

const SVG = path.join(import.meta.dir, "../../../../assets/icon/mi.svg")
const SIDEBAR_SVG = path.join(import.meta.dir, "../../../../assets/icon/mi-sidebar.svg")

/** Parse the SVG path's subpaths as polygons; supports absolute M, L, H, V, and Z. */
function polygons(svg: string) {
  const d = svg.match(/\sd="([^"]+)"/)?.[1]
  if (!d) throw new Error("no path in the SVG")
  const shapes: Array<Array<[number, number]>> = []
  let x = 0
  let y = 0
  for (const [, command, args] of d.matchAll(/([MLHVZ])\s*([-\d.\s]*)/g)) {
    const values = args!.trim().split(/\s+/).filter(Boolean).map(Number)
    if (command === "M") {
      ;[x, y] = values as [number, number]
      shapes.push([[x, y]])
    } else if (command === "L") {
      ;[x, y] = values as [number, number]
      shapes.at(-1)!.push([x, y])
    } else if (command === "H") shapes.at(-1)!.push([(x = values[0]!), y])
    else if (command === "V") shapes.at(-1)!.push([x, (y = values[0]!)])
  }
  return shapes
}

describe("Mi icon", () => {
  test("ICON_SHAPES and ICON_BOUNDS match assets/icon/mi.svg and mi-sidebar.svg", async () => {
    const shapes = polygons(await Bun.file(SVG).text())
    const sidebarShapes = polygons(await Bun.file(SIDEBAR_SVG).text())
    expect(shapes).toEqual(ICON_SHAPES.map((shape) => shape.map(([x, y]) => [x, y])))
    expect(sidebarShapes).toEqual(shapes)

    const points = shapes.flat()
    const minX = Math.min(...points.map(([x]) => x))
    const maxX = Math.max(...points.map(([x]) => x))
    const minY = Math.min(...points.map(([, y]) => y))
    const maxY = Math.max(...points.map(([, y]) => y))
    expect({ x: minX, y: minY, width: maxX - minX, height: maxY - minY }).toEqual(ICON_BOUNDS)
  })

  test("small renders a compact 15x6 half-block mark", () => {
    const lines = iconText(renderIcon("small"))
    expect(lines.length).toBe(6)
    expect(Math.max(...lines.map((line) => [...line].length))).toBe(15)
    expect(lines.every((line) => /^[\s▀▄█]+$/.test(line))).toBe(true)
  })

  const variants = [["small", "shadow"] as const, ...ICON_STYLES.map((style) => ["large", style] as const)]

  test.each(variants)("%s %s: the face matches rasterized assets/icon/mi.svg", async (size, style) => {
    const shapes = polygons(await Bun.file(SVG).text())
    const canvas = iconCanvas(size, style)
    const { scale } = canvas
    const faceWidth = 5 * scale
    const faceHeight = 4 * scale
    for (let y = 0; y < canvas.height; y++)
      for (let x = 0; x < canvas.width; x++) {
        const expected =
          x < faceWidth &&
          y < faceHeight &&
          insideIcon(
            ICON_BOUNDS.x + ((x + 0.5) * ICON_BOUNDS.width) / faceWidth,
            ICON_BOUNDS.y + ((y + 0.5) * ICON_BOUNDS.height) / faceHeight,
            shapes,
          )
        const pixel = canvas.pixels[y]![x]
        expect(pixel?.part === "face").toBe(expected)
        if (pixel) expect(Math.abs(pixel.tone)).toBeLessThanOrEqual(1)
      }
    expect(canvas.width).toBeGreaterThanOrEqual(faceWidth)
  })

  test.each(ICON_STYLES)("large %s is 9 to 14 rows high", (style) => {
    const rows = renderIcon("large", style)
    expect(rows.length).toBeGreaterThanOrEqual(9)
    expect(rows.length).toBeLessThanOrEqual(14)
  })

  test.each(variants)("%s %s: the half blocks show every pixel and its tone", (size, style) => {
    const canvas = iconCanvas(size, style)
    const cells = iconCells(canvas)
    for (let y = 0; y < canvas.height; y++)
      for (let x = 0; x < canvas.width; x++) {
        const cell = cells[Math.floor(y / 2)]![x]!
        const top = y % 2 === 0
        const shown =
          cell.char === "█" ? cell.fg : cell.char === "▀" ? (top ? cell.fg : cell.bg) : cell.char === "▄" && !top ? cell.fg : undefined
        expect(shown).toBe(canvas.pixels[y]![x]?.tone)
      }
  })

  test("the shadow falls one pixel right and down, outside the face", () => {
    const canvas = iconCanvas("large", "shadow")
    const shadow = canvas.pixels.flatMap((row, y) => row.flatMap((pixel, x) => (pixel?.part === "shadow" ? [[x, y]] : [])))
    expect(shadow.length).toBeGreaterThan(0)
    for (const [x, y] of shadow) expect(canvas.pixels[y! - 1]![x! - 1]?.part).toBe("face")
  })

  test("iconRows matches half-block row counts and iconAspect preserves SVG proportions", () => {
    for (const [size, style] of variants) {
      expect(iconRows(size, style)).toBe(renderIcon(size, style).length)
      const aspect = iconAspect(size, style)
      if (size === "large" && style === "shadow") expect(aspect).toBeCloseTo(672 / 544, 5)
      else expect(aspect).toBeCloseTo(640 / 512, 5)
    }
  })

  test("rasterizeIcon renders anti-aliased straight diagonals matching mi.svg", () => {
    const accent = [180, 140, 240] as const
    const bg = [24, 24, 36] as const
    const bitmap = rasterizeIcon({
      width: 160,
      height: 128,
      size: "small",
      style: "shadow",
      colors: [accent],
      background: bg,
    })
    expect(bitmap.pixels.length).toBe(160 * 128 * 4)

    const rgbaAtSvg = (sx: number, sy: number) => {
      const px = Math.floor(((sx - ICON_BOUNDS.x) / ICON_BOUNDS.width) * bitmap.width)
      const py = Math.floor(((sy - ICON_BOUNDS.y) / ICON_BOUNDS.height) * bitmap.height)
      const i = (py * bitmap.width + px) * 4
      return [bitmap.pixels[i]!, bitmap.pixels[i + 1]!, bitmap.pixels[i + 2]!, bitmap.pixels[i + 3]!]
    }

    // Interior of M left stem, i dot, and i stem are solid accent.
    expect(rgbaAtSvg(140, 400)).toEqual([...accent, 255])
    expect(rgbaAtSvg(650, 180)).toEqual([...accent, 255])
    expect(rgbaAtSvg(660, 520)).toEqual([...accent, 255])

    // Exterior cuts (vertical M/i channel and diagonal slash cut of i) are transparent.
    expect(rgbaAtSvg(570, 300)[3]).toBe(0)
    expect(rgbaAtSvg(658, 290)[3]).toBe(0)

    // Diagonal edges have smooth partial-alpha anti-aliased pixels.
    let partialAlpha = 0
    for (let i = 3; i < bitmap.pixels.length; i += 4) {
      const a = bitmap.pixels[i]!
      if (a > 0 && a < 255) partialAlpha++
    }
    expect(partialAlpha).toBeGreaterThan(20)
  })

  test("rasterizeIcon supports shadow, bevel, gradient, and opaqueBackground compositing", () => {
    const accent = [180, 140, 240] as const
    const bg = [20, 24, 36] as const

    const shadow = rasterizeIcon({
      width: 168,
      height: 136,
      size: "large",
      style: "shadow",
      colors: [accent],
      background: bg,
    })
    // Just below the bottom of the M left stem lies the drop shadow, shaded towards bg.
    const sx = Math.floor(((140 - ICON_BOUNDS.x) / 672) * shadow.width)
    const sy = Math.floor(((672 - ICON_BOUNDS.y) / 544) * shadow.height)
    const si = (sy * shadow.width + sx) * 4
    expect(shadow.pixels[si + 3]).toBe(255)
    expect(shadow.pixels[si]!).toBeLessThan(accent[0])
    expect(shadow.pixels[si]!).toBeGreaterThan(bg[0])

    const opaque = rasterizeIcon({
      width: 80,
      height: 64,
      size: "large",
      style: "gradient",
      colors: [accent, [100, 220, 180]],
      gradient: "horizontal",
      background: bg,
      opaqueBackground: true,
    })
    for (let i = 3; i < opaque.pixels.length; i += 4) expect(opaque.pixels[i]).toBe(255)
    // Exterior pixel in the empty region below the M's V matches bg exactly.
    const ex = Math.floor(((350 - ICON_BOUNDS.x) / ICON_BOUNDS.width) * opaque.width)
    const ey = Math.floor(((600 - ICON_BOUNDS.y) / ICON_BOUNDS.height) * opaque.height)
    const ei = (ey * opaque.width + ex) * 4
    expect([opaque.pixels[ei], opaque.pixels[ei + 1], opaque.pixels[ei + 2]]).toEqual([...bg])

    const bevel = rasterizeIcon({
      width: 100,
      height: 80,
      size: "large",
      style: "bevel",
      colors: [accent],
      background: bg,
    })
    // Top edge of M left stem is lit brighter than the stem interior.
    const bx = Math.floor(((140 - ICON_BOUNDS.x) / ICON_BOUNDS.width) * bevel.width)
    const topY = Math.floor(((152 - ICON_BOUNDS.y) / ICON_BOUNDS.height) * bevel.height)
    const midY = Math.floor(((400 - ICON_BOUNDS.y) / ICON_BOUNDS.height) * bevel.height)
    expect(bevel.pixels[(topY * bevel.width + bx) * 4]!).toBeGreaterThan(bevel.pixels[(midY * bevel.width + bx) * 4]!)
  })
})
