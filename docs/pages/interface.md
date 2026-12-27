---
title: Interface & status bar
section: Use
order: 3
description: Optional one-line session status bar (top, bottom, or off) with clickable todos, modified files, and subagents, plus transcript navigation and prompt tools.
---

# Interface & status bar

Mi wraps every harness in one workspace designed to live inside terminal multiplexers (Herdr, cmux, tmux, Rex, Zellij) or standalone terminals: an optional one-line session status bar, `/sessions` for switching, transcript navigation and export tools, a power-user composer, and OSC 7501 status reporting.

## Session status bar

Place the one-line session status bar with `sidebar.inspector` in `config.json` (or `/settings`):

- **`auto` (default):** Shows the one-line status bar at the top edge in standalone terminals and hides automatically inside Herdr, Rex, and cmux (where the multiplexer owns chrome and panes).
- **`off`:** Always hidden.
- **`top` / `bottom`:** Minimal one-line status strip pinned to the top or bottom edge of the terminal. Legacy `"left"` / `"right"` values map to `"top"` / `"bottom"`.

Toggle visibility anytime with <kbd>leader</kbd> <kbd>b</kbd>.

| Segment | Shows & action |
|---|---|
| **Workspace** | Repository name and active Git branch on the left |
| **Context** | Context tokens and `%` of model limit (color-shifts at 75% and 90%) |
| **Subagents (`◆`)** | Live or total child sessions (`◆2`, `◆1/3`, or muted `◆3`); click to open the inline subagent picker |
| **Modified files (`+add -del`)** | Session diff line delta; click to open the modified files modal |
| **Todos (`☐N` / `✓N`)** | Open or completed task count; click to open the todo list modal (`completed/total`) |
| **Cost & limits** | Session spend and binding plan quota remaining |

## Subagent composer picker

Press <kbd>↓</kbd> with an empty prompt to open an inline subagent picker above the composer:

- Browse running and finished subagents (<kbd>ctrl+a</kbd> toggles inactive).
- Press <kbd>enter</kbd> to open a subagent's transcript, or <kbd>ctrl+d</kbd> to interrupt a running one.
- Press <kbd>↑</kbd> from inside a subagent session to return to its parent.

## Transcript navigation, verbosity & export

- **Timeline (`/timeline`, <kbd>leader</kbd> <kbd>g</kbd>):** Fuzzy-filter user messages with live preview, then **Jump**, **Revert**, **Copy**, or **Fork**.
- **In-session find (`/find`, <kbd>leader</kbd> <kbd>f</kbd> / <kbd>super+f</kbd>):** Incremental search across prose, headings, tables, and code blocks with live `N of M` count (<kbd>enter</kbd>/<kbd>↓</kbd> next, <kbd>shift+enter</kbd>/<kbd>↑</kbd> previous).
- **Verbosity & display:** Cycle transcript detail (`low`, `medium`, `high`) in `/settings` or `session.verbosity.cycle`; adjust tool expansion, grouping, reasoning, scrollbar, Markdown, and tokens/sec under [`session.*`](configuration.md#session-status-bar-view).
- **Copy & export:** Drag-select copies immediately on macOS/Linux (`terminal.copy: "select"`). Use `/copy` (<kbd>leader</kbd> <kbd>y</kbd>) for the last reply, `session.copy` for the full transcript, or `/export` (<kbd>leader</kbd> <kbd>x</kbd>) for Markdown/JSON export with thinking/tools and sanitization toggles.

## Prompt & editor workflow

- **Queue & steering:** <kbd>enter</kbd> steers a running turn (or queues when the harness doesn't steer); <kbd>alt+enter</kbd> queues explicitly. Manage queued prompts with <kbd>leader</kbd> <kbd>q</kbd> (<kbd>enter</kbd> steer now, <kbd>ctrl+u</kbd> pull to composer, <kbd>ctrl+d</kbd> remove). Press <kbd>esc</kbd> twice to interrupt.
- **History & stash:** <kbd>alt+r</kbd> fuzzy-searches sent prompts without losing your draft. Palette actions `prompt.stash`, `prompt.stash.pop`, and `prompt.stash.list` stash drafts manually (switching sessions auto-stashes drafts per session).
- **External editor (`/editor`, <kbd>leader</kbd> <kbd>e</kbd>):** Edit the prompt in `$VISUAL` / `$EDITOR`, expanding compact paste placeholders and realigning `@` mentions on save.
- **Inline shell (`!`) & attachments:** Prefix `!` to run a shell command (`$SHELL -c`) into the transcript; paste clipboard images (<kbd>ctrl+v</kbd>) or drag up to 32 local files (images and PDFs).

## Usage limits & alerts

- **Plan limits (`/usage`):** Inspect quota windows and per-model breakdowns; Mi refreshes limits after each turn and warns when approaching a cap.
- **Terminal status & alerts (OSC 7501):** Mi reports working, idle, and blocked (permission or question) state via OSC 7501 so terminals and session multiplexers (Herdr, Rex, etc.) can handle notifications, badges, and alert sounds natively.
