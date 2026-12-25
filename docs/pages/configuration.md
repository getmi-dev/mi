---
title: Configuration
section: Configure
order: 1
description: config.json reference — mode, sandbox, permissions, subagent presets, MCP servers, keybinds, sidebar, tabs, diffs and worktrees.
---

# Configuration

Mi has two config files in `~/.config/mi/`:

| File | Holds |
|---|---|
| `config.json` | Behavior, workspace & accessibility: mode, sandbox, permissions, presets, MCP servers, keybinds, transcript detail, tabs, inspector, diffs, animations, and alerts (this page) |
| `style.toml` | Looks & layout chrome: preset, theme, colors, borders, splash, spacing, icons, cursor, sidebar visibility, prompt status bar, and message chrome ([Styling](styling.md)) |

`config.json` uses plain JSON with `camelCase` keys. Saved edits apply immediately; invalid JSON keeps the last valid config. `/settings` edits most options interactively.

Project-level permission rules go in `<project>/.mi/permissions.json` (shared) and `<project>/.mi/permissions.local.json` (personal, gitignored). See [Permissions](permissions.md).

## Example

```json
{
  "mode": "full-access",
  "sandbox": "auto",
  "permissions": { "git.push": "ask" },
  "subagents": { "worker": false },
  "mcp": {
    "github": { "type": "local", "command": ["github-mcp-server", "stdio"] }
  },
  "keybinds": { "leader": "ctrl+x" },
  "attention": { "sound": true, "notifications": true, "volume": 0.3 },
  "diffs": { "view": "split", "source": "turn" },
  "sidebar": { "inspector": "auto" },
  "session": { "thinking": "show", "scrollbar": true },
  "tabs": { "mode": "on", "layout": "vertical" },
  "scroll": { "speed": 2 }
}
```

See [Permissions](permissions.md#rules) for full rule patterns and recipes.

## Harnesses, modes & subagents

| Key | Type | Default | Effect |
|---|---|---|---|
| `mode` | `"ask"` \| `"accept-edits"` \| `"full-access"` | `"full-access"` | Default permission mode for new sessions (`--mode` and `MI_MODE` override it). See [Permissions](permissions.md#modes). |
| `sandbox` | `"auto"` \| `"workspace-write"` \| `"read-only"` \| `"off"` \| `object` | `"auto"` | OS-level sandbox for harnesses that support one (Claude Code, Codex, Muse Code). See [Permissions](permissions.md#sandbox). |
| `permissions` | `object` | | Permission rules mapping actions to `allow`, `ask`, `deny`, or pattern maps. User `deny` rules always win. See [Permissions](permissions.md). |
| `subagents` | `boolean` \| `object` | `true` | Configure Mi's `subagent` delegation tool and preset disables: `false` disables only the `subagent` tool (presets stay available for main sessions via `/agents` and `--agent`, and other Mi tools stay enabled), or map preset names to `true` / `false` (e.g. `{ "worker": false }`) to disable a preset everywhere. See [Agents & Subagents](agents.md). |
| `mcp` | `object` | | MCP servers shared across harnesses. See [MCP servers](mcp.md). |
| `harnesses` | `object` | | Custom ACP harnesses added alongside built-in ones. See below and [Harnesses](harnesses.md#custom-acp-harnesses). |
| `instructions` | `object` | | Per-harness overrides for [`mi instructions`](cli.md#mi-instructions): `true` forces syncing, `false` disables a harness, or a path string sets a custom target path (including custom ACP harnesses). |
| `sudo` | `"auto"` \| `"native"` \| `"tui"` | `"auto"` | Auth prompt for Mi's [`sudo` tool](permissions.md#sudo): native OS auth with TUI fallback (`"auto"`), or force `"native"` / `"tui"`. |

Custom ACP harnesses live under `harnesses.<id>` (`command` is required; every other field is optional):

```json
{
  "harnesses": {
    "kimi": {
      "name": "Kimi Code",
      "command": ["kimi", "acp"],
      "env": {},
      "signIn": "Run `kimi login`.",
      "buildMode": "default",
      "reopen": "load",
      "steers": false,
      "alwaysSetModel": false,
      "httpMcpOnly": false,
      "enabled": true
    }
  }
}
```

Set `authMethodId` if the ACP agent requires an `authenticate` call. Saved edits take effect immediately.

## Writer

One cheap `harness/model` for Mi's hidden read-only utility turns (Git commits, branches, PR text, review replies, fallback session titles, and `mi improve --ai` / `/improve`):

```json
{ "writer": "claude/haiku" }
```

| Key | Type | Default | Effect |
|---|---|---|---|
| `writer` | `string` | *(per feature)* | `harness/model` for hidden utility turns. Git drafting automatically follows recent history, PR templates, repo guides (`CONTRIBUTING.md`, `AGENTS.md`, `CLAUDE.md`), and global `~/.config/mi/AGENTS.md`. When unset: Git tools use the session's own harness and model, fallback [titles](sessions.md#titles) stay off, and [`mi improve --ai`](cli.md#mi-improve) falls back to the most recent usable agent (`--harness` overrides per run). |
| `titles` | `boolean` | `true` | Generate fallback session titles with `writer` when a harness does not emit a native title. Set `false` to disable even when `writer` is configured. See [Titles](sessions.md#titles). |

## Git

Settings for Mi's [Git tools](git-worktrees.md#agent-git-github-tools), `/commit`, and `/pr`, under `git`:

| Key | Type | Default | Effect |
|---|---|---|---|
| `git.forge` | `"auto"` \| `"github"` \| `"off"` | `"auto"` | GitHub integration via `gh` (`pull_request`, `pr_comments`, `pr_reply`, `/pr`, and the clickable `#PR` footer link). `"auto"` detects `github.com` and hosts configured in `GH_HOST` or `gh`'s `hosts.yml` from local Git remotes; `"github"` forces it for custom Enterprise hosts; `"off"` disables all PR features. |

## Input

| Key | Type | Default | Effect |
|---|---|---|---|
| `keybinds` | `object` | | Key overrides. See [Keybindings](keybindings.md). |
| `commands` | `object` | | Rename, alias, or hide slash commands. See [Commands](commands.md#renaming-commands). |
| `leader.timeout` | ms | `2000` | How long the leader key waits |
| `mouse` | `boolean` | `true` | Mouse capture |
| `scroll.speed` | `number` | `3` | Lines per scroll tick |
| `scroll.acceleration` | `boolean` | `false` | macOS-style scroll acceleration (overrides `speed`) |
| `terminal.copy` | `select` \| `manual` | `select` (`manual` on Windows) | Copy immediately on text selection |
| `terminal.title` | `boolean` | `true` | Set terminal window title to `Mi \| <session>` |
| `animations` | `boolean` | `true` | Spinners and transitions (lives in `config.json` for reduced-motion accessibility and `/settings`) |

Cursor shape and blink live in [`style.toml`](styling.md#cursor) under `[cursor]`.

## Prompt

| Key | Type | Default | Effect |
|---|---|---|---|
| `prompt.editor` | `boolean` | `true` | Attach your editor's open file or selection (VS Code, Cursor, JetBrains, and Zed) |
| `prompt.paste` | `compact` \| `full` | `compact` | Long pastes (3+ lines or 150+ chars) collapse to a placeholder |
| `prompt.imagePreview` | `boolean` | `true` | Attachment previews above the prompt |

Prompt shortcut hints (`"hints"`), model, and usage items live in [`style.toml`](styling.md#prompt) under `[prompt] status`.

## Sidebar & session view

See [Interface & sidebar](interface.md) for how the sidebar, inspector, and transcript controls work together. Left sidebar visibility (`[layout] sidebar`) and width (`[spacing] sidebar_width`) live in [`style.toml`](styling.md#layout).

| Key | Type | Default | Effect |
|---|---|---|---|
| `sidebar.inspector` | `auto` \| `show` \| `hide` | `auto` | Live session info (context, limits, todos, subagents, files) in the sidebar or horizontal tab bar (`auto` hides it inside Herdr, Rex, and cmux) |
| `session.thinking` | `show` \| `hide` | `hide` | Show model reasoning |
| `session.verbosity` | `low` \| `medium` \| `high` | `low` | Transcript tool detail level |
| `session.toolOutput` | `collapsed` \| `expanded` | `collapsed` | Start shell and tool output collapsed or expanded |
| `session.grouping` | `auto` \| `none` | `auto` | Group consecutive reads and searches |
| `session.markdown` | `rendered` \| `source` | `rendered` | Render Markdown or show raw source |
| `session.scrollbar` | `boolean` | `false` | Transcript scrollbar |
| `session.submitScroll` | `bottom` \| `keep` | `bottom` | Scroll to bottom on send |
| `session.tps` | `boolean` | `true` | Tokens per second indicator |
| `session.imagePreview` | `boolean` | `true` | Inline images and video thumbnails in the transcript |
| `session.newLocation` | `launch` \| `inherit` | `launch` | Start new sessions in the launch directory or the current session's directory |

## Tabs

| Key | Type | Default | Effect |
|---|---|---|---|
| `tabs.mode` | `auto` \| `on` \| `off` | `auto` | `auto` hides tabs inside Herdr, Rex, and cmux |
| `tabs.scope` | `cwd` \| `global` | `cwd` | Sessions shown in the tab strip |
| `tabs.layout` | `vertical` \| `horizontal` | `vertical` | `vertical` puts tabs in the left sidebar (falling back to the top bar when narrow or when `[layout] sidebar = "hide"`); `horizontal` always puts tabs across the top |
| `tabs.indicators` | `status` \| `numbers` | `status` | Tab icon style |

## Diffs

See [Diffs & media](diffs-media.md#diff-viewer) for diff sources and review workflows.

| Key | Type | Default | Effect |
|---|---|---|---|
| `diffs.source` | `branch` \| `working` \| `committed` \| `turn` | `branch` | Initial `/diff` source |
| `diffs.view` | `auto` \| `split` \| `unified` | `auto` | Diff layout (`auto` splits at ≥100 cols) |
| `diffs.wrap` | `word` \| `none` | `word` | Line wrapping for inline transcript diffs |
| `diffs.tree` | `boolean` | `true` | Collapsible file tree |
| `diffs.single` | `boolean` | `false` | Show one file at a time |
| `diffs.fullscreen` | `boolean` | `false` | Open fullscreen by default |

## Worktrees

See [Git & worktrees](git-worktrees.md#worktrees) for `/worktrees` and cleanup safeguards.

| Key | Type | Default | Effect |
|---|---|---|---|
| `worktrees.location` | `string` | `data/worktrees/` | `~`, absolute path, or path relative to repo root (`{repo}` expands to repo name) |
| `worktrees.branchPrefix` | `string` | `mi/` | Prefix for new worktree branch names |
| `worktrees.cleanup` | `merged` \| `never` \| days | `merged` | Auto-remove Mi worktrees once merged into the default branch, never, or after N inactive days |
| `worktrees.keepDirty` | `boolean` | `true` | Never auto-remove worktrees with uncommitted or unpushed changes |

## Attention

Sounds and unfocused terminal notifications when a turn ends or needs input (both off by default).

| Key | Type | Default | Effect |
|---|---|---|---|
| `attention.sound` | `boolean` | `false` | Play sounds |
| `attention.notifications` | `boolean` | `false` | Desktop notifications when unfocused |
| `attention.volume` | `0`–`1` | `0.4` | Sound volume |
| `attention.sounds` | `object` | | Custom sound file per event (`done`, `subagent_done`, `question`, `permission`, `error`, `default`) |

```json
{
  "attention": {
    "sound": true,
    "sounds": {
      "done": "~/sounds/ding.wav",
      "permission": "~/sounds/knock.wav"
    }
  }
}
```

## Plugins

| Key | Type | Effect |
|---|---|---|
| `plugins` | `object` | Map of plugin ID (or local path) to `false` (disable), `true` (enable), or an options object passed to **both** `host.ts` (`api.options`) and `tui.tsx` (`ctx.options`). Local plugins and tools auto-load from `~/.config/mi/plugins/`, `~/.config/mi/tools/`, `.mi/plugins/`, and `.mi/tools/`. See [Plugins & custom tools](plugins.md). |

Built-in plugin IDs (set any to `false` to disable):

- **Sidebar inspector:** `mi.sidebar.todo`, `mi.sidebar.subagents`, `mi.sidebar.files`, `mi.sidebar.context`, `mi.sidebar.limit`, `mi.sidebar.footer`
- **Footers & system:** `mi.home.footer`, `mi.prompt.footer`, `mi.notifications`, `mi.diffs`
