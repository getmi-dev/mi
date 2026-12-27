---
title: Interface & inspector
section: Use
order: 3
description: Optional session inspector (left, right, top, or bottom), subagent picker, transcript navigation, prompt tools, and usage limits.
---

# Interface & inspector

Mi wraps every harness in one workspace designed to live inside terminal multiplexers (Herdr, cmux, tmux, Rex, Zellij) or standalone terminals: an optional session inspector you can dock on any edge, `/sessions` for switching, transcript navigation and export tools, a power-user composer, and proactive alerts.

## Session inspector

Place the session inspector anywhere with `sidebar.inspector` in `config.json` (or `/settings`):

- **`auto` (default):** Docks as a left sidebar in standalone terminals and hides automatically inside Herdr, Rex, and cmux (where the multiplexer owns chrome and panes).
- **`off`:** Always hidden.
- **`left` / `right`:** Full docked inspector sidebar on the chosen side; drag its inner border to resize (`[spacing] sidebar_width` in [`style.toml`](styling.md#spacing)). On narrow terminals it opens as an overlay drawer.
- **`top` / `bottom`:** Minimal one-line status strip showing workspace/branch, context usage, live subagents, modified file counts, open todos, cost, and binding plan limit.

Toggle visibility anytime with <kbd>leader</kbd> <kbd>b</kbd>, or disable individual sidebar panels by plugin ID under [`plugins`](configuration.md#plugins):

| Panel | Shows |
|---|---|
| **Todos** | Live task checklist with completed/total count (collapsible when >2 items) |
| **Subagents** | Active and finished child sessions; click to open a transcript |
| **Files** | Modified files with `+`/`-` line counts; click to open `/diff` |
| **Context** | Context usage bar (color-shifts at 75% and 90%), tokens, and cost |
| **Limits** | Plan usage limit bars (e.g. 5-hour or weekly quotas) |
| **Workspace footer** | Directory and Git branch; click directory for quick actions |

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
- **Inline shell (`!`) & attachments:** Prefix `!` to run a shell command (`$SHELL -c`) into the transcript; paste clipboard images (<kbd>ctrl+v</kbd>) or drag up to 32 local files (images and PDFs).

## Usage limits & alerts

- **Plan limits (`/usage`):** Inspect quota windows and per-model breakdowns; Mi refreshes limits after each turn and warns when approaching a cap.
- **Workflow audits (`/mi-improve`):** Use the built-in `/mi-improve` skill ([`mi skills`](cli.md#mi-skills)) to audit sessions, PR reviews, and active setup on demand.
- **Attention alerts:** Enable sounds and unfocused desktop notifications per event under [`attention`](configuration.md#attention) in `config.json` (or `/settings`).
