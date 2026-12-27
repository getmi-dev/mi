---
title: CLI
section: Reference
order: 1
description: Every mi command-line flag, subcommand, default and exit code.
---

# CLI

```sh
mi [directory] [options]
```

| Argument | Short | Default | Effect |
|---|---|---|---|
| `[directory]` | | `.` | Directory to work in (must exist) |
| `--session <id>` | `-s` | | Open a session by ID |
| `--continue` | `-c` | | Open the most recent session in the directory |
| `--fork` | | | With `--session` or `--continue`: fork that session and open the fork |
| `--agent <name>` | `-a` | | Start a new session with an agent preset (`reviewer`, `scout`, `worker`, or custom) or mode (`plan`, `build`) |
| `--prompt <text>` | `-p` | | Send a prompt once a model and mode are ready |
| `--mode <mode>` | `-m` | `full-access` | Permission mode: `ask`, `accept-edits`, `full-access` |
| `--version` | `-v` | | Print version |
| `--help` | `-h` | | Print help |

Mode precedence: `--mode`, then `MI_MODE`, then `mode` in `config.json`, then `full-access`. See [Permissions](permissions.md#modes).

To open a directory whose name matches a subcommand (like `stats`, `improve`, `trust`, `instructions`, or `skills`), pass a relative path such as `mi ./stats`.

## Examples

```sh
mi                                    # this directory
mi ~/code/api                         # another directory
mi -c                                 # continue the last session here
mi -c --fork                          # fork the last session
mi -s ses_01J... -p "now add tests"   # continue a session with a prompt
mi -m ask -p "audit the auth flow"    # start in Ask mode
```

## mi stats

```sh
mi stats [--period 30d] [--format text|md|json] [--section all|overview|tools|agents|quality] [--project [dir]] [--no-diff-kept]
```

Inspect local spend, tokens, prompt cache hit rates, daily activity, top projects, tools/MCP/skills, subagent usage, harness switches, undo and diff-kept rates, wait times, and friction insights. Reads Mi's local SQLite database read-only without starting the host and sends nothing. `/stats` shows the same inside Mi alongside plan limits.

| Option | Default | Effect |
|---|---|---|
| `--period <period>` | `30d` | `7d`, `30d`, `4w`, … or `all` |
| `--format <format>` | `text` | `md` for retros; `json` for scripts |
| `--section <section>` | `all` | `all`, `overview`, `tools`, `agents`, or `quality` |
| `--project [dir]` | | Restrict to this directory (default `.`) |
| `--no-diff-kept` | | Skip git diff-kept checks |

## mi improve

```sh
mi improve [--period 30d] [--project [dir]] [--pr] [--scope project|developer] [--format text|md|json] [--apply <id|all>] [--ai] [--agent] [--harness harness[/model]]
```

Mines local session history (and optionally merged PR reviews via `gh`) for repeated command failures, steering corrections, frequently approved permissions, reread files, and recurring workflows, then proposes concrete updates to `AGENTS.md`, `.mi/permissions.json`, skills, and subagent presets.

Runs fast local mining by default without calling any model. Add `--ai` for on-demand read-only LLM synthesis, or `--agent` to launch an interactive investigation session backed by `session_read`. `/improve` runs the same flow inside Mi (`a` apply, `m` pick agent, `w` refine with live-streaming AI, `e`/`E` investigate).

| Option | Default | Effect |
|---|---|---|
| `--period <period>` | `30d` | `7d`, `30d`, `4w`, … or `all` |
| `--project [dir]` | | Restrict to this directory (default `.`) |
| `--pr` | | Also analyze human review comments from recent merged PRs via `gh` |
| `--scope <scope>` | `project` | `project` or `developer` target for generated proposals |
| `--format <format>` | `text` | `text`, `md`, or `json` (`json` prints session info without opening TUI with `--agent`) |
| `--apply <id\|all>` | | Apply one proposal or all proposals (not combined with `--agent`) |
| `--ai` | | Run on-demand read-only LLM synthesis (uses `--harness`, [`writer`](configuration.md#writer), or recent agent) |
| `--agent` | | Launch an interactive investigation session backed by `session_read` |
| `--harness <harness[/model]>` | | Harness (or `harness/model`) for `--ai` or `--agent` |

## mi trust

```sh
mi trust [status|approve|revoke|list] [directory]
```

Manage SHA-256 hash-pinned repository trust for `.mi/plugins/` and `.mi/tools/` without launching the TUI. See [Plugins & custom tools](plugins.md#project-trust-hash-pinned).

| Command | Effect |
|---|---|
| `status [dir]` | Show trust state, tracked files, and pending changes (default; `dir` defaults to `.`) |
| `approve [dir]` | Pin and approve current file hashes |
| `revoke [dir]` | Revoke trust for a project |
| `list` | List all trusted projects |

## mi instructions

```sh
mi instructions [status|sync|adopt|unlink] [--harness <id>] [--backup] [--force] [--dry-run] [--json]
```

Sync global `AGENTS.md` (resolved from `instructions.source` in `config.json`, else `~/.config/mi/AGENTS.md` when present, else `~/.agents/AGENTS.md`) and optional `~/.config/mi/AGENTS.<harness>.md` sidecars into each installed harness's default global instructions path. Harnesses without a sidecar symlink directly to the source file; harnesses with a sidecar symlink to a generated combined file in `~/.local/share/mi/instructions/<harness>.md`. Existing unmanaged files and foreign symlinks are never overwritten without `--backup` or `--force`. `/instructions` manages the same links interactively inside Mi.

| Command | Effect |
|---|---|
| `status` | Show source, sidecars, and per-harness sync/drift state (default) |
| `sync` | Link missing/stale targets and render sidecar combinations (`--backup` saves existing files to `*.bak`) |
| `adopt <harness\|path>` | Copy an existing harness instructions file or path into the resolved source `AGENTS.md` |
| `unlink` | Remove Mi-managed symlinks and generated files (leaves unmanaged files untouched) |

## mi skills

```sh
mi skills [status|sync|toggle|enable|disable|adopt|unlink] [--harness <id>] [--backup] [--force] [--move] [--dry-run] [--json]
```

Manage built-in Mi skills (`mi-commit`, `mi-pr`, `mi-pr-review`, `mi-1password`) and sync shared skills from `~/.agents/skills` (configurable via [`skills.source`](configuration.md#harnesses-modes-subagents)) across installed harnesses. Native `~/.agents/skills` readers (Codex, Antigravity, OpenCode, Pi) and `~/.claude/skills` readers (Copilot, Cursor when Claude is synced) avoid duplicate links automatically. Existing unmanaged copies and foreign symlinks are never overwritten without `--backup` or `--force`. `/skills` (<kbd>tab</kbd> or `/skills manage`) provides the same toggling and sync controls inside Mi.

| Command | Effect |
|---|---|
| `status` | Show built-in/shared skill toggle states and per-harness sync/drift status (default) |
| `sync` | Link enabled built-ins into the shared source and mirror to non-native harnesses (`--backup` saves conflicts to `*.bak`) |
| `toggle <name>` | Toggle a built-in or shared skill on/off and re-sync immediately |
| `enable <name>` | Enable a built-in or shared skill and re-sync |
| `disable <name>` | Disable a built-in or shared skill and re-sync |
| `adopt <harness[:skill]\|path>` | Pull harness-local skill(s) into `~/.agents/skills` (`--move` moves instead of copying) |
| `unlink` | Remove Mi-managed skill symlinks without touching user skills |

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Normal exit |
| `1` | Fatal error (details logged to `mi.log`; set `MI_DEBUG=1` for stack traces) |
| `2` | Bad argument, mode, directory, or subcommand option |
| `128+n` | Ended by signal `n` |

For internal daemon commands, see [Development](development.md#internals).
