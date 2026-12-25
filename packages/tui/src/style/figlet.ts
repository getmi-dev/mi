// Mi: the built-in "block" wordmark font for [splash] art = "text".

export type Art = {
  lines: string[]
  /** The block font's shadow markers: "_" shadow cell, "^" top half on shadow, "~" shadow top half. */
  shadow: boolean
}

// Lowercase glyphs four rows high: an ascender row, then three. Written for Mi; "m", "i", "o", "c", "d" and "e"
// match the original wordmark.
const BLOCK: Record<string, string[]> = {
  a: ["    ", "▀▀▀█", "█▀▀█", "▀▀▀▀"],
  b: ["▄   ", "█▀▀█", "█__█", "▀▀▀▀"],
  c: ["    ", "█▀▀▀", "█___", "▀▀▀▀"],
  d: ["   ▄", "█▀▀█", "█__█", "▀▀▀▀"],
  e: ["    ", "█▀▀█", "█^^^", "▀▀▀▀"],
  f: ["▄▄▄", "█__", "█▀ ", "▀  "],
  g: ["    ", "█▀▀█", "█▄▄█", "▄▄▄█"],
  h: ["▄   ", "█▀▀▄", "█__█", "▀~~▀"],
  i: ["▄", "▄", "█", "▀"],
  j: ["  ▄", "  ▄", "▄ █", "▀▀▀"],
  k: ["▄   ", "█ ▄▀", "█▀▄ ", "▀  ▀"],
  l: ["▄", "█", "█", "▀"],
  m: ["     ", "█▀█▀▄", "█_█_█", "▀~▀~▀"],
  n: ["    ", "█▀▀▄", "█__█", "▀~~▀"],
  o: ["    ", "█▀▀█", "█__█", "▀▀▀▀"],
  p: ["    ", "█▀▀█", "█__█", "█▀▀▀"],
  q: ["    ", "█▀▀█", "█__█", "▀▀▀█"],
  r: ["   ", "█▀▀", "█  ", "▀  "],
  s: ["    ", "█▀▀▀", "▀▀▀█", "▀▀▀▀"],
  t: ["▄  ", "█▀▀", "█__", "▀▀▀"],
  u: ["    ", "█  █", "█__█", "▀▀▀▀"],
  v: ["    ", "█  █", "▀▄▄▀", " ▀▀ "],
  w: ["     ", "█ █ █", "█_█_█", "▀▀▀▀▀"],
  x: ["    ", "▀▄▄▀", "▄▀▀▄", "▀  ▀"],
  y: ["    ", "█  █", "█▄▄█", "▄▄▄█"],
  z: ["    ", "▀▀▀█", "█▀▀▀", "▀▀▀▀"],
  "0": ["▄▄▄▄", "█  █", "█__█", "▀▀▀▀"],
  "1": ["▄▄", " █", " █", " ▀"],
  "2": ["▄▄▄▄", "   █", "█▀▀▀", "▀▀▀▀"],
  "3": ["▄▄▄▄", "   █", "▀▀▀█", "▀▀▀▀"],
  "4": ["▄  ▄", "█  █", "▀▀▀█", "   ▀"],
  "5": ["▄▄▄▄", "█   ", "▀▀▀█", "▀▀▀▀"],
  "6": ["▄▄▄▄", "█   ", "█▀▀█", "▀▀▀▀"],
  "7": ["▄▄▄▄", "   █", "   █", "   ▀"],
  "8": ["▄▄▄▄", "█  █", "█▀▀█", "▀▀▀▀"],
  "9": ["▄▄▄▄", "█  █", "▀▀▀█", "▀▀▀▀"],
  " ": [" ", " ", " ", " "],
  "-": ["   ", "   ", "▀▀▀", "   "],
  _: ["   ", "   ", "   ", "▀▀▀"],
  ".": [" ", " ", " ", "▀"],
  ",": [" ", " ", " ", "▄"],
  "!": ["▄", "█", "▀", "▀"],
  "?": ["▄▄▄", "  █", " ▀ ", " ▀ "],
  ":": [" ", "▀", " ", "▀"],
  "/": ["  ▄", " ▄▀", "▄▀ ", "▀  "],
  "'": ["▄", "▀", " ", " "],
}

/** Renders `text` in the built-in block wordmark font. */
export function renderText(text: string): Art {
  const rows = ["", "", "", ""]
  for (const [index, char] of [...text.toLowerCase()].entries()) {
    const glyph = BLOCK[char] ?? BLOCK["?"]!
    if (index > 0) rows.forEach((_, row) => (rows[row] += " "))
    rows.forEach((_, row) => (rows[row] += glyph[row]))
  }
  return { lines: rows, shadow: true }
}

/** Columns the art takes. */
export function artWidth(lines: readonly string[]) {
  return Math.max(0, ...lines.map((line) => [...line].length))
}
