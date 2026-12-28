---
title: Interface & status bar
section: Use
order: 3
description: Unified one-line status bar (bottom or top) with clickable workspace, todos, modified files, and subagents, plus transcript navigation and prompt tools.
---

# Interface & status bar

Mi wraps every harness in one workspace designed to live inside terminal multiplexers (Herdr, cmux, tmux, Rex, Zellij) or standalone terminals: a single unified status bar, `/sessions` for switching, transcript search and copy tools, a power-user composer, and OSC 7501 status reporting.

## Session status bar

Place the one-line status bar with `sidebar.inspector` in `config.json` (or `/settings`):

- **`bottom` (default):** Minimal one-line status strip directly under the prompt with workspace, session metrics, working indicator, and shortcut hints on the same row.
- **`top`:** Transparent one-line status strip at the top edge for workspace and session metrics, while the working indicator and `shift+tab` / `ctrl+p` hints stay under the prompt. Legacy `"left"` / `"show"` values map to `"top"`, and `"right"` / `"auto"` / `"off"` / `"hide"` map to `"bottom"`.

Flip between `bottom` and `top` anytime with <kbd>leader</kbd> <kbd>b</kbd>. Customize which items appear (`location`, `model`, `usage`, `hints`) under `[prompt] status` in [`style.toml`](styling.md#prompt).

| Segment | Shows & action |
|---|---|
| **Workspace** | Repository name and active Git branch on the left; click to copy the path or open the folder |
| **Model** *(optional)* | Active model name when `"model"` is included in `[prompt] status` (default in `pi` and `fx` presets) |
| **Context** | Context tokens and `%` of model limit (color-shifts at 75% and 90%) |
| **Subagents (`◆`)** | Live or total child sessions (`◆2`, `◆1/3`, or muted `◆3`); click to open the inline subagent picker |
| **Modified files (`+add -del`)** | Session diff line delta; click to open the modified files modal |
| **Todos (`☐N` / `✓N`)** | Open or completed task count; click to open the todo list modal (`completed/total`) |
| **Cost & limits** | Session spend and binding plan quota remaining |
| **Shortcuts** | Mode toggle (`shift+tab plan`/`build` when idle with no usage) and `ctrl+p commands` |

## Subagent composer picker

Press <kbd>↓</kbd> with an empty prompt to open an inline subagent picker above the composer:

- Browse running and finished subagents (<kbd>ctrl+a</kbd> toggles inactive).
- Press <kbd>enter</kbd> to open a subagent's transcript, or <kbd>ctrl+d</kbd> to interrupt a running one.
- Press <kbd>↑</kbd> from inside a subagent session to return to its parent.

## Transcript search, verbosity & copy

- **In-session find (`/find`, <kbd>leader</kbd> <kbd>f</kbd> / <kbd>super+f</kbd>):** Incremental search across prose, headings, tables, and code blocks with live `N of M` count (<kbd>enter</kbd>/<kbd>↓</kbd> next, <kbd>shift+enter</kbd>/<kbd>↑</kbd> previous).
- **Verbosity & display:** Cycle transcript detail (`low`, `medium`, `high`) in `/settings` or `session.verbosity.cycle`; adjust tool expansion, grouping, reasoning, scrollbar, Markdown, and tokens/sec under [`session.*`](configuration.md#session-status-bar-view).
- **Copy:** Drag-select copies immediately on macOS/Linux (`terminal.copy: "select"`). Use `/copy` (<kbd>leader</kbd> <kbd>y</kbd>) for the last reply, or `session.copy` from the command palette for the full transcript.

## Prompt & editor workflow

- **Queue & steering:** <kbd>enter</kbd> steers a running turn (or queues when the harness doesn't steer); <kbd>alt+enter</kbd> queues explicitly. Manage queued prompts with <kbd>leader</kbd> <kbd>q</kbd> (<kbd>enter</kbd> steer now, <kbd>ctrl+u</kbd> pull to composer, <kbd>ctrl+d</kbd> remove). Press <kbd>esc</kbd> twice to interrupt.
- **History:** <kbd>alt+r</kbd> fuzzy-searches sent prompts without losing your draft (unsent drafts are preserved per session when switching).
- **External editor (`/editor`, <kbd>leader</kbd> <kbd>e</kbd>):** Edit the prompt in `$VISUAL` / `$EDITOR`, expanding compact paste placeholders and realigning `@` mentions on save.
- **Inline shell (`!`) & attachments:** Prefix `!` to run a shell command (`$SHELL -c`) into the transcript; paste clipboard images (<kbd>ctrl+v</kbd>) or drag up to 32 local files (images and PDFs).

## Usage limits & alerts

- **Plan limits (`/usage`):** Inspect quota windows and per-model breakdowns for harnesses that report plan limits (Claude Code and Codex); Mi refreshes limits on `/usage` open and during/after turns, and warns when approaching a cap.
- **Terminal status & alerts (OSC 7501):** Mi reports working, idle, and blocked (permission or question) state via OSC 7501 so terminals and session multiplexers (Herdr, Rex, etc.) can handle notifications, badges, and alert sounds natively.
