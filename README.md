<p align="center">
  <a href="https://getmi.dev">
    <img src="assets/readme/splash.png" alt="Mi — every harness | one interface" width="440" />
  </a>
</p>

<p align="center">
  <strong>Every harness | one interface.</strong><br />
  An open-source terminal UI for 5 built-in coding agent harnesses (Claude Code, Codex, Antigravity, Copilot, OpenCode) plus custom ACP agents.
</p>

<p align="center">
  <a href="https://getmi.dev"><img alt="Documentation" src="https://img.shields.io/badge/docs-getmi.dev-5c9eff?style=flat-square" /></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-4caf87?style=flat-square" /></a>
  <a href="https://bun.sh"><img alt="Bun 1.4.4+" src="https://img.shields.io/badge/bun-1.4.4%2B-f472b6?style=flat-square" /></a>
</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="#see-it-in-action">Screenshots</a> ·
  <a href="#harnesses">Harnesses</a> ·
  <a href="#features">Features</a> ·
  <a href="#make-it-yours">Styling</a> ·
  <a href="https://getmi.dev">Docs</a> ·
  <a href="docs/pages/privacy.md">Privacy</a>
</p>

---

> [!WARNING]
> **Early alpha.** Mi is under active development—expect rough edges, breaking changes, and bugs. If you run into something unexpected, please [open an issue](https://github.com/getmi-dev/mi/issues).

Mi drives each vendor's official coding harness directly on your machine, so every harness keeps its own tools, settings, `CLAUDE.md` / `AGENTS.md`, skills, sign-in, and subscription. Mi adds **no system prompt** (its optional built-in MCP tools carry no server instructions and can be disabled completely in `config.json`), resells **no tokens**, and collects **no telemetry**, while giving every harness one terminal workspace with shared sessions, cross-harness handoff, file-restoring undo, unified permission rules, and inline edit diffs & rich media previews.

## See it in action

### One workspace for every harness

Track live context meters, todos, modified files, and subagents in the optional session inspector (dockable left, right, top, bottom, or hidden inside terminal multiplexers via `sidebar.inspector`). Delegate work across harnesses in plain words—like having Claude Code ask Codex to review a diff, then apply the fix inline.

<p align="center">
  <img src="assets/readme/working.png" alt="Mi working session showing the left sidebar, a Codex subagent review, inline syntax-highlighted edit diff, and prompt composer" width="100%" />
</p>

### Switch models and harnesses mid-session

Every installed harness shows up in `/models`. Switch models or hand a session to another harness anytime—Mi passes a clean `<mi-handoff>` summary of unseen turns and resumes the original harness session when you switch back.

<p align="center">
  <img src="assets/readme/models.png" alt="Mi multi-harness model picker showing Antigravity, Claude Code, and Codex models in one list" width="100%" />
</p>

## Install

### Requirements

- **macOS or Linux** (`x64` / `arm64`, glibc on Linux)
- **`git`** (turn snapshots, undo, worktrees, and file search)
- **At least one signed-in harness CLI** (see [Harnesses](#harnesses))

### Prebuilt binaries

```bash
# Install script (macOS & Linux, installs to ~/.local/bin/mi)
curl -fsSL https://getmi.dev/install.sh | bash

# Homebrew (macOS & Linux)
brew install getmi-dev/tap/mi
```

Prebuilt tarballs (`darwin`/`linux`, `x64`/`arm64`) and `SHA256SUMS.txt` are also attached to [GitHub Releases](https://github.com/getmi-dev/mi/releases).

### Build from source

Requires [Bun](https://bun.sh) 1.4.4+, `git`, and `tar`. Installs a binary at `~/.local/bin/mi`:

```bash
git clone https://github.com/getmi-dev/mi.git
cd mi
bun run setup
bun run install-local
```

Or run directly from the checkout (`bun run dev`), or link `mi` globally (`cd packages/cli && bun link`). See [Getting started](docs/pages/getting-started.md) for details.

### First session

```bash
cd your-project
mi
```

1. Open `/models` to pick any signed-in harness, model, and reasoning effort.
2. Type a prompt and press <kbd>Enter</kbd>. Toggle between **build** and **plan** mode with <kbd>Shift+Tab</kbd>.
3. Roll back turns and files with `/undo`, or switch permission modes with `/mode`.

Pass a directory, `--continue` / `--fork`, `--prompt`, or `--mode`, or run `mi trust`, `mi instructions`, and `mi skills` — see [CLI](docs/pages/cli.md).

## Harnesses

Mi supports **5 built-in harnesses** (Claude Code, Codex, Antigravity, Copilot, OpenCode) plus **any custom ACP CLI**. Sign in with each harness's own CLI—Mi never reads or stores vendor credentials. Run `/harnesses` inside Mi to check status, and see [Harnesses](docs/pages/harnesses.md#supported-harnesses) for the full list, sign-in commands, capabilities, sandbox support, and custom ACP setup.

## Features

- **Persistent sessions & file-restoring undo:** Turns keep running in a local background host if you close the terminal. `/undo` restores modified files via per-turn snapshots without touching your other edits, and `/sessions` imports existing harness sessions.
- **Inline diffs & rich media:** Syntax-highlighted inline edit diffs in the transcript (split or unified), plus inline image thumbnails and a fullscreen terminal image viewer.
- **Agents, subagents & handoff:** Use built-in presets (`reviewer`, `scout`, `worker`) or Markdown presets in `~/.config/mi/agents/` and `.mi/agents/` with optional harness, model, effort, worktree, and permission settings — start them as interactive main sessions (`/agents`, `mi --agent <name>`) or delegate them as isolated subagents (`@name`).
- **Unified permission rules & OS sandboxes:** Define `allow` / `ask` / `deny` rules once in `~/.config/mi/config.json` and `.mi/permissions.json`. User `deny` rules always win, Mi never grants standing approvals, and OS sandboxes work on Claude Code and Codex.
- **Git worktrees built in:** Create, switch, move sessions across, and auto-clean tracked Git worktrees with `/worktrees` or in plain words—and run isolated subagents in their own worktrees (`@worker`).
- **Shared MCP servers:** Configure an MCP server once under `mcp` in `config.json` to share it across harnesses.
- **Built-in skills & hash-pinned plugins:** Sync shared skills and built-in workflows (`mi-commit`, `mi-pr`, `mi-pr-review`, `mi-1password`, `mi-improve`) across harnesses via `/skills` and `mi skills` to handle Git/PR flows, 1Password secrets, and workflow audits; extend every harness with drop-in `tools/*.ts` or full host + TUI plugins guarded by SHA-256 `mi trust`.

## Make it yours

Mi defaults to the `opencode` layout with its dark `mi` theme, and ships **6 built-in harness layouts** (`opencode`, `claude`, `codex`, `pi`, `gemini`, `fx`), **24 built-in themes**, and custom TOML/JSON themes. Everything lives in `~/.config/mi/style.toml` and hot-reloads on save.

```toml
# ~/.config/mi/style.toml
preset = "opencode"   # opencode | claude | codex | pi | gemini | fx | <custom>

[colors]
theme = "mi"          # /themes to browse all built-in & custom themes
mode = "auto"         # auto | dark | light
```

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/readme/preset-claude.png" alt="Mi claude layout preset" width="100%" /><br />
      <sub><code>preset = "claude"</code> — ruled prompt &amp; bulleted tools</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/readme/preset-codex.png" alt="Mi codex layout preset" width="100%" /><br />
      <sub><code>preset = "codex"</code> — quiet single-column &amp; framed composer</sub>
    </td>
  </tr>
</table>

See all six layouts and every border, splash, icon, and prompt option in [Styling](docs/pages/styling.md) and [Themes](docs/pages/themes.md).

## Privacy & security

Nothing is collected about you. The only network traffic is each harness talking directly to its own vendor or configured provider, grammars and UI assets are bundled at build time (zero runtime downloads or auto-updates), and Mi automatically applies harness telemetry opt-outs alongside local guardrails (loopback-only IPC, scoped `sudo`, and hash-pinned `mi trust`). See [Privacy & security](docs/pages/privacy.md) for the full compliance sheet and opt-out table.

## Documentation

Full guides and reference live at **[getmi.dev](https://getmi.dev)** (and in [`docs/pages/`](docs/pages/index.md)):

| Topic | Guide |
|---|---|
| Install & workflows | [Getting started](docs/pages/getting-started.md) · [Examples](docs/pages/examples.md) · [Harnesses](docs/pages/harnesses.md) |
| Workspace & UI | [Interface & inspector](docs/pages/interface.md) · [Diffs & media](docs/pages/diffs-media.md) |
| Workflows | [Sessions](docs/pages/sessions.md) · [Agents & Subagents](docs/pages/agents.md) · [Git & worktrees](docs/pages/git-worktrees.md) |
| Safety & extensions | [Permissions](docs/pages/permissions.md) · [MCP](docs/pages/mcp.md) · [Plugins](docs/pages/plugins.md) |
| Customization | [Configuration](docs/pages/configuration.md) · [Styling](docs/pages/styling.md) · [Themes](docs/pages/themes.md) |
| Reference | [CLI](docs/pages/cli.md) · [Commands](docs/pages/commands.md) · [Keybindings](docs/pages/keybindings.md) · [Files & env](docs/pages/files.md) |
| Project | [Privacy & security](docs/pages/privacy.md) · [Development](docs/pages/development.md) |

## Credits & license

Mi builds on [OpenCode](https://github.com/anomalyco/opencode) (MIT licensed; its license is kept in [`packages/tui/LICENSE`](packages/tui/LICENSE)) and drives Claude Code through Anthropic's Claude Agent SDK. Mi's harness drivers are heavily inspired by [T3 Code](https://github.com/pingdotgg/t3code). Mi is an independent project—it is not built by or affiliated with OpenCode, T3 Code, or any harness vendor.

Licensed under the [MIT License](LICENSE).
