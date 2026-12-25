---
title: Interface & sidebar
section: Use
order: 3
description: Left sidebar, session tabs, live inspector panels, subagent picker, transcript navigation, prompt tools, usage limits and alerts.
---

# Interface & sidebar

Mi wraps every harness in one workspace: a collapsible left sidebar with session tabs and live session info, transcript navigation and export tools, a power-user composer, and proactive alerts.

## Left sidebar

The left sidebar holds open session tabs on top and live session info underneath.

- Toggle with <kbd>leader</kbd> <kbd>b</kbd>, or drag its inner border to resize (`[spacing] sidebar_width` in [`style.toml`](styling.md#spacing)).
- Drag narrower than 12 cells to collapse to an icon rail. On narrow terminals it undocks and moves tabs to a top strip (<kbd>leader</kbd> <kbd>b</kbd> opens it as an overlay drawer).
- Hide by default with `[layout] sidebar = "hide"` in [`style.toml`](styling.md#layout), or pick a single-column [preset](styling.md#presets) (`claude`, `codex`, `pi`, `gemini`, `fx`)—open vertical tabs automatically fall back to the top strip instead of disappearing.

## Session tabs

Open sessions appear as tabs in the left sidebar (`vertical`, falling back to a top strip when narrow or when `[layout] sidebar = "hide"`) or across a top tab bar (`horizontal`, with a compact inspector on the right). Tabs show live status indicators (spinner while working, `!` permission needed, `?` question pending, unread glow) and hide automatically inside Herdr, Rex, and cmux (`tabs.mode: "auto"`).

Drag tabs to reorder or right-click to rename, copy ID, or close. See [`tabs`](configuration.md#tabs) for all tab options and [Keybindings](keybindings.md#tabs) for switching, unread jumps, and reopen shortcuts.

## Session inspector

Toggle the inspector with `sidebar.inspector` (`auto` | `show` | `hide`; `auto` hides it inside Herdr, Rex, and cmux) or `sidebar.inspector.toggle` in the palette, or disable individual panels by plugin ID under [`plugins`](configuration.md#plugins):

| Panel | Shows |
|---|---|
| **Todos** | Live task checklist with completed/total count (collapsible when >2 items) |
| **Subagents** | Active and finished child sessions; click to open a transcript |
| **Files** | Modified files with `+`/`-` line counts; click to open `/diff` |
| **Context** | Context usage bar (color-shifts at 75% and 90%), tokens, and cost |
| **Limits** | Plan usage limit bars (e.g. 5-hour or weekly quotas) |
| **Workspace footer** | Directory, Git branch, and clickable GitHub `#PR` link (auto-detected on GitHub repos; disable with `git.forge: "off"`); click directory for quick actions |

## Subagent composer picker

Press <kbd>↓</kbd> with an empty prompt to open an inline subagent picker above the composer:

- Browse running and finished subagents (<kbd>ctrl+a</kbd> toggles inactive).
- Press <kbd>enter</kbd> to open a subagent's transcript, or <kbd>ctrl+d</kbd> to interrupt a running one.
- Press <kbd>↑</kbd> from inside a subagent session to return to its parent.

## Transcript navigation, verbosity & export

- **Timeline (`/timeline`, <kbd>leader</kbd> <kbd>g</kbd>):** Fuzzy-filter user messages with live preview, then **Jump**, **Revert**, **Copy**, or **Fork**.
- **In-session find (`/find`, <kbd>leader</kbd> <kbd>f</kbd> / <kbd>super+f</kbd>):** Incremental search across prose, headings, tables, and code blocks with live `N of M` count (<kbd>enter</kbd>/<kbd>↓</kbd> next, <kbd>shift+enter</kbd>/<kbd>↑</kbd> previous).
- **Verbosity & display:** Cycle transcript detail (`low`, `medium`, `high`) in `/settings` or `session.verbosity.cycle`; adjust tool expansion, grouping, reasoning, scrollbar, Markdown, and tokens/sec under [`session.*`](configuration.md#sidebar-session-view).
- **Copy & export:** Drag-select copies immediately on macOS/Linux (`terminal.copy: "select"`). Use `/copy` (<kbd>leader</kbd> <kbd>y</kbd>) for the last reply, `session.copy` for the full transcript, or `/export` (<kbd>leader</kbd> <kbd>x</kbd>) for Markdown/JSON export with thinking/tools and sanitization toggles.

## Prompt & editor workflow

- **Queue & steering:** <kbd>enter</kbd> steers a running turn (or queues when the harness doesn't steer); <kbd>alt+enter</kbd> queues explicitly. Manage queued prompts with <kbd>leader</kbd> <kbd>q</kbd> (<kbd>enter</kbd> steer now, <kbd>ctrl+u</kbd> pull to composer, <kbd>ctrl+d</kbd> remove). Press <kbd>esc</kbd> twice to interrupt.
- **History & stash:** <kbd>alt+r</kbd> fuzzy-searches sent prompts without losing your draft. Palette actions `prompt.stash`, `prompt.stash.pop`, and `prompt.stash.list` stash drafts manually (tab switches auto-stash per session).
- **External editor (`/editor`, <kbd>leader</kbd> <kbd>e</kbd>):** Edit the prompt in `$VISUAL` / `$EDITOR`, expanding compact paste placeholders and realigning `@` mentions on save.
- **Active editor context:** When enabled, attaches your open file and selection from VS Code, Cursor, JetBrains, or Zed — see [`prompt.editor`](configuration.md#prompt).
- **Inline shell (`!`) & attachments:** Prefix `!` to run a shell command (`$SHELL -c`) into the transcript; paste clipboard images (<kbd>ctrl+v</kbd>) or drag up to 32 local files (images, PDFs, MP4/MOV/M4V videos).

## Usage limits, `/stats` & alerts

- **Plan limits (`/usage`):** Inspect quota windows and per-model breakdowns; Mi refreshes limits after each turn and warns when approaching a cap.
- **Analytics (`/stats` & `/improve`):** View local spend, cache rates, and friction in `/stats` (<kbd>←</kbd>/<kbd>→</kbd> or <kbd>1</kbd>–<kbd>4</kbd>, <kbd>tab</kbd> period, <kbd>p</kbd> this project, <kbd>c</kbd> copy Markdown), or mine workflow fixes in `/improve`. See [`mi stats`](cli.md#mi-stats) and [`mi improve`](cli.md#mi-improve).
- **Attention alerts:** Enable sounds and unfocused desktop notifications per event under [`attention`](configuration.md#attention) in `config.json` (or `/settings`).
