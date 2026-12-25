// Mi: line lookups and single-value edits in TOML text, keeping the user's comments and layout.

export type ParsedToml = { value: Record<string, unknown> } | { error: string; line?: number }

export function parseToml(text: string): ParsedToml {
  try {
    return { value: Bun.TOML.parse(text) as Record<string, unknown> }
  } catch (cause) {
    const error = cause as { message?: string }
    return { error: String(error.message ?? cause).replace(/^TOML Parse error:\s*/, ""), line: errorLine(text) }
  }
}

/**
 * Bun's TOML errors carry no position, so find it: the line after the longest prefix that still parses. A prefix
 * that ends inside a multi-line value fails too, but a longer one parses again, so only the last good prefix counts.
 */
function errorLine(text: string) {
  const lines = text.split("\n")
  for (let count = lines.length - 1; count >= 0; count--) {
    try {
      Bun.TOML.parse(lines.slice(0, count).join("\n"))
      return count + 1
    } catch {}
  }
  return 1
}

const HEADER = /^\s*\[\s*([A-Za-z0-9_.-]+)\s*\]\s*(?:#.*)?$/

/** The 1-based line of `key` in `[section]` (or at the top level), or of the section header itself. */
export function locate(text: string, section: string | undefined, key: string): number | undefined {
  let current: string | undefined
  const lines = text.split("\n")
  const pattern = new RegExp(`^\\s*${escape(key)}\\s*=`)
  for (const [index, line] of lines.entries()) {
    const header = HEADER.exec(line)
    if (header) {
      current = header[1]
      if (section === undefined && current === key) return index + 1
      continue
    }
    if (current === section && pattern.test(line)) return index + 1
  }
  return undefined
}

/**
 * Sets `key = value` in `[section]`: replaces an active line, else uncomments-in-place by adding the line under a
 * commented example, else appends it to the section (creating the section at the end when missing).
 */
export function setValue(text: string, section: string, key: string, value: string): string {
  const lines = text.split("\n")
  const entry = `${key} = ${JSON.stringify(value)}`
  const active = new RegExp(`^\\s*${escape(key)}\\s*=`)
  const commented = new RegExp(`^\\s*#\\s*${escape(key)}\\s*=`)
  let current: string | undefined
  let start = -1
  let end = lines.length
  let example = -1
  for (const [index, line] of lines.entries()) {
    const header = HEADER.exec(line)
    if (header) {
      if (current === section) {
        end = index
        break
      }
      current = header[1]
      if (current === section) start = index
      continue
    }
    if (current !== section) continue
    if (active.test(line)) {
      lines[index] = entry
      return lines.join("\n")
    }
    if (example < 0 && commented.test(line)) example = index
  }
  if (start < 0) return `${text.replace(/\n*$/, "\n")}\n[${section}]\n${entry}\n`
  if (example >= 0) {
    lines.splice(example + 1, 0, entry)
    return lines.join("\n")
  }
  let at = end
  while (at > start + 1 && lines[at - 1]!.trim() === "") at--
  lines.splice(at, 0, entry)
  return lines.join("\n")
}

function escape(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
