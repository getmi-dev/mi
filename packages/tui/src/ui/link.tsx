import { access } from "node:fs/promises"
import path from "node:path"
import type { JSX } from "solid-js"
import type { CliRenderer, MouseEvent, RGBA } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { openPath, openUrl } from "@opencode/util/open"

export interface LinkProps {
  href: string
  children?: JSX.Element | string
  fg?: RGBA
  bg?: RGBA
  width?: number | "auto" | `${number}%`
  wrapMode?: "word" | "none"
}

/**
 * Link component that renders clickable hyperlinks.
 * Clicking anywhere on the link text opens the URL in the default browser.
 */
export function Link(props: LinkProps) {
  const renderer = useRenderer()
  const displayText = props.children ?? props.href

  return (
    <text
      fg={props.fg}
      bg={props.bg}
      width={props.width}
      wrapMode={props.wrapMode}
      onMouseUp={() => {
        if (renderer.capabilities?.remote === true) return
        openUrl(props.href).catch(() => {})
      }}
    >
      <a href={props.href}>{displayText}</a>
    </text>
  )
}

/**
 * Returns the hyperlink under a plain left click. opentui marks the release that ends a selection gesture with
 * `isDragging`, and a fresh "cell" selection means the pointer never moved; other releases, such as the end of a drag
 * that started outside text, are not clicks. Each rendered cell stores its full URL, so a click on any row of a wrapped
 * link resolves the whole link. Modified clicks are left to the terminal's own hyperlink handling.
 */
export function clickedLink(renderer: CliRenderer, event: MouseEvent) {
  if (!plainClick(renderer, event)) return
  return renderer.getLinkAt(event.x, event.y) ?? undefined
}

/** The http(s) URLs in plain text, split like the web app's linked text. */
export function urlRanges(text: string) {
  return Array.from(text.matchAll(/https?:\/\/[^\s<>"'`]+/g)).flatMap((match) => {
    // Sentence punctuation and closing brackets after a URL are almost never part of it.
    const href = match[0].replace(/[),.;:!?\]]+$/, "")
    if (!URL.canParse(href)) return []
    return [{ start: match.index, end: match.index + href.length, href }]
  })
}

export function plainClick(renderer: CliRenderer, event: MouseEvent) {
  if (!event.isDragging || event.modifiers.ctrl || event.modifiers.alt || event.modifiers.shift) return false
  const selection = renderer.getSelection()
  return selection?.isStart === true && selection.behavior === "cell"
}

export interface OpenLinkOptions {
  /** Session or workspace directory used to resolve relative file paths. */
  directory?: string
  /** Home directory used to expand `~/` paths. */
  home?: string
  /** Whether the server runs on this machine; local file links only open locally. */
  localServer?: boolean
  /** Whether the terminal session is remote (SSH/Mosh/remote daemon); skip host browser/file openers. */
  remote?: boolean
  /** Platform path semantics override (defaults to `process.platform`). */
  platform?: NodeJS.Platform
  /** File existence check override (defaults to `fs/promises.access`). */
  exists?: (file: string) => Promise<boolean>
}

/**
 * Opens a clicked hyperlink with the system's default handler: http(s) URLs in the browser,
 * mailto: URLs in the mail client, and local file paths or file:// URLs in their default viewer.
 */
export async function openLink(href: string, options: OpenLinkOptions = {}) {
  const target = href.trim()
  if (!target) throw new Error("Empty link")

  if (options.remote) {
    throw new Error(
      `Links can't be opened from a remote session (Cmd/Ctrl-click the link in your terminal instead): ${target}`,
    )
  }

  const platform = options.platform ?? process.platform
  const isWinDrive = platform === "win32" && /^[a-z]:[\\/]/i.test(target)
  const scheme =
    !isWinDrive && !/^[^:\\/]+:\d+(?:(?::\d+)|(?:-\d+))?$/.test(target)
      ? /^([a-z][a-z\d+.-]*):/i.exec(target)?.[1]?.toLowerCase()
      : undefined

  if (scheme === "http" || scheme === "https") return openUrl(target)

  if (scheme === "mailto") {
    const parsed = URL.parse(target)
    if (parsed?.protocol !== "mailto:" || target.length <= "mailto:".length) {
      throw new Error(`Unsupported link: ${target}`)
    }
    return openPath(target)
  }

  if (scheme && scheme !== "file") {
    throw new Error(`Unsupported link: ${target}`)
  }

  if (target.startsWith("#") || target.startsWith("//") || (platform === "win32" && target.startsWith("\\\\"))) {
    throw new Error(`Unsupported link: ${target}`)
  }

  if (options.localServer === false) {
    throw new Error(`Local files can't be opened from a remote server: ${target}`)
  }

  const flavor = platform === "win32" ? path.win32 : path.posix
  const candidates =
    scheme === "file"
      ? fileUrlCandidates(target, platform)
      : localPathCandidates(target, flavor, options.directory, options.home)

  if (candidates.length === 0) {
    throw new Error(`Unsupported link: ${target}`)
  }

  const exists = options.exists ?? pathExists
  for (const candidate of candidates) {
    if (await exists(candidate)) return openPath(candidate)
  }

  throw new Error(`File not found: ${candidates.at(-1)}`)
}

function fileUrlCandidates(target: string, platform: NodeJS.Platform): string[] {
  const parsed = URL.parse(target)
  if (parsed?.protocol !== "file:") return []
  if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") return []
  const decoded = decode(parsed.pathname)
  if (!decoded) return []
  const file =
    platform === "win32"
      ? /^\/[a-z]:\//i.test(decoded)
        ? decoded.slice(1).replaceAll("/", "\\")
        : undefined
      : decoded.startsWith("/")
        ? decoded
        : undefined
  if (!file) return []
  const stripped = stripLineSuffix(file)
  return stripped !== file ? [file, stripped] : [file]
}

function localPathCandidates(target: string, flavor: typeof path.posix, directory?: string, home?: string): string[] {
  const rawVariants = [target, stripFragment(target), stripLineSuffix(target), stripLineSuffix(stripFragment(target))]
  const expanded: string[] = []
  for (const variant of rawVariants) {
    if (!variant) continue
    expanded.push(variant)
    const decoded = decode(variant)
    if (decoded && decoded !== variant) expanded.push(decoded)
  }
  const candidates: string[] = []
  const seen = new Set<string>()
  for (const variant of expanded) {
    const resolved = resolveLocalPath(variant, flavor, directory, home)
    if (!resolved || seen.has(resolved)) continue
    seen.add(resolved)
    candidates.push(resolved)
  }
  return candidates
}

function resolveLocalPath(value: string, flavor: typeof path.posix, directory?: string, home?: string) {
  if (value === "~" || /^~[\\/]/.test(value)) {
    if (!home) return undefined
    return value === "~" ? flavor.normalize(home) : flavor.join(home, value.slice(2))
  }
  if (flavor.isAbsolute(value)) return flavor.normalize(value)
  if (directory) return flavor.resolve(directory, value)
  return undefined
}

function stripFragment(value: string) {
  const index = value.indexOf("#")
  return index > 0 ? value.slice(0, index) : value
}

function stripLineSuffix(value: string) {
  return value.replace(/:\d+(?:(?::\d+)|(?:-\d+))?$/, "")
}

function decode(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}

async function pathExists(file: string) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}
