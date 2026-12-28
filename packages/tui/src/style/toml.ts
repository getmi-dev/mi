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

export type TomlValue = string | number | boolean | readonly string[]

export function formatTomlValue(value: TomlValue): string {
  if (Array.isArray(value)) return `[${value.map((item) => JSON.stringify(item)).join(", ")}]`
  if (typeof value === "string") return JSON.stringify(value)
  return String(value)
}

/**
 * Sets `key = value` in `[section]` (or at the top level when `section` is `undefined`): replaces an active line,
 * else adds the line under a commented example, else appends it to the section (or top-level preamble).
 */
export function setValue(text: string, section: string | undefined, key: string, value: TomlValue): string {
  const lines = text.split("\n")
  const entry = `${key} = ${formatTomlValue(value)}`
  const active = new RegExp(`^\\s*${escape(key)}\\s*=`)
  const commented = new RegExp(`^\\s*#\\s*${escape(key)}\\s*=`)
  let current: string | undefined
  let start = section === undefined ? 0 : -1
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
  if (section !== undefined && start < 0) return `${text.replace(/\n*$/, "\n")}\n[${section}]\n${entry}\n`
  if (example >= 0) {
    lines.splice(example + 1, 0, entry)
    return lines.join("\n")
  }
  let at = end
  const floor = section === undefined ? 0 : start + 1
  while (at > floor && lines[at - 1]!.trim() === "") at--
  lines.splice(at, 0, entry)
  return lines.join("\n")
}

/** Removes any active `key = ...` line in `[section]` (or at the top level when `section` is `undefined`). */
export function unsetValue(text: string, section: string | undefined, key: string): string {
  const lines = text.split("\n")
  const active = new RegExp(`^\\s*${escape(key)}\\s*=`)
  let current: string | undefined
  const next: string[] = []
  let removed = false
  for (const line of lines) {
    const header = HEADER.exec(line)
    if (header) {
      current = header[1]
      next.push(line)
      continue
    }
    if (current === section && active.test(line)) {
      removed = true
      continue
    }
    next.push(line)
  }
  return removed ? next.join("\n") : text
}

function escape(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
