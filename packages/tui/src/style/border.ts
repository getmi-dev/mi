// Mi: [borders] styles as OpenTUI box props. Every style is drawn with custom characters, so switching styles
// while running only changes `border` and `customBorderChars`.
import { EmptyBorder } from "../ui/border"
import type { BorderStyle } from "./schema"

type Side = "top" | "right" | "bottom" | "left"
type Chars = typeof EmptyBorder

const box = (chars: string): Chars => {
  const [topLeft, topRight, bottomLeft, bottomRight, horizontal, vertical, topT, bottomT, leftT, rightT, cross] = [...chars]
  return { topLeft, topRight, bottomLeft, bottomRight, horizontal, vertical, topT, bottomT, leftT, rightT, cross } as Chars
}

export const BOX_CHARS: Record<Exclude<BorderStyle, "none" | "bar" | "rule">, Chars> = {
  single: box("┌┐└┘─│┬┴├┤┼"),
  rounded: box("╭╮╰╯─│┬┴├┤┼"),
  double: box("╔╗╚╝═║╦╩╠╣╬"),
  heavy: box("┏┓┗┛━┃┳┻┣┫╋"),
  ascii: box("++++-|+++++"),
}

/** The vertical glyph of a style, for elements drawn as a left bar. */
export function barGlyph(style: BorderStyle) {
  if (style === "bar") return "┃"
  if (style === "none") return " "
  if (style === "rule") return "│"
  return BOX_CHARS[style].vertical
}

export type BorderProps = { border: boolean | Side[]; customBorderChars?: Chars }

/** Box props for `style`; "bar" keeps the element's own bar look, "rule" draws horizontal top and bottom lines. */
export function borderProps(style: BorderStyle, bar: { border: Side[]; customBorderChars: Chars }): BorderProps {
  if (style === "bar") return bar
  // An empty side list, not `false`: OpenTUI turns a `false` border back on whenever a border color is set.
  if (style === "none") return { border: [], customBorderChars: EmptyBorder }
  if (style === "rule") return { border: ["top", "bottom"], customBorderChars: BOX_CHARS.single }
  return { border: true, customBorderChars: BOX_CHARS[style] }
}

/** Whether a style draws a full box (top and bottom rows take space). */
export function isBox(style: BorderStyle) {
  return style !== "bar" && style !== "none" && style !== "rule"
}

/** Whether a style draws horizontal top and bottom rules only. */
export function isRule(style: BorderStyle) {
  return style === "rule"
}
