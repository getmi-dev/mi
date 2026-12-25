import { Locale } from "./locale"
import { stringWidth } from "./string-width"

/** True when `text` has more than `limit` Unicode code points, without allocating an array. */
function exceedsCodePoints(text: string, limit: number): boolean {
  // Each code point is 1 or 2 UTF-16 code units, so `length <= limit` guarantees `codePoints <= limit`.
  if (text.length <= limit) return false
  let count = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
    if (++count > limit) return true
  }
  return false
}

function codePointLength(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
    count++
  }
  return count
}

function sliceHeadCodePoints(text: string, limit: number): string {
  if (limit <= 0) return ""
  let count = 0
  let i = 0
  while (i < text.length && count < limit) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
    i++
    count++
  }
  return text.slice(0, i)
}

function sliceTailCodePoints(text: string, limit: number): string {
  if (limit <= 0) return ""
  if (text.length <= limit) return text
  let count = 0
  let i = text.length
  while (i > 0 && count < limit) {
    i--
    const code = text.charCodeAt(i)
    if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
      const prev = text.charCodeAt(i - 1)
      if (prev >= 0xd800 && prev <= 0xdbff) i--
    }
    count++
  }
  return text.slice(i)
}

export function collapseToolOutput(output: string, maxLines: number, maxChars: number) {
  const lines = output.split("\n")
  if (lines.length <= maxLines && !exceedsCodePoints(output, maxChars)) {
    return { output, overflow: false }
  }

  const visible = lines.slice(0, maxLines)
  if (lines.length > maxLines && visible.length > 0) visible[visible.length - 1] += "…"
  const preview = visible.join("\n")
  if (exceedsCodePoints(preview, maxChars)) {
    return {
      output: sliceHeadCodePoints(preview, Math.max(0, maxChars - 1)) + "…",
      overflow: true,
    }
  }

  return { output: preview, overflow: true }
}

export function collapseShellOutput(input: string, output: string, maxLines: number, maxChars: number) {
  if (!input) {
    const lines = output.split("\n")
    const overflow = lines.length > maxLines || exceedsCodePoints(output, maxChars)
    return {
      input,
      output: overflow ? collapseTailLines(lines, maxLines, maxChars) : output,
      overflow,
    }
  }

  const commandLines = Math.min(2, maxLines)
  const lineChars = Math.max(1, Math.floor(maxChars / Math.max(1, maxLines)))
  const command = collapseShellCommand(input, commandLines, lineChars)
  if (!output) return { input: command.output, output, overflow: command.overflow }

  const lines = Math.max(1, maxLines - command.lines - 1)
  const chars = Math.max(1, maxChars - codePointLength(command.output) - 2)
  const outputLines = output.split("\n")
  const overflow = outputLines.length > lines || exceedsCodePoints(output, chars)
  return {
    input: command.output,
    output: overflow ? collapseTailLines(outputLines, lines, chars) : output,
    overflow: command.overflow || overflow,
  }
}

function collapseShellCommand(input: string, maxLines: number, lineWidth: number) {
  const visible: string[] = []
  let lines = 1
  let width = 0
  const overflow = Locale.graphemes(input).some((segment) => {
    if (segment === "\n") {
      if (lines >= maxLines) return true
      visible.push(segment)
      lines++
      width = 0
      return false
    }

    const next = stringWidth(segment)
    if (width + next > lineWidth) {
      if (lines >= maxLines) return true
      lines++
      width = 0
    }
    visible.push(segment)
    width += next
    return false
  })
  if (!overflow) return { output: input, overflow, lines }

  if (width >= lineWidth) {
    const removed = visible.pop()
    if (removed !== undefined && removed !== "\n") width -= stringWidth(removed)
  }
  return { output: visible.join("") + "…", overflow, lines }
}

function collapseTailLines(lines: string[], maxLines: number, maxChars: number) {
  const count = Math.max(1, lines.length - Math.max(0, maxLines - 1))
  const label = `(${count} earlier ${count === 1 ? "line" : "lines"})`
  if (maxLines <= 1) return label

  const preview = lines.slice(-(maxLines - 1)).join("\n")
  const available = maxChars - codePointLength(label) - 1
  if (available <= 0) return label
  return `${label}\n${sliceTailCodePoints(preview, available)}`
}
