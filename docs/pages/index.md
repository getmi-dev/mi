---
title: Introduction
section: Start
order: 1
description: Every harness, one interface — Mi is a terminal UI for Claude Code, Codex, Antigravity, Copilot, OpenCode, and custom ACP CLIs with one set of sessions, permissions and themes.
---

{{splash}}

Mi is a terminal UI for coding agent harnesses, heavily inspired by [OpenCode](https://github.com/anomalyco/opencode)'s TUI and [T3 Code](https://github.com/pingdotgg/t3code)'s harness and driving control. It drives each vendor's own harness directly, so every harness keeps its own tools, settings, sign-in and subscription.

> [!WARNING]
> **Early alpha.** Mi is my daily driver and under active development — expect rough edges, breaking changes, and bugs along the way. If you run into something unexpected, please [open an issue](https://github.com/getmi-dev/mi/issues).

<figure class="preset-shot">
  <img src="assets/presets/opencode-working.svg" alt="Mi terminal session showing the session inspector sidebar with modified files and bottom-docked context meter beside the transcript, edit diff, and left-bar prompt composer">
</figure>

- **Every harness, one interface.** All [5 built-in harnesses](harnesses.md#supported-harnesses) (Claude Code, Codex, Antigravity, Copilot, OpenCode) and [custom ACP harnesses](harnesses.md#custom-acp-harnesses) appear in one model picker.
- **No extra prompt.** Mi adds no system prompt or MCP server instructions. Optional built-in MCP tools let agents run [agents & subagents](agents.md) (including isolated [Git worktrees](git-worktrees.md)), switch harnesses, read transcripts, and run [`sudo`](permissions.md#sudo) — and can be disabled individually or entirely via [`builtinTools`](configuration.md#harnesses-modes-subagents). Custom tools are shared across harnesses via standard [MCP servers](mcp.md).
- **Sessions belong to Mi.** One transcript per [session](sessions.md), uniform across harnesses, with enforced `plan` mode, file-restoring undo, forks, cross-harness handoff, and [isolated Git worktrees](git-worktrees.md).
- **Built-in workspace tools.** Optional one-line [session status bar](interface.md) (`top`, `bottom`, or `off`) with clickable todos, modified files, and subagents, [inline edit diffs](diffs-media.md#inline-diffs), a [rich media viewer](diffs-media.md#rich-media-viewer) for images, and cross-harness [shared skills](cli.md#mi-skills) & [global instructions](cli.md#mi-instructions) sync.
- **One set of permission rules** and OS [sandbox settings](permissions.md#sandbox) for every harness, with a user deny floor and project overrides in JSON — see [Permissions](permissions.md).
- **Your look.** Six built-in layout [presets](styling.md#presets), 24 built-in [themes](themes.md), and custom presets/themes in `style.toml`.

## Where to go next

| Want to | Read |
|---|---|
| Install and run it | [Getting started](getting-started.md) |
| See combined workflows | [Examples](examples.md) |
| Check harness sign-in & capabilities | [Harnesses](harnesses.md) |
| Explore the session status bar & prompt tools | [Interface & status bar](interface.md) |
| Configure inline diffs and view images | [Diffs & media](diffs-media.md) |
| Use worktrees & Git/PR skills | [Git & worktrees](git-worktrees.md) |
| Control what agents may run | [Permissions](permissions.md) |
| Share custom tools across harnesses | [MCP servers](mcp.md) |
| Review privacy, security & vendor compliance | [Privacy & security](privacy.md) |
| Change how it looks | [Styling](styling.md), [Themes](themes.md) |
| Look up a CLI flag, command, key or option | [CLI](cli.md), [Commands](commands.md), [Keybindings](keybindings.md), [Configuration](configuration.md) |

> [!TIP]
> This site follows Mi's themes. Press <kbd>t</kbd> to pick one, <kbd>m</kbd> to switch dark and light, <kbd>/</kbd> to search.
