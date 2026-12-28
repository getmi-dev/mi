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

To open a directory whose name matches a subcommand (like `instructions`, `skills`, or `mcp`), pass a relative path such as `mi ./skills`.

## Examples

```sh
mi                                    # this directory
mi ~/code/api                         # another directory
mi -c                                 # continue the last session here
mi -c --fork                          # fork the last session
mi -s ses_01J... -p "now add tests"   # continue a session with a prompt
mi -m ask -p "audit the auth flow"    # start in Ask mode
```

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

Sync and toggle shared skills from `~/.agents/skills` (configurable via [`skills.source`](configuration.md#harnesses-modes-subagents)) across installed harnesses. Native `~/.agents/skills` readers (Codex, Antigravity, OpenCode) and `~/.claude/skills` readers (Copilot when Claude is synced) avoid duplicate links automatically. Existing unmanaged copies and foreign symlinks are never overwritten without `--backup` or `--force`. `/skills` (<kbd>tab</kbd> or `/skills manage`) provides the same toggling and sync controls inside Mi.

| Command | Effect |
|---|---|
| `status` | Show shared skill toggle states and per-harness sync/drift status (default) |
| `sync` | Mirror enabled shared skills into non-native harnesses (`--backup` saves conflicts to `*.bak`) |
| `toggle <name>` | Toggle a shared skill on/off (moves to/from `.disabled/`) and re-sync immediately |
| `enable <name>` | Enable a shared skill and re-sync |
| `disable <name>` | Disable a shared skill and re-sync |
| `adopt <harness[:skill]\|path>` | Pull harness-local skill(s) into `~/.agents/skills` (`--move` moves instead of copying) |
| `unlink` | Remove Mi-managed skill symlinks without touching user skills |

## mi mcp

```sh
mi mcp [list [server]|describe <server> <tool>|call <server> <tool> [json]] [--stdin] [--timeout <ms>] [--json]
```

Discover and invoke Mi's session-scoped built-in MCP server (`mi`, when `MI_MCP_URL` is set inside a Mi session) and every enabled local/remote MCP server from `~/.config/mi/config.json` over the CLI.

| Command | Effect |
|---|---|
| `list [server]` | List available MCP servers, or list tools on `<server>` (default) |
| `describe <server> <tool>` | Show a tool's description and input parameters |
| `call <server> <tool> [json]` | Invoke a tool with a JSON object (positional or `--stdin`) |

Options: `--stdin` reads JSON arguments from stdin (`call`), `--timeout <ms>` overrides the request timeout, and `--json` prints machine-readable JSON.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Normal exit |
| `1` | Fatal error (details logged to `mi.log`; set `MI_DEBUG=1` for stack traces) |
| `2` | Bad argument, mode, directory, or subcommand option |
| `128+n` | Ended by signal `n` |

For internal daemon commands, see [Development](development.md#internals).
