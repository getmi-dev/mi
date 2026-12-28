import { isDeepEqual } from "remeda"
import type { Resolved as ResolvedConfig } from "../config"
import type { StyleChange } from "../style/load"
import {
  BORDER_STYLES,
  DEFAULT_STATUS_ITEMS,
  FOOTER_ITEMS,
  PRESETS,
  SCHEMA,
  SPINNERS,
  SPLASH_ART,
  STATUS_ITEMS,
  defaults as styleDefaults,
  isColorValue,
  validate as validateStyle,
  type Style,
  type StylePatch,
} from "../style/schema"
import type { TomlValue } from "../style/toml"
import { ICON_SIZES, ICON_STYLES } from "../style/icon"

export type SettingsSectionId =
  | "appearance"
  | "session"
  | "permissions"
  | "tools"
  | "input"
  | "workspace"
  | "chrome"
  | "borders-splash"

export type SettingsSection = {
  readonly id: SettingsSectionId
  readonly title: string
  readonly shortTitle: string
  readonly description: string
}

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: "appearance",
    title: "Appearance",
    shortTitle: "Appear",
    description: "Theme, color mode, preset, surfaces, spacing, cursor, and animations",
  },
  {
    id: "session",
    title: "Session",
    shortTitle: "Session",
    description: "Status bar, transcript detail, thinking, markdown, and new session behavior",
  },
  {
    id: "permissions",
    title: "Permissions",
    shortTitle: "Perms",
    description: "Default permission mode and OS sandbox policy",
  },
  {
    id: "tools",
    title: "Tools & Agents",
    shortTitle: "Tools",
    description: "Mi built-in MCP tools and subagent preset toggles",
  },
  {
    id: "input",
    title: "Input & Terminal",
    shortTitle: "Input",
    description: "Scrolling, mouse capture, pastes, leader timeout, and terminal behavior",
  },
  {
    id: "workspace",
    title: "Workspace",
    shortTitle: "Work",
    description: "Inline diffs, git worktrees, and instructions/skills sync sources",
  },
  {
    id: "chrome",
    title: "Chrome",
    shortTitle: "Chrome",
    description: "Message layout, icon set, spinner, and prompt bar items (style.toml)",
  },
  {
    id: "borders-splash",
    title: "Borders & Splash",
    shortTitle: "Splash",
    description: "Element borders and home screen splash art (style.toml)",
  },
] as const

export type SettingKind = "boolean" | "select" | "number" | "text" | "list" | "checklist" | "cleanup"
export type SettingStorage = "config" | "style" | "theme"

export type Setting = {
  readonly title: string
  readonly section: SettingsSectionId
  readonly category: string
  readonly path: readonly string[]
  readonly storage: SettingStorage
  readonly kind: SettingKind
  /** Shown in the description strip while the setting is focused. */
  readonly description: string
  readonly default: unknown
  readonly styleKey?: { readonly section: string | undefined; readonly key: string }
  readonly values?: readonly unknown[]
  readonly labels?: readonly string[]
  readonly placeholder?: string
  readonly maxLength?: number
  readonly step?: number
  readonly min?: number
  readonly max?: number
  readonly integer?: boolean
  readonly format?: (value: unknown) => string
  readonly validate?: (value: unknown) => string | undefined
  readonly keywords?: readonly string[]
}

export const BUILTIN_TOOL_KEYS = ["subagent", "switch_harness", "session_read", "sudo"] as const
export type BuiltinToolKey = (typeof BUILTIN_TOOL_KEYS)[number]

export const DEFAULT_SUBAGENT_PRESETS = ["reviewer", "scout", "worker"] as const

const defaultStyle = styleDefaults()

const BORDER_OPTIONS = [...BORDER_STYLES] as const
const BORDER_DEFAULT_OPTIONS = ["", ...BORDER_STYLES] as const
const BORDER_DEFAULT_LABELS = ["per-element", ...BORDER_STYLES] as const

export const settings: Setting[] = [
  // ── Appearance ──────────────────────────────────────────────────────────────────────────────
  {
    title: "Theme",
    section: "appearance",
    category: "Theme & Motion",
    path: ["theme", "name"],
    storage: "theme",
    kind: "select",
    description: "Color theme used across the interface (Enter opens theme picker with live preview)",
    default: "mi",
    keywords: ["color scheme", "colors", "style.toml"],
  },
  {
    title: "Color mode",
    section: "appearance",
    category: "Theme & Motion",
    path: ["theme", "mode"],
    storage: "theme",
    kind: "select",
    description: "Dark or light variant, or follow the system",
    default: "system",
    values: ["system", "dark", "light"],
    labels: ["auto", "dark", "light"],
    keywords: ["dark mode", "light mode", "system theme", "auto"],
  },
  {
    title: "Animations",
    section: "appearance",
    category: "Theme & Motion",
    path: ["animations"],
    storage: "config",
    kind: "boolean",
    description: "Whether spinners and transitions animate",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["motion", "effects", "reduced motion"],
  },
  {
    title: "Style preset",
    section: "appearance",
    category: "Layout & Style",
    path: ["style", "preset"],
    storage: "style",
    styleKey: { section: undefined, key: "preset" },
    kind: "select",
    description: "Base visual preset in style.toml; individual style options override the preset",
    default: "opencode",
    values: [...PRESETS],
    keywords: ["preset", "opencode", "claude", "codex", "pi", "gemini", "fx", "style.toml"],
  },
  {
    title: "Surfaces",
    section: "appearance",
    category: "Layout & Style",
    path: ["style", "layout", "surfaces"],
    storage: "style",
    styleKey: { section: "layout", key: "surfaces" },
    kind: "select",
    description: "Raised panel backgrounds or flat transparent terminal surfaces",
    default: defaultStyle.layout.surfaces,
    values: ["panel", "flat"],
    keywords: ["background", "transparent", "panel", "flat"],
  },
  {
    title: "Prompt metadata",
    section: "appearance",
    category: "Layout & Style",
    path: ["style", "layout", "prompt_footer"],
    storage: "style",
    styleKey: { section: "layout", key: "prompt_footer" },
    kind: "select",
    description: "Where agent, model, and mode metadata sits relative to the prompt",
    default: defaultStyle.layout.prompt_footer,
    values: ["inside", "below", "hidden"],
    keywords: ["prompt footer", "metadata", "model", "agent"],
  },
  {
    title: "Density",
    section: "appearance",
    category: "Spacing",
    path: ["style", "spacing", "density"],
    storage: "style",
    styleKey: { section: "spacing", key: "density" },
    kind: "select",
    description: "Compact lowers default transcript, prompt, and message spacing",
    default: defaultStyle.spacing.density,
    values: ["comfortable", "compact"],
    keywords: ["spacing", "compact", "comfortable"],
  },
  {
    title: "Transcript padding",
    section: "appearance",
    category: "Spacing",
    path: ["style", "spacing", "transcript_padding"],
    storage: "style",
    styleKey: { section: "spacing", key: "transcript_padding" },
    kind: "number",
    description: "Left and right padding of the session transcript in cells (0–8)",
    default: defaultStyle.spacing.transcript_padding,
    step: 1,
    min: 0,
    max: 8,
    integer: true,
    format: (value) => `${value} cells`,
    keywords: ["margin", "padding", "transcript"],
  },
  {
    title: "Prompt padding",
    section: "appearance",
    category: "Spacing",
    path: ["style", "spacing", "prompt_padding"],
    storage: "style",
    styleKey: { section: "spacing", key: "prompt_padding" },
    kind: "number",
    description: "Left and right padding inside the prompt box in cells (0–8)",
    default: defaultStyle.spacing.prompt_padding,
    step: 1,
    min: 0,
    max: 8,
    integer: true,
    format: (value) => `${value} cells`,
    keywords: ["padding", "prompt"],
  },
  {
    title: "Dialog padding",
    section: "appearance",
    category: "Spacing",
    path: ["style", "spacing", "dialog_padding"],
    storage: "style",
    styleKey: { section: "spacing", key: "dialog_padding" },
    kind: "number",
    description: "Extra padding inside dialogs in cells (0–6)",
    default: defaultStyle.spacing.dialog_padding,
    step: 1,
    min: 0,
    max: 6,
    integer: true,
    format: (value) => `${value} cells`,
    keywords: ["padding", "dialog", "modal"],
  },
  {
    title: "Cursor style",
    section: "appearance",
    category: "Cursor",
    path: ["style", "cursor", "style"],
    storage: "style",
    styleKey: { section: "cursor", key: "style" },
    kind: "select",
    description: "Terminal cursor shape in prompts and inputs (default preserves terminal setting)",
    default: defaultStyle.cursor.style,
    values: ["block", "underline", "line", "default"],
    keywords: ["caret", "cursor shape", "beam"],
  },
  {
    title: "Cursor blinking",
    section: "appearance",
    category: "Cursor",
    path: ["style", "cursor", "blinking"],
    storage: "style",
    styleKey: { section: "cursor", key: "blinking" },
    kind: "boolean",
    description: "Whether the cursor blinks (ignored when cursor style is default)",
    default: defaultStyle.cursor.blinking,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["cursor blink", "caret"],
  },

  // ── Session ─────────────────────────────────────────────────────────────────────────────────
  {
    title: "Status bar",
    section: "session",
    category: "Session",
    path: ["sidebar", "inspector"],
    storage: "config",
    kind: "select",
    description: "Where to place the one-line status bar (workspace, context, limits, todos, subagents, files, hints)",
    default: "bottom",
    values: ["bottom", "top"],
    keywords: ["context", "status", "statusline", "inspector", "sidebar", "bar", "stats", "placement", "position"],
  },
  {
    title: "Scrollbar",
    section: "session",
    category: "Session",
    path: ["session", "scrollbar"],
    storage: "config",
    kind: "boolean",
    description: "Whether a scrollbar is shown next to the chat",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["scroll bar"],
  },
  {
    title: "Scroll on send",
    section: "session",
    category: "Session",
    path: ["session", "submitScroll"],
    storage: "config",
    kind: "select",
    description: "Whether sending a prompt jumps to the latest message",
    default: "bottom",
    values: ["bottom", "keep"],
    labels: ["jump to latest", "keep position"],
    keywords: ["submit", "scroll position", "jump to latest", "follow"],
  },
  {
    title: "Thinking",
    section: "session",
    category: "Session",
    path: ["session", "thinking"],
    storage: "config",
    kind: "select",
    description: "Whether model thinking is shown in the chat",
    default: "hide",
    values: ["hide", "show"],
    keywords: ["reasoning", "chain of thought"],
  },
  {
    title: "Markdown",
    section: "session",
    category: "Session",
    path: ["session", "markdown"],
    storage: "config",
    kind: "select",
    description: "Whether chat markdown is rendered or shown as source",
    default: "rendered",
    values: ["source", "rendered"],
    keywords: ["syntax", "concealment", "rendering"],
  },
  {
    title: "Tool grouping",
    section: "session",
    category: "Session",
    path: ["session", "grouping"],
    storage: "config",
    kind: "select",
    description: "Whether consecutive reads and searches are grouped",
    default: "auto",
    values: ["none", "auto"],
    keywords: ["transcript", "messages", "reads", "searches"],
  },
  {
    title: "Verbosity",
    section: "session",
    category: "Session",
    path: ["session", "verbosity"],
    storage: "config",
    kind: "select",
    description: "How much tool activity is shown in the chat",
    default: "low",
    values: ["low", "medium", "high"],
    keywords: ["detail", "activity", "summary", "transcript"],
  },
  {
    title: "Tool output",
    section: "session",
    category: "Session",
    path: ["session", "toolOutput"],
    storage: "config",
    kind: "select",
    description: "Whether shell and tool output starts collapsed or expanded",
    default: "collapsed",
    values: ["collapsed", "expanded"],
    keywords: ["shell output", "expand", "collapse", "transcript", "tools"],
  },
  {
    title: "Transcript images",
    section: "session",
    category: "Session",
    path: ["session", "imagePreview"],
    storage: "config",
    kind: "boolean",
    description: "Whether images are shown in the chat",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["attachments", "images", "tool output"],
  },
  {
    title: "TPS",
    section: "session",
    category: "Session",
    path: ["session", "tps"],
    storage: "config",
    kind: "boolean",
    description: "Whether tokens per second are shown for responses",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["tokens per second", "throughput"],
  },
  {
    title: "New session location",
    section: "session",
    category: "Session",
    path: ["session", "newLocation"],
    storage: "config",
    kind: "select",
    description: "Directory new sessions start in",
    default: "launch",
    values: ["launch", "inherit"],
    labels: ["launch directory", "active session"],
    keywords: ["directory", "cwd", "inherit"],
  },

  // ── Permissions & Sandbox ───────────────────────────────────────────────────────────────────
  {
    title: "Default permission mode",
    section: "permissions",
    category: "Permissions",
    path: ["mode"],
    storage: "config",
    kind: "select",
    description: "Default permission mode for new sessions (--mode and MI_MODE override this)",
    default: "full-access",
    values: ["ask", "accept-edits", "full-access"],
    labels: ["ask", "accept edits", "full access"],
    keywords: ["permissions", "approval", "safety", "mode"],
  },
  {
    title: "Sandbox mode",
    section: "permissions",
    category: "Sandbox",
    path: ["sandbox", "mode"],
    storage: "config",
    kind: "select",
    description:
      "OS-level sandbox for supported harnesses (Claude Code, Codex, Copilot); auto uses workspace-write unless mode is full-access",
    default: "auto",
    values: ["auto", "workspace-write", "read-only", "off"],
    keywords: ["os sandbox", "security", "isolation", "seatbelt", "bubblewrap"],
  },
  {
    title: "Sandbox network",
    section: "permissions",
    category: "Sandbox",
    path: ["sandbox", "network"],
    storage: "config",
    kind: "select",
    description: "Whether commands inside the OS sandbox can access the network (auto disables when sandboxed)",
    default: "auto",
    values: ["auto", "on", "off"],
    keywords: ["network", "internet", "offline", "sandbox"],
  },
  {
    title: "Extra writable paths",
    section: "permissions",
    category: "Sandbox",
    path: ["sandbox", "writable"],
    storage: "config",
    kind: "list",
    description: "Comma-separated paths outside the workspace that sandboxed harnesses may write to (~ expands)",
    default: [],
    placeholder: "/tmp/cache, ~/.npm",
    keywords: ["sandbox", "writable", "filesystem", "paths", "allowWrite"],
  },

  // ── Tools & Agents ──────────────────────────────────────────────────────────────────────────
  {
    title: "Built-in Mi tools",
    section: "tools",
    category: "Built-in MCP Tools",
    path: ["builtinTools"],
    storage: "config",
    kind: "boolean",
    description: "Enable Mi's built-in MCP server; turning off omits all built-in Mi tools across harnesses",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["mcp", "mi tools", "builtin"],
  },
  {
    title: "Tool: subagent",
    section: "tools",
    category: "Built-in MCP Tools",
    path: ["builtinTools", "subagent"],
    storage: "config",
    kind: "boolean",
    description: "Allow harnesses to delegate work via Mi's subagent tool",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["delegation", "spawn", "builtinTools"],
  },
  {
    title: "Tool: switch_harness",
    section: "tools",
    category: "Built-in MCP Tools",
    path: ["builtinTools", "switch_harness"],
    storage: "config",
    kind: "boolean",
    description: "Allow harnesses to request handing off the session to another harness",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["handoff", "switch", "builtinTools"],
  },
  {
    title: "Tool: session_read",
    section: "tools",
    category: "Built-in MCP Tools",
    path: ["builtinTools", "session_read"],
    storage: "config",
    kind: "boolean",
    description: "Allow harnesses to inspect transcript messages from Mi sessions",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["transcript", "read session", "builtinTools"],
  },
  {
    title: "Tool: sudo",
    section: "tools",
    category: "Built-in MCP Tools",
    path: ["builtinTools", "sudo"],
    storage: "config",
    kind: "boolean",
    description: "Expose Mi's authenticated sudo tool when not sandboxed (omitted automatically on Windows)",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["root", "elevated", "privilege", "builtinTools"],
  },
  {
    title: "Subagent delegation",
    section: "tools",
    category: "Subagents",
    path: ["subagents"],
    storage: "config",
    kind: "boolean",
    description: "Enable Mi's subagent delegation tool (turning off keeps presets available via /agents)",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["agents", "delegation", "presets"],
  },
  {
    title: "Preset: @reviewer",
    section: "tools",
    category: "Subagents",
    path: ["subagents", "reviewer"],
    storage: "config",
    kind: "boolean",
    description: "Enable the built-in read-only code & diff reviewer preset",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["subagent", "agent", "review"],
  },
  {
    title: "Preset: @scout",
    section: "tools",
    category: "Subagents",
    path: ["subagents", "scout"],
    storage: "config",
    kind: "boolean",
    description: "Enable the built-in read-only codebase explorer & log digester preset",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["subagent", "agent", "explore", "search"],
  },
  {
    title: "Preset: @worker",
    section: "tools",
    category: "Subagents",
    path: ["subagents", "worker"],
    storage: "config",
    kind: "boolean",
    description: "Enable the built-in isolated worktree implementer preset",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["subagent", "agent", "implement"],
  },

  // ── Input & Terminal ────────────────────────────────────────────────────────────────────────
  {
    title: "Scroll speed",
    section: "input",
    category: "Input",
    path: ["scroll", "speed"],
    storage: "config",
    kind: "number",
    description: "How far each scroll step moves (Enter to type an exact value)",
    default: 3,
    step: 0.25,
    min: 0.25,
    max: 10,
    format: (value) => Number(value).toFixed(2),
    keywords: ["scrolling"],
  },
  {
    title: "Acceleration",
    section: "input",
    category: "Input",
    path: ["scroll", "acceleration"],
    storage: "config",
    kind: "boolean",
    description: "Whether scrolling speeds up the faster you scroll (overrides scroll speed)",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["scroll acceleration"],
  },
  {
    title: "Mouse",
    section: "input",
    category: "Input",
    path: ["mouse"],
    storage: "config",
    kind: "boolean",
    description: "Whether the interface responds to the mouse",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["mouse capture"],
  },
  {
    title: "Large pastes",
    section: "input",
    category: "Input",
    path: ["prompt", "paste"],
    storage: "config",
    kind: "select",
    description: "Whether large pastes are summarized or shown in full",
    default: "compact",
    values: ["compact", "full"],
    keywords: ["paste summary", "clipboard", "pasted content"],
  },
  {
    title: "Image previews",
    section: "input",
    category: "Input",
    path: ["prompt", "imagePreview"],
    storage: "config",
    kind: "boolean",
    description: "Whether attached images are previewed in the prompt",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["attachments", "clipboard", "images", "prompt"],
  },
  {
    title: "Leader timeout",
    section: "input",
    category: "Input",
    path: ["leader", "timeout"],
    storage: "config",
    kind: "number",
    description: "How long the leader key waits for the next key in milliseconds",
    default: 2000,
    step: 250,
    min: 250,
    max: 10000,
    integer: true,
    format: (value) => `${value} ms`,
    keywords: ["leader key", "shortcut timeout"],
  },
  {
    title: "Window title",
    section: "input",
    category: "Terminal",
    path: ["terminal", "title"],
    storage: "config",
    kind: "boolean",
    description: "Whether the window title shows the current session",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["terminal title", "tab title"],
  },
  {
    title: "Copy behavior",
    section: "input",
    category: "Terminal",
    path: ["terminal", "copy"],
    storage: "config",
    kind: "select",
    description: "Whether selecting text copies it immediately or manually",
    default: process.platform === "win32" ? "manual" : "select",
    values: ["manual", "select"],
    keywords: ["selection", "clipboard"],
  },

  // ── Workspace (Diffs, Worktrees, Sync) ──────────────────────────────────────────────────────
  {
    title: "Diff layout",
    section: "workspace",
    category: "Diffs",
    path: ["diffs", "view"],
    storage: "config",
    kind: "select",
    description: "Whether inline diffs are side by side or in one column (auto splits above 120 cols)",
    default: "auto",
    values: ["auto", "split", "unified"],
    keywords: ["diff layout", "split diff", "unified diff"],
  },
  {
    title: "Diff wrapping",
    section: "workspace",
    category: "Diffs",
    path: ["diffs", "wrap"],
    storage: "config",
    kind: "select",
    description: "Whether long lines in inline diffs wrap",
    default: "word",
    values: ["none", "word"],
    keywords: ["diff wrap", "word wrap", "line wrap"],
  },
  {
    title: "Worktree location",
    section: "workspace",
    category: "Worktrees",
    path: ["worktrees", "location"],
    storage: "config",
    kind: "text",
    description:
      "Where new worktrees go: ~, absolute path, or relative to repo root ({repo} expands to repo name; empty uses Mi data dir)",
    default: "",
    placeholder: "(Mi data directory)",
    keywords: ["worktree path", "directory", "folder", "git"],
  },
  {
    title: "Branch prefix",
    section: "workspace",
    category: "Worktrees",
    path: ["worktrees", "branchPrefix"],
    storage: "config",
    kind: "text",
    description: "Prefix for new worktree branch names (default mi/; empty disables prefix)",
    default: "mi/",
    placeholder: "mi/",
    keywords: ["worktree branch", "git branch", "prefix"],
  },
  {
    title: "Cleanup",
    section: "workspace",
    category: "Worktrees",
    path: ["worktrees", "cleanup"],
    storage: "config",
    kind: "cleanup",
    description: "When worktrees Mi created are removed: merged branch, never, or days unused (Enter for custom days)",
    default: "merged",
    values: ["merged", "never", 7, 14, 30],
    labels: ["when merged", "never", "after 7 days unused", "after 14 days unused", "after 30 days unused"],
    format: (value) => {
      if (value === "merged") return "when merged"
      if (value === "never") return "never"
      return `after ${value} day${Number(value) === 1 ? "" : "s"} unused`
    },
    keywords: ["worktree cleanup", "remove worktrees", "prune"],
  },
  {
    title: "Keep changed",
    section: "workspace",
    category: "Worktrees",
    path: ["worktrees", "keepDirty"],
    storage: "config",
    kind: "boolean",
    description: "Whether worktrees with uncommitted changes or unpushed commits are always kept",
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["dirty worktrees", "uncommitted", "unpushed"],
  },
  {
    title: "Instructions source",
    section: "workspace",
    category: "Sync",
    path: ["instructions", "source"],
    storage: "config",
    kind: "text",
    description: "Source AGENTS.md path for global instructions sync (empty uses ~/.config/mi/AGENTS.md or ~/.agents/AGENTS.md)",
    default: "",
    placeholder: "~/.config/mi/AGENTS.md",
    keywords: ["AGENTS.md", "CLAUDE.md", "instructions", "sync"],
  },
  {
    title: "Skills source",
    section: "workspace",
    category: "Sync",
    path: ["skills", "source"],
    storage: "config",
    kind: "text",
    description: "Shared skills source directory synced across harnesses (empty uses ~/.agents/skills)",
    default: "",
    placeholder: "~/.agents/skills",
    keywords: ["skills", "sync", "directory"],
  },

  // ── Chrome (Messages, Icons, Prompt) ────────────────────────────────────────────────────────
  {
    title: "User message style",
    section: "chrome",
    category: "Messages",
    path: ["style", "messages", "user_style"],
    storage: "style",
    styleKey: { section: "messages", key: "user_style" },
    kind: "select",
    description: "Visual framing of user messages in the transcript",
    default: defaultStyle.messages.user_style,
    values: ["bar", "box", "background", "plain"],
    keywords: ["messages", "user", "chrome", "style.toml"],
  },
  {
    title: "Tool block style",
    section: "chrome",
    category: "Messages",
    path: ["style", "messages", "tool_style"],
    storage: "style",
    styleKey: { section: "messages", key: "tool_style" },
    kind: "select",
    description: "Visual framing of tool calls: bar, compact bullets, bordered cards, or plain lines",
    default: defaultStyle.messages.tool_style,
    values: ["bar", "bullet", "box", "plain"],
    keywords: ["messages", "tools", "chrome", "style.toml"],
  },
  {
    title: "Assistant label",
    section: "chrome",
    category: "Messages",
    path: ["style", "messages", "assistant_label"],
    storage: "style",
    styleKey: { section: "messages", key: "assistant_label" },
    kind: "text",
    description: 'Header above assistant replies: "agent" (Build · model · time), "none", or custom text',
    default: defaultStyle.messages.assistant_label,
    maxLength: SCHEMA.messages.fields.assistant_label.maxLength,
    placeholder: "agent",
    keywords: ["assistant", "header", "label", "messages"],
  },
  {
    title: "Timestamps",
    section: "chrome",
    category: "Messages",
    path: ["style", "messages", "timestamps"],
    storage: "style",
    styleKey: { section: "messages", key: "timestamps" },
    kind: "select",
    description: "Show message timestamps as clock time, relative age, or hide them",
    default: defaultStyle.messages.timestamps,
    values: ["off", "on", "relative"],
    keywords: ["time", "clock", "messages"],
  },
  {
    title: "Message spacing",
    section: "chrome",
    category: "Messages",
    path: ["style", "messages", "spacing"],
    storage: "style",
    styleKey: { section: "messages", key: "spacing" },
    kind: "number",
    description: "Blank lines between transcript messages (0–4)",
    default: defaultStyle.messages.spacing,
    step: 1,
    min: 0,
    max: 4,
    integer: true,
    format: (value) => `${value} line${Number(value) === 1 ? "" : "s"}`,
    keywords: ["gap", "lines", "messages"],
  },
  {
    title: "Icon set",
    section: "chrome",
    category: "Icons",
    path: ["style", "icons", "set"],
    storage: "style",
    styleKey: { section: "icons", key: "set" },
    kind: "select",
    description: "Glyph set used across tools, todos, and prompts (nerd requires a Nerd Font)",
    default: defaultStyle.icons.set,
    values: ["unicode", "mi", "nerd", "ascii"],
    keywords: ["glyphs", "nerd font", "symbols", "icons"],
  },
  {
    title: "Spinner",
    section: "chrome",
    category: "Icons",
    path: ["style", "icons", "spinner"],
    storage: "style",
    styleKey: { section: "icons", key: "spinner" },
    kind: "select",
    description: "Activity spinner animation style",
    default: defaultStyle.icons.spinner,
    values: [...SPINNERS],
    keywords: ["loading", "busy", "icons"],
  },
  {
    title: "Tool glyph",
    section: "chrome",
    category: "Icons",
    path: ["style", "icons", "tool"],
    storage: "style",
    styleKey: { section: "icons", key: "tool" },
    kind: "text",
    description: "Uniform glyph for all tool lines (empty uses the icon set's per-tool glyphs)",
    default: defaultStyle.icons.tool,
    maxLength: 8,
    placeholder: "(icon set default)",
    keywords: ["symbol", "bullet", "icons"],
  },
  {
    title: "User glyph",
    section: "chrome",
    category: "Icons",
    path: ["style", "icons", "user"],
    storage: "style",
    styleKey: { section: "icons", key: "user" },
    kind: "text",
    description: "Glyph before user messages when user_style is plain (empty uses icon set default)",
    default: defaultStyle.icons.user,
    maxLength: 8,
    placeholder: "(icon set default)",
    keywords: ["symbol", "user", "icons"],
  },
  {
    title: "Assistant glyph",
    section: "chrome",
    category: "Icons",
    path: ["style", "icons", "assistant"],
    storage: "style",
    styleKey: { section: "icons", key: "assistant" },
    kind: "text",
    description: "Glyph before the assistant label (empty uses icon set default)",
    default: defaultStyle.icons.assistant,
    maxLength: 8,
    placeholder: "(icon set default)",
    keywords: ["symbol", "assistant", "icons"],
  },
  {
    title: "Prompt prefix",
    section: "chrome",
    category: "Prompt Chrome",
    path: ["style", "prompt", "prefix"],
    storage: "style",
    styleKey: { section: "prompt", key: "prefix" },
    kind: "text",
    description: 'Prefix shown before the prompt input, e.g. "❯ ", "› ", "> "',
    default: defaultStyle.prompt.prefix,
    maxLength: SCHEMA.prompt.fields.prefix.maxLength,
    placeholder: "(none)",
    keywords: ["prompt", "chevron", "prefix"],
  },
  {
    title: "Prompt placeholder",
    section: "chrome",
    category: "Prompt Chrome",
    path: ["style", "prompt", "placeholder"],
    storage: "style",
    styleKey: { section: "prompt", key: "placeholder" },
    kind: "text",
    description: "Placeholder text shown in an empty prompt (empty hides it)",
    default: defaultStyle.prompt.placeholder,
    maxLength: SCHEMA.prompt.fields.placeholder.maxLength,
    placeholder: "(hidden)",
    keywords: ["prompt", "hint", "empty"],
  },
  {
    title: "Footer separator",
    section: "chrome",
    category: "Prompt Chrome",
    path: ["style", "prompt", "separator"],
    storage: "style",
    styleKey: { section: "prompt", key: "separator" },
    kind: "text",
    description: "Separator string between prompt footer items",
    default: defaultStyle.prompt.separator,
    maxLength: SCHEMA.prompt.fields.separator.maxLength,
    placeholder: "·",
    keywords: ["prompt", "divider", "separator"],
  },
  {
    title: "Prompt footer items",
    section: "chrome",
    category: "Prompt Chrome",
    path: ["style", "prompt", "footer"],
    storage: "style",
    styleKey: { section: "prompt", key: "footer" },
    kind: "checklist",
    description: "Items shown in the prompt footer, in display order (Enter to toggle & reorder)",
    default: [...FOOTER_ITEMS],
    values: [...FOOTER_ITEMS],
    keywords: ["footer", "model", "agent", "effort", "mode", "limits", "harness"],
  },
  {
    title: "Prompt status line",
    section: "chrome",
    category: "Prompt Chrome",
    path: ["style", "prompt", "status"],
    storage: "style",
    styleKey: { section: "prompt", key: "status" },
    kind: "checklist",
    description: "Items shown on the status line below the prompt (Enter to toggle & reorder)",
    default: [...DEFAULT_STATUS_ITEMS],
    values: [...STATUS_ITEMS],
    keywords: ["status", "hints", "location", "usage", "model"],
  },

  // ── Borders & Splash ────────────────────────────────────────────────────────────────────────
  {
    title: "Default border",
    section: "borders-splash",
    category: "Borders",
    path: ["style", "borders", "default"],
    storage: "style",
    styleKey: { section: "borders", key: "default" },
    kind: "select",
    description: "Fallback border style applied to every element that does not set its own",
    default: defaultStyle.borders.default,
    values: BORDER_DEFAULT_OPTIONS,
    labels: BORDER_DEFAULT_LABELS,
    keywords: ["border", "frame", "chrome"],
  },
  {
    title: "Prompt border",
    section: "borders-splash",
    category: "Borders",
    path: ["style", "borders", "prompt"],
    storage: "style",
    styleKey: { section: "borders", key: "prompt" },
    kind: "select",
    description: "Border style around the prompt input",
    default: defaultStyle.borders.prompt,
    values: BORDER_OPTIONS,
    keywords: ["border", "prompt"],
  },
  {
    title: "Dialog border",
    section: "borders-splash",
    category: "Borders",
    path: ["style", "borders", "dialog"],
    storage: "style",
    styleKey: { section: "borders", key: "dialog" },
    kind: "select",
    description: "Border style around dialogs and pickers",
    default: defaultStyle.borders.dialog,
    values: BORDER_OPTIONS,
    keywords: ["border", "dialog", "modal"],
  },
  {
    title: "Tool border",
    section: "borders-splash",
    category: "Borders",
    path: ["style", "borders", "tool"],
    storage: "style",
    styleKey: { section: "borders", key: "tool" },
    kind: "select",
    description: "Border style around tool blocks (shell, edits, todos)",
    default: defaultStyle.borders.tool,
    values: BORDER_OPTIONS,
    keywords: ["border", "tool"],
  },
  {
    title: "Toast border",
    section: "borders-splash",
    category: "Borders",
    path: ["style", "borders", "toast"],
    storage: "style",
    styleKey: { section: "borders", key: "toast" },
    kind: "select",
    description: "Border style around toast notifications",
    default: defaultStyle.borders.toast,
    values: BORDER_OPTIONS,
    keywords: ["border", "toast", "notifications"],
  },
  {
    title: "User message border",
    section: "borders-splash",
    category: "Borders",
    path: ["style", "borders", "user_message"],
    storage: "style",
    styleKey: { section: "borders", key: "user_message" },
    kind: "select",
    description: "Border style around user messages when user_style is bar or box",
    default: defaultStyle.borders.user_message,
    values: BORDER_OPTIONS,
    keywords: ["border", "user message"],
  },
  {
    title: "Code diff border",
    section: "borders-splash",
    category: "Borders",
    path: ["style", "borders", "code"],
    storage: "style",
    styleKey: { section: "borders", key: "code" },
    kind: "select",
    description: "Border style around inline diffs inside edit blocks",
    default: defaultStyle.borders.code,
    values: BORDER_OPTIONS,
    keywords: ["border", "code", "diff"],
  },
  {
    title: "Show splash",
    section: "borders-splash",
    category: "Splash",
    path: ["style", "splash", "show"],
    storage: "style",
    styleKey: { section: "splash", key: "show" },
    kind: "boolean",
    description: "Whether to show the home screen splash header",
    default: defaultStyle.splash.show,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["home", "logo", "splash"],
  },
  {
    title: "Splash art",
    section: "borders-splash",
    category: "Splash",
    path: ["style", "splash", "art"],
    storage: "style",
    styleKey: { section: "splash", key: "art" },
    kind: "select",
    description: "Home splash style: Mi icon, block wordmark text, or compact left-aligned header",
    default: defaultStyle.splash.art,
    values: [...SPLASH_ART],
    keywords: ["logo", "wordmark", "icon", "splash"],
  },
  {
    title: "Splash icon size",
    section: "borders-splash",
    category: "Splash",
    path: ["style", "splash", "icon_size"],
    storage: "style",
    styleKey: { section: "splash", key: "icon_size" },
    kind: "select",
    description: "Mi icon height: large (9 rows) or small (6 rows)",
    default: defaultStyle.splash.icon_size,
    values: [...ICON_SIZES],
    keywords: ["logo", "size", "splash"],
  },
  {
    title: "Splash icon style",
    section: "borders-splash",
    category: "Splash",
    path: ["style", "splash", "icon_style"],
    storage: "style",
    styleKey: { section: "splash", key: "icon_style" },
    kind: "select",
    description: "Shading of the large Mi icon: shadow, bevel, or gradient",
    default: defaultStyle.splash.icon_style,
    values: [...ICON_STYLES],
    keywords: ["logo", "shadow", "bevel", "splash"],
  },
  {
    title: "Splash text",
    section: "borders-splash",
    category: "Splash",
    path: ["style", "splash", "text"],
    storage: "style",
    styleKey: { section: "splash", key: "text" },
    kind: "text",
    description: 'Wordmark text used when splash art is "text" or "compact"',
    default: defaultStyle.splash.text,
    maxLength: SCHEMA.splash.fields.text.maxLength,
    placeholder: "mi",
    keywords: ["wordmark", "banner", "splash"],
  },
  {
    title: "Splash art file",
    section: "borders-splash",
    category: "Splash",
    path: ["style", "splash", "art_file"],
    storage: "style",
    styleKey: { section: "splash", key: "art_file" },
    kind: "text",
    description: "Path to a custom ASCII art text file replacing the icon and text (~ expands)",
    default: defaultStyle.splash.art_file,
    placeholder: "(none)",
    keywords: ["ascii", "file", "banner", "splash"],
  },
  {
    title: "Splash tagline",
    section: "borders-splash",
    category: "Splash",
    path: ["style", "splash", "tagline"],
    storage: "style",
    styleKey: { section: "splash", key: "tagline" },
    kind: "text",
    description: "Text displayed below the splash art (empty hides it)",
    default: defaultStyle.splash.tagline,
    maxLength: SCHEMA.splash.fields.tagline.maxLength,
    placeholder: "(hidden)",
    keywords: ["subtitle", "splash"],
  },
  {
    title: "Splash alignment",
    section: "borders-splash",
    category: "Splash",
    path: ["style", "splash", "align"],
    storage: "style",
    styleKey: { section: "splash", key: "align" },
    kind: "select",
    description: "Horizontal alignment of the splash header",
    default: defaultStyle.splash.align,
    values: ["center", "left"],
    keywords: ["align", "splash"],
  },
  {
    title: "Splash gradient",
    section: "borders-splash",
    category: "Splash",
    path: ["style", "splash", "gradient"],
    storage: "style",
    styleKey: { section: "splash", key: "gradient" },
    kind: "select",
    description: "How splash colors blend across the art",
    default: defaultStyle.splash.gradient,
    values: ["none", "horizontal", "vertical"],
    keywords: ["colors", "gradient", "splash"],
  },
  {
    title: "Splash colors",
    section: "borders-splash",
    category: "Splash",
    path: ["style", "splash", "colors"],
    storage: "style",
    styleKey: { section: "splash", key: "colors" },
    kind: "list",
    description: "Comma-separated hex colors (#rrggbb) or palette names (accent, blue, cyan, …)",
    default: [...defaultStyle.splash.colors],
    placeholder: "accent",
    validate: (value) => {
      if (!Array.isArray(value) || value.length === 0) return "Enter at least one hex color or palette name"
      const bad = value.find((item) => typeof item !== "string" || !item || !isColorValue(item))
      if (bad !== undefined) return `Invalid color "${bad}" (use #rrggbb or a palette name like accent)`
      return undefined
    },
    keywords: ["palette", "gradient", "splash"],
  },
]

export function settingID(setting: Setting): string {
  return setting.path.join(".")
}

/**
 * Returns the static catalog plus dynamic toggle entries for any custom subagent presets
 * (discovered via `agentNames` or already present as keys in `config.subagents`).
 */
export function buildSettingsList(
  config: Pick<ResolvedConfig, "subagents"> | undefined,
  agentNames: readonly string[] = [],
): Setting[] {
  const known = new Set<string>(DEFAULT_SUBAGENT_PRESETS)
  const extra = new Set<string>()
  if (config?.subagents && typeof config.subagents === "object") {
    for (const key of Object.keys(config.subagents)) {
      if (!known.has(key)) extra.add(key)
    }
  }
  for (const name of agentNames) {
    if (name && name !== "build" && name !== "plan" && !known.has(name)) extra.add(name)
  }
  if (extra.size === 0) return settings

  const dynamic: Setting[] = [...extra].sort().map((name) => ({
    title: `Preset: @${name}`,
    section: "tools",
    category: "Subagents",
    path: ["subagents", name],
    storage: "config",
    kind: "boolean",
    description: `Enable the custom @${name} subagent preset`,
    default: true,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["subagent", "agent", "custom", name],
  }))

  const lastSubagentIndex = settings.findLastIndex((item) => item.category === "Subagents")
  if (lastSubagentIndex < 0) return [...settings, ...dynamic]
  return [...settings.slice(0, lastSubagentIndex + 1), ...dynamic, ...settings.slice(lastSubagentIndex + 1)]
}

export type SettingsReadEnv = {
  readonly config: ResolvedConfig
  readonly style: Style
  readonly customPresets: Readonly<Record<string, StylePatch>>
  readonly themeName: string
  readonly themeMode: "system" | "dark" | "light"
  readonly availableThemes: readonly string[]
  readonly supportedThemeModes: readonly ("dark" | "light")[]
  readonly hasStyleOverride?: (section: string | undefined, key: string) => boolean
}

/** Reads the current saved value for a single setting from config/style/theme state. */
export function readSavedValue(setting: Setting, env: SettingsReadEnv): unknown {
  const id = settingID(setting)
  if (id === "theme.name") return env.themeName
  if (id === "theme.mode") return env.themeMode

  if (setting.storage === "style" && setting.styleKey) {
    if (setting.styleKey.section === undefined) {
      return (env.style as unknown as Record<string, unknown>)[setting.styleKey.key] ?? setting.default
    }
    const section = (env.style as unknown as Record<string, Record<string, unknown>>)[setting.styleKey.section]
    const raw = section?.[setting.styleKey.key]
    return Array.isArray(raw) ? [...raw] : (raw ?? setting.default)
  }

  // Special config.json mappings
  if (id === "mode") return env.config.mode ?? "full-access"

  if (id === "sandbox.mode") {
    const sb = env.config.sandbox
    if (typeof sb === "string") return sb
    return sb?.mode ?? "auto"
  }
  if (id === "sandbox.network") {
    const sb = env.config.sandbox
    if (sb && typeof sb === "object" && typeof sb.network === "boolean") return sb.network ? "on" : "off"
    return "auto"
  }
  if (id === "sandbox.writable") {
    const sb = env.config.sandbox
    if (sb && typeof sb === "object" && Array.isArray(sb.writable)) return [...sb.writable]
    return []
  }

  if (id === "builtinTools") {
    return env.config.builtinTools !== false
  }
  if (setting.path[0] === "builtinTools" && setting.path.length === 2) {
    const tool = setting.path[1] as BuiltinToolKey
    const bt = env.config.builtinTools
    if (bt === false) return false
    if (bt && typeof bt === "object") return bt[tool] !== false
    return true
  }

  if (id === "subagents") {
    return env.config.subagents !== false
  }
  if (setting.path[0] === "subagents" && setting.path.length === 2) {
    const preset = setting.path[1]!
    const sa = env.config.subagents
    if (sa === false) return false
    if (sa && typeof sa === "object") return sa[preset] !== false
    return true
  }

  if (id === "instructions.source") {
    const raw = env.config.instructions?.source
    return typeof raw === "string" ? raw : ""
  }
  if (id === "skills.source") {
    return env.config.skills?.source ?? ""
  }
  if (id === "worktrees.location") {
    return env.config.worktrees?.location ?? ""
  }
  if (id === "worktrees.branchPrefix") {
    return env.config.worktrees?.branchPrefix ?? "mi/"
  }

  const current = setting.path.reduce<unknown>((result, key) => {
    if (!result || typeof result !== "object") return undefined
    return (result as Record<string, unknown>)[key]
  }, env.config)
  return current ?? setting.default
}

/** Returns dynamic choice list for a select/boolean/cleanup setting. */
export function settingValues(setting: Setting, env: SettingsReadEnv): readonly unknown[] | undefined {
  const id = settingID(setting)
  if (id === "theme.name") return env.availableThemes
  if (id === "theme.mode") return ["system", ...env.supportedThemeModes]
  if (id === "style.preset") {
    const custom = Object.keys(env.customPresets)
      .filter((name) => !(PRESETS as readonly string[]).includes(name))
      .sort()
    return [...PRESETS, ...custom]
  }
  return setting.values
}

/**
 * Resolves the effective `Style` under the current draft (so changing `style.preset`, `spacing.density`,
 * or `borders.default` immediately previews inherited defaults for any style field not explicitly overridden).
 */
export function resolveDraftStyle(
  items: readonly Setting[],
  env: SettingsReadEnv,
  draftValues: Readonly<Record<string, unknown>>,
  resets: ReadonlySet<string>,
): Style {
  const raw: Record<string, unknown> = {}
  const hasOverride = env.hasStyleOverride ?? (() => false)

  for (const item of items) {
    if (item.storage !== "style" || !item.styleKey) continue
    const id = settingID(item)
    if (resets.has(id)) continue

    let value: unknown
    if (Object.hasOwn(draftValues, id)) {
      value = draftValues[id]
    } else if (hasOverride(item.styleKey.section, item.styleKey.key)) {
      value = readSavedValue(item, env)
    } else {
      continue
    }

    if (item.styleKey.section === undefined) {
      raw[item.styleKey.key] = value
    } else {
      const table = (raw[item.styleKey.section] as Record<string, unknown> | undefined) ?? {}
      table[item.styleKey.key] = Array.isArray(value) ? [...value] : value
      raw[item.styleKey.section] = table
    }
  }

  // Carry preset when saved style already uses a non-default preset even without hasOverride (e.g. fallback context)
  if (raw.preset === undefined && !resets.has("style.preset") && env.style.preset !== "opencode") {
    raw.preset = env.style.preset
  }

  return validateStyle(raw, () => undefined, env.customPresets).style
}

/** Returns the effective value to display for `setting` in the draft form. */
export function effectiveSettingValue(
  setting: Setting,
  env: SettingsReadEnv,
  draftValues: Readonly<Record<string, unknown>>,
  resets: ReadonlySet<string>,
  draftStyle: Style,
): unknown {
  const id = settingID(setting)
  if (Object.hasOwn(draftValues, id)) return draftValues[id]
  if (setting.storage === "style" && setting.styleKey) {
    if (setting.styleKey.section === undefined) {
      return (draftStyle as unknown as Record<string, unknown>)[setting.styleKey.key] ?? setting.default
    }
    const section = (draftStyle as unknown as Record<string, Record<string, unknown>>)[setting.styleKey.section]
    const val = section?.[setting.styleKey.key]
    return Array.isArray(val) ? [...val] : (val ?? setting.default)
  }
  if (resets.has(id)) return Array.isArray(setting.default) ? [...setting.default] : setting.default
  return readSavedValue(setting, env)
}

/** Formats a setting's value for concise single-line display in a form row. */
export function formatSettingValue(setting: Setting, value: unknown): string {
  if (setting.format) return setting.format(value)
  if (setting.kind === "checklist" || setting.kind === "list") {
    const arr = Array.isArray(value) ? value : []
    if (arr.length === 0) return "(none)"
    return arr.join(", ")
  }
  if (setting.kind === "text") {
    const str = typeof value === "string" ? value : ""
    if (str === "") return setting.placeholder ?? "(empty)"
    return str
  }
  const index = setting.values?.indexOf(value)
  if (index !== undefined && index >= 0 && setting.labels?.[index] !== undefined) {
    return setting.labels[index]!
  }
  return String(value)
}

/** Parses and validates raw text entered by the user for text, number, list, or cleanup fields. */
export function parseInlineEdit(
  setting: Setting,
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (setting.kind === "text") {
    const value = raw
    if (setting.maxLength !== undefined && [...value].length > setting.maxLength) {
      return { ok: false, error: `Must be at most ${setting.maxLength} characters` }
    }
    const err = setting.validate?.(value)
    if (err) return { ok: false, error: err }
    return { ok: true, value }
  }

  if (setting.kind === "number") {
    const trimmed = raw.trim()
    if (!trimmed) return { ok: false, error: "Enter a number" }
    const num = Number(trimmed)
    if (!Number.isFinite(num)) return { ok: false, error: "Must be a valid number" }
    if (setting.integer && !Number.isInteger(num)) return { ok: false, error: "Must be a whole number" }
    if (setting.min !== undefined && num < setting.min) return { ok: false, error: `Must be at least ${setting.min}` }
    if (setting.max !== undefined && num > setting.max) return { ok: false, error: `Must be at most ${setting.max}` }
    return { ok: true, value: num }
  }

  if (setting.kind === "cleanup") {
    const trimmed = raw.trim().toLowerCase()
    if (trimmed === "merged" || trimmed === "never") return { ok: true, value: trimmed }
    const days = Number(trimmed)
    if (!Number.isFinite(days) || days <= 0) return { ok: false, error: 'Use "merged", "never", or a positive number of days' }
    return { ok: true, value: days }
  }

  if (setting.kind === "list") {
    const items = raw
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
    const unique = [...new Set(items)]
    const err = setting.validate?.(unique)
    if (err) return { ok: false, error: err }
    return { ok: true, value: unique }
  }

  return { ok: true, value: raw }
}

export type DraftSavePlan = {
  readonly dirtyIds: ReadonlySet<string>
  readonly hasConfigChanges: boolean
  readonly themeName?: string
  readonly themeMode?: "system" | "dark" | "light"
  readonly styleChanges: readonly StyleChange[]
  readonly applyConfig: (draft: Record<string, any>) => void
}

/**
 * Computes the minimal diff between the saved state and the user's draft edits + resets.
 * Only actually modified fields are written to `config.json` or `style.toml`.
 */
export function buildSavePlan(
  items: readonly Setting[],
  env: SettingsReadEnv,
  draftValues: Readonly<Record<string, unknown>>,
  resets: ReadonlySet<string>,
): DraftSavePlan {
  const dirtyIds = new Set<string>()
  const draftStyle = resolveDraftStyle(items, env, draftValues, resets)
  const styleChanges: StyleChange[] = []
  let themeName: string | undefined
  let themeMode: "system" | "dark" | "light" | undefined
  const configMutations: Array<(draft: Record<string, any>) => void> = []

  const hasOverride = env.hasStyleOverride ?? (() => false)

  // Group-tracked config sections that compose into a single key in config.json
  let sandboxDirty = false
  let builtinToolsDirty = false
  let subagentsDirty = false

  for (const item of items) {
    const id = settingID(item)
    const saved = readSavedValue(item, env)
    const hasDraft = Object.hasOwn(draftValues, id)
    const isReset = resets.has(id)

    if (item.storage === "theme") {
      const next = effectiveSettingValue(item, env, draftValues, resets, draftStyle)
      if (!isDeepEqual(next, saved)) {
        dirtyIds.add(id)
        if (id === "theme.name") themeName = String(next)
        if (id === "theme.mode") themeMode = next as "system" | "dark" | "light"
      }
      continue
    }

    if (item.storage === "style" && item.styleKey) {
      if (isReset) {
        if (hasOverride(item.styleKey.section, item.styleKey.key)) {
          dirtyIds.add(id)
          styleChanges.push({ section: item.styleKey.section, key: item.styleKey.key, value: undefined })
        }
        continue
      }
      if (!hasDraft) continue
      const next = draftValues[id]
      if (!isDeepEqual(next, saved)) {
        dirtyIds.add(id)
        styleChanges.push({
          section: item.styleKey.section,
          key: item.styleKey.key,
          value: next as TomlValue,
        })
      }
      continue
    }

    // Config storage
    const next = effectiveSettingValue(item, env, draftValues, resets, draftStyle)
    if (isDeepEqual(next, saved) && !isReset) continue
    if (isDeepEqual(next, saved) && isReset) {
      // Even if effective value equals default, check if an explicit key should be removed on reset
      const rawExists = hasRawConfigPath(env.config, item.path)
      if (!rawExists) continue
    }

    dirtyIds.add(id)

    if (item.path[0] === "sandbox") {
      sandboxDirty = true
      continue
    }
    if (item.path[0] === "builtinTools") {
      builtinToolsDirty = true
      continue
    }
    if (item.path[0] === "subagents") {
      subagentsDirty = true
      continue
    }

    if (id === "instructions.source") {
      const str = typeof next === "string" ? next.trim() : ""
      configMutations.push((draft) => {
        if (!str) {
          if (draft.instructions && typeof draft.instructions === "object") {
            delete draft.instructions.source
            if (Object.keys(draft.instructions).length === 0) delete draft.instructions
          }
        } else {
          if (!draft.instructions || typeof draft.instructions !== "object") draft.instructions = {}
          draft.instructions.source = str
        }
      })
      continue
    }

    if (id === "skills.source") {
      const str = typeof next === "string" ? next.trim() : ""
      configMutations.push((draft) => {
        if (!str) {
          if (draft.skills && typeof draft.skills === "object") {
            delete draft.skills.source
            if (Object.keys(draft.skills).length === 0) delete draft.skills
          }
        } else {
          if (!draft.skills || typeof draft.skills !== "object") draft.skills = {}
          draft.skills.source = str
        }
      })
      continue
    }

    if (id === "worktrees.location") {
      const str = typeof next === "string" ? next.trim() : ""
      configMutations.push((draft) => {
        if (!str) {
          if (draft.worktrees && typeof draft.worktrees === "object") {
            delete draft.worktrees.location
            if (Object.keys(draft.worktrees).length === 0) delete draft.worktrees
          }
        } else {
          if (!draft.worktrees || typeof draft.worktrees !== "object") draft.worktrees = {}
          draft.worktrees.location = str
        }
      })
      continue
    }

    if (id === "worktrees.branchPrefix") {
      const str = typeof next === "string" ? next.trim() : "mi/"
      configMutations.push((draft) => {
        if (isReset || str === "mi/") {
          if (draft.worktrees && typeof draft.worktrees === "object") {
            delete draft.worktrees.branchPrefix
            if (Object.keys(draft.worktrees).length === 0) delete draft.worktrees
          }
        } else {
          if (!draft.worktrees || typeof draft.worktrees !== "object") draft.worktrees = {}
          draft.worktrees.branchPrefix = str
        }
      })
      continue
    }

    if (id === "mode") {
      configMutations.push((draft) => {
        if (isReset) delete draft.mode
        else draft.mode = next
      })
      continue
    }

    // Standard nested config.json key
    configMutations.push((draft) => {
      if (isReset) {
        deleteConfigPath(draft, item.path)
        return
      }
      setConfigPath(draft, item.path, next)
    })
  }

  if (sandboxDirty) {
    const modeItem = items.find((i) => settingID(i) === "sandbox.mode")!
    const netItem = items.find((i) => settingID(i) === "sandbox.network")!
    const writeItem = items.find((i) => settingID(i) === "sandbox.writable")!
    const mode = String(effectiveSettingValue(modeItem, env, draftValues, resets, draftStyle))
    const network = String(effectiveSettingValue(netItem, env, draftValues, resets, draftStyle))
    const writable = effectiveSettingValue(writeItem, env, draftValues, resets, draftStyle) as string[]
    configMutations.push((draft) => {
      if (network === "auto" && writable.length === 0) {
        if (mode === "auto") delete draft.sandbox
        else draft.sandbox = mode
        return
      }
      const obj: Record<string, unknown> = {}
      if (mode !== "auto") obj.mode = mode
      if (network !== "auto") obj.network = network === "on"
      if (writable.length > 0) obj.writable = [...writable]
      draft.sandbox = obj
    })
  }

  if (builtinToolsDirty) {
    const masterItem = items.find((i) => settingID(i) === "builtinTools")!
    const master = Boolean(effectiveSettingValue(masterItem, env, draftValues, resets, draftStyle))
    const toolStates = Object.fromEntries(
      BUILTIN_TOOL_KEYS.map((tool) => {
        const item = items.find((i) => settingID(i) === `builtinTools.${tool}`)!
        return [tool, Boolean(effectiveSettingValue(item, env, draftValues, resets, draftStyle))]
      }),
    ) as Record<BuiltinToolKey, boolean>
    configMutations.push((draft) => {
      if (!master) {
        draft.builtinTools = false
        return
      }
      const disabled = Object.fromEntries(
        BUILTIN_TOOL_KEYS.filter((tool) => !toolStates[tool]).map((tool) => [tool, false]),
      )
      if (Object.keys(disabled).length === 0) delete draft.builtinTools
      else draft.builtinTools = disabled
    })
  }

  if (subagentsDirty) {
    const masterItem = items.find((i) => settingID(i) === "subagents")!
    const master = Boolean(effectiveSettingValue(masterItem, env, draftValues, resets, draftStyle))
    const presetItems = items.filter((i) => i.path[0] === "subagents" && i.path.length === 2)
    const disabled: Record<string, boolean> = {}
    for (const item of presetItems) {
      const enabled = Boolean(effectiveSettingValue(item, env, draftValues, resets, draftStyle))
      if (!enabled) disabled[item.path[1]!] = false
    }
    configMutations.push((draft) => {
      if (!master) {
        draft.subagents = false
        return
      }
      if (Object.keys(disabled).length === 0) delete draft.subagents
      else draft.subagents = disabled
    })
  }

  return {
    dirtyIds,
    hasConfigChanges: configMutations.length > 0,
    themeName,
    themeMode,
    styleChanges,
    applyConfig: (draft) => {
      for (const mutate of configMutations) mutate(draft)
    },
  }
}

function hasRawConfigPath(config: Record<string, unknown>, path: readonly string[]): boolean {
  if (path.length === 2 && path[0] === "sandbox" && path[1] === "mode" && typeof config.sandbox === "string") {
    return true
  }
  let cursor: unknown = config
  for (const segment of path) {
    if (!cursor || typeof cursor !== "object" || !(segment in (cursor as Record<string, unknown>))) return false
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor !== undefined
}

function setConfigPath(draft: Record<string, any>, path: readonly string[], value: unknown) {
  const parent = path.slice(0, -1).reduce<Record<string, any>>((result, key) => {
    if (!result[key] || typeof result[key] !== "object") result[key] = {}
    return result[key]
  }, draft)
  parent[path.at(-1)!] = value
}

function deleteConfigPath(draft: Record<string, any>, path: readonly string[]) {
  if (path.length === 0) return
  if (path.length === 1) {
    delete draft[path[0]!]
    return
  }
  const parents: Array<{ obj: Record<string, any>; key: string }> = []
  let cursor: any = draft
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i]!
    if (!cursor || typeof cursor !== "object" || !cursor[key] || typeof cursor[key] !== "object") return
    parents.push({ obj: cursor, key })
    cursor = cursor[key]
  }
  delete cursor[path.at(-1)!]
  for (let i = parents.length - 1; i >= 0; i--) {
    const { obj, key } = parents[i]!
    if (Object.keys(obj[key]).length === 0) delete obj[key]
  }
}
