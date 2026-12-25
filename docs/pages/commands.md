---
title: Commands
section: Reference
order: 2
description: Every slash command in Mi, prompt prefixes, and the harness's own commands.
---

# Commands

Type `/` in the prompt to list commands, or open the command palette with <kbd>ctrl+p</kbd>.

## Sessions

| Command | Aliases | Does |
|---|---|---|
| `/sessions` | `/resume`, `/continue` | Session list, including harness sessions to import (<kbd>ctrl+a</kbd>: all projects) |
| `/new` | | Start a new session, keeping mode and model |
| `/clear` | | Like `/new`, and close the current tab |
| `/rename [title]` | | Rename the session |
| `/fork` | | Fork from a chosen message |
| `/undo` | `/rewind` | Undo the last prompt: restores files and puts the prompt back in the composer |
| `/redo` | | Cancel the undo |
| `/compact` | | Compact the conversation through the harness |
| `/diff` | | Open the [diff viewer](diffs-media.md#diff-viewer) |
| `/find` | `/search` | Incremental search across the transcript (<kbd>leader</kbd> <kbd>f</kbd> / <kbd>super+f</kbd>) |
| `/timeline` | | Filter user messages with live preview; jump, revert, copy, or fork |
| `/copy` | | Copy the last reply |
| `/export` | `/share` | Export as Markdown or JSON to clipboard or file |
| `/worktrees` | `/worktree` | Switch, create, move sessions across, or clean up Git worktrees ([Git & worktrees](git-worktrees.md#worktrees)) |
| `/cd <dir>` | `/cwd` | Change working directory (`~` and relative paths work) |

## Models, modes & harnesses

| Command | Aliases | Does |
|---|---|---|
| `/models` | `/model` | Pick harness and model |
| `/effort` | `/thinking`, `/reasoning` | Pick reasoning effort (for models that support it) |
| `/agents` | `/subagents` | Start a new main session with an [agent preset](agents.md#built-in-presets) (`reviewer`, `scout`, `worker`, or custom) |
| `/plan` | | Toggle between `plan` and `build` [modes](sessions.md#build-and-plan-modes) |
| `/mode` | `/permissions`, `/approvals` | Pick permission mode (`ask`, `accept-edits`, `full-access`) |
| `/harnesses` | `/login`, `/connect` | Check harness installation, account, plan, and models |
| `/usage` | | Plan usage limits and per-model breakdown |
| `/status` | | Active harness, model, mode, and directory |
| `/context` | | Context usage and cost reported by the harness |
| `/stats` | | Local spend, token, cache, and friction dashboard (like [`mi stats`](cli.md#mi-stats)) |
| `/improve` | | Mine sessions & PR reviews and apply or refine proposals (like [`mi improve`](cli.md#mi-improve)) |

## Prompt

| Command | Aliases | Does |
|---|---|---|
| `/editor` | | Write the prompt in `$VISUAL` / `$EDITOR` |
| `/skills` | `/skill` | Insert a harness skill |

## App

| Command | Aliases | Does |
|---|---|---|
| `/themes` | `/theme` | Pick a theme (writes `style.toml`) |
| `/settings` | `/config` | Interactive settings dialog (writes `config.json`) |
| `/secrets` | | Manage the session's [Blind Secrets Vault](secrets.md) |
| `/plugins` | `/trust` | View loaded [plugins & custom tools](plugins.md) and manage hash-pinned project trust |
| `/instructions` | | Inspect and sync `~/.config/mi/AGENTS.md` (and sidecars) across installed harnesses (like [`mi instructions`](cli.md#mi-instructions)) |
| `/help` | | Quick reference of shortcuts, prompt prefixes, and docs |
| `/debug` | | Debug info |
| `/reload` | | Restart this window on the same session |
| `/restart` | | Restart the shared host when no session is working |
| `/exit` | `/quit`, `/q` | Quit (typing `exit`, `quit`, or `:q` also quits) |

Additional actions (`prompt.stash`, `prompt.stash.pop`, `prompt.stash.list`, `sidebar.inspector.toggle`, `session.verbosity.cycle`) are available in the command palette (<kbd>ctrl+p</kbd>).

## Git

Mi runs these directly with `git` and `gh`, with no agent turn, drafting text via [`writer`](configuration.md#writer) in an editable dialog:

| Command | Does |
|---|---|
| `/commit` | Stage all changes, draft message, commit (blocks secret-like files like `.env` and keys) |
| `/pr` | Draft title and body from branch commits, push branch, and open a PR with `gh` (auto-detected on GitHub repos; hide with `git.forge: "off"`) |

For selective staging, draft PRs, or review-comment replies, ask the agent—it has Mi's [Git tools](git-worktrees.md#agent-git-github-tools).

## Harness commands

The active harness's slash commands and skills appear alongside Mi's in `/` autocomplete with color-coded source labels (`mi`, `plugin`, active harness, `mcp`, and skill origins) and go to the harness unchanged:

- Harness commands that duplicate Mi's own control-plane actions (`/compact`, `/model`, `/effort`, `/clear`…) are hidden so Mi stays in sync.
- `/plan`, `/status`, and `/context` are fallbacks—hidden whenever the harness provides its own command of that name.

## Renaming commands

Common CLI aliases (`/model`, `/resume`, `/config`, `/theme`, `/rewind`, `/worktree`, `/permissions`, `/login`, `/cwd`, `/search`, `/quit`) work out of the box.

`commands` in `config.json` renames, aliases, or hides individual commands (prefix with `harness:` to target one harness):

```json
{
  "commands": {
    "compact": "squash",
    "cd": { "aliases": ["chdir"] },
    "timeline": false,
    "claude:code-review": "cr"
  }
}
```

A renamed harness command still reaches the harness under its original name. Hiding a Mi command lets the harness's command of that name appear.

## Prompt prefixes

| Prefix | Does |
|---|---|
| `/` | Commands |
| `@` | Mention a file, agent (to delegate as a subagent), or skill |
| `!` | Shell mode: run a command with `$SHELL -c` in the session directory (<kbd>esc</kbd> or <kbd>backspace</kbd> at start exits) |

Press <kbd>enter</kbd> while a turn runs to steer it (or <kbd>alt+enter</kbd> to queue; view queue with <kbd>leader</kbd> <kbd>q</kbd>). Press <kbd>esc</kbd> twice to interrupt.
