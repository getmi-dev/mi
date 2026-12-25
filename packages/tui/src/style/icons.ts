// Mi: [icons] sets, spinners and timestamp formats.
import type { Style } from "./schema"

export type Symbols = {
  tool_read: string
  tool_write: string
  tool_search: string
  tool_fetch: string
  tool_web_search: string
  tool_todo: string
  tool_question: string
  todo_done: string
  todo_active: string
  todo_pending: string
  todo_cancelled: string
  permission: string
  user: string
  assistant: string
}

const TOOL_KEYS = [
  "tool_read",
  "tool_write",
  "tool_search",
  "tool_fetch",
  "tool_web_search",
  "tool_todo",
  "tool_question",
] as const

const SETS: Record<Style["icons"]["set"], Symbols> = {
  // Mi's geometric glyphs echoing the flat-top angular mark and 45° slash.
  mi: {
    tool_read: "▸",
    tool_write: "◂",
    tool_search: "◇",
    tool_fetch: "↗",
    tool_web_search: "◈",
    tool_todo: "▪",
    tool_question: "▸",
    todo_done: "[✓]",
    todo_active: "[▸]",
    todo_pending: "[ ]",
    todo_cancelled: "[╱]",
    permission: "△",
    user: "▸",
    assistant: "",
  },
  // OpenCode's glyphs.
  unicode: {
    tool_read: "→",
    tool_write: "←",
    tool_search: "✱",
    tool_fetch: "%",
    tool_web_search: "◈",
    tool_todo: "⚙",
    tool_question: "→",
    todo_done: "[✓]",
    todo_active: "[•]",
    todo_pending: "[ ]",
    todo_cancelled: "[-]",
    permission: "△",
    user: "›",
    assistant: "",
  },
  nerd: {
    tool_read: "",
    tool_write: "",
    tool_search: "",
    tool_fetch: "",
    tool_web_search: "",
    tool_todo: "",
    tool_question: "",
    todo_done: "",
    todo_active: "",
    todo_pending: "",
    todo_cancelled: "",
    permission: "",
    user: "",
    assistant: "\u{f06a9}",
  },
  ascii: {
    tool_read: "->",
    tool_write: "<-",
    tool_search: "*",
    tool_fetch: "%",
    tool_web_search: "#",
    tool_todo: "*",
    tool_question: "?",
    todo_done: "[x]",
    todo_active: "[>]",
    todo_pending: "[ ]",
    todo_cancelled: "[-]",
    permission: "!",
    user: ">",
    assistant: "",
  },
}

/** The set's symbols with the file's own tool, user, and assistant overrides on top. */
export function iconSet(icons: Style["icons"]): Symbols {
  const result = { ...SETS[icons.set] }
  if (icons.tool) {
    for (const key of TOOL_KEYS) result[key] = icons.tool
  }
  if (icons.user) result.user = icons.user
  if (icons.assistant) result.assistant = icons.assistant
  return result
}

export const SPINNER_STYLES: Record<Style["icons"]["spinner"], string[]> = {
  braille: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
  dots: ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"],
  line: ["-", "\\", "|", "/"],
  arc: ["◜", "◠", "◝", "◞", "◡", "◟"],
  circle: ["◐", "◓", "◑", "◒"],
  bounce: ["⠁", "⠂", "⠄", "⠂"],
  blocks: ["▖", "▘", "▝", "▗"],
  none: ["⋯"],
}

export function formatTimestamp(time: number, format: Style["messages"]["timestamps"], now = Date.now()) {
  if (format === "off") return ""
  if (format === "on") {
    const date = new Date(time)
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
  }
  const seconds = Math.max(0, Math.round((now - time) / 1000))
  if (seconds < 60) return "just now"
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}
