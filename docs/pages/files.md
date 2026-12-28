---
title: Files and environment
section: Reference
order: 4
description: Where Mi keeps user config, data, and logs, and the environment variables it reads.
---

# Files and environment

Mi uses XDG directories, each with a `mi/` subfolder:

| Base | Default |
|---|---|
| config | `~/.config/mi` |
| data | `~/.local/share/mi` |
| state | `~/.local/state/mi` |
| cache | `~/.cache/mi` |

`MI_HOME=/some/dir` places all four under one folder (`config/`, `data/`, `state/`, `cache/`).

## Config

| Path | Purpose |
|---|---|
| `config/config.json` | [Configuration](configuration.md) |
| `config/AGENTS.md` | Default shared global developer instructions (overridden by `instructions.source` in `config.json`; falls back to `~/.agents/AGENTS.md` when absent), synced via [`mi instructions`](cli.md#mi-instructions) / `/instructions` |
| `~/.agents/skills/` | Default shared skills directory (`skills.source`), synced across harnesses via [`mi skills`](cli.md#mi-skills) / `/skills` |
| `config/AGENTS.<harness>.md` | Optional per-harness global instruction sidecar appended to `config/AGENTS.md` |
| `config/style.toml` | [Styling](styling.md), created on first run |
| `config/presets/*.toml` | [Custom presets](styling.md#custom-presets) |
| `config/themes/*.toml`, `*.json` | [Custom themes](themes.md#custom-themes) |
| `config/agents/*.md` | User [agent presets](agents.md#writing-overriding-and-disabling-presets) (main sessions & subagents) |
| `<project>/.mi/permissions.json` | Shared project [permission rules](permissions.md) |
| `<project>/.mi/permissions.local.json` | Personal project [permission overrides](permissions.md) (gitignored) |
| `<project>/.mi/agents/*.md` | Project [agent presets](agents.md#writing-overriding-and-disabling-presets) (main sessions & subagents) |
| `<project>/.mi/themes/*.toml`, `*.json` | Project [custom themes](themes.md#custom-themes) |

## Data & logs

| Path | Purpose |
|---|---|
| `data/mi.db` | Sessions, transcripts, usage, cache, and undo events (SQLite) |
| `data/snapshots/` | Per-turn file snapshots for `/undo` |
| `data/worktrees/` | Managed Git worktrees (unless `worktrees.location` overrides) |
| `state/mi.log` | CLI and TUI log (rotates at 5 MB) |
| `state/host.log` | Host log including permission decisions (rotates at 5 MB) |

## Environment variables

| Variable | Effect |
|---|---|
| `MI_MODE` | Default permission mode (`ask`, `accept-edits`, `full-access`) |
| `MI_HOME` | Put config, data, state, and cache under one directory |
| `MI_DEBUG` | Print stack traces on fatal errors |
| `MI_REMOTE` | `1`/`0` forces or disables remote-terminal mode (clipboard, openers, rendering) |
| `MI_MCP_URL` | Set automatically inside Mi sessions so `mi mcp` can reach Mi's built-in session MCP server (`mi`) |
| `VISUAL`, `EDITOR`, `SHELL` | External editor (`/editor`) and shell (`!`) |
| `XDG_*_HOME`, `XDG_RUNTIME_DIR` | XDG base directories |

For internal state, cache, daemon sockets, and override or developer environment variables, see [Development](development.md#internals).
