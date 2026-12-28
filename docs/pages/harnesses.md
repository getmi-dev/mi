---
title: Harnesses
section: Use
order: 1
description: Sign-in commands, capabilities, sandbox support, MCP limits, and custom ACP setup for every harness in Mi.
---

# Harnesses

A harness is a vendor's own coding agent. Mi drives each harness's official local CLI directly and adds no system prompt, so every harness keeps its own tools, settings, `CLAUDE.md` / `AGENTS.md`, skills, MCP servers, sign-in, and subscription.

## Supported harnesses

| Harness | CLI | Sign in | OS sandbox | Mid-turn steering | Undo / fork | Shared MCP |
|---|---|---|---|---|---|---|
| **Claude Code** | `claude` | `claude`, then `/login` | Yes | Yes | Native / native | Local + HTTP |
| **Codex** | `codex` | `codex login` | Yes | Yes | Native / native | Local + HTTP |
| **Antigravity** | `agy` | `agy` (Google sign-in) | No | Yes | Handoff / native (full) | Local + HTTP |
| **Copilot** | `copilot` | `copilot login` | Yes | Yes (`_session/steering`) | Handoff / handoff | Local + HTTP |
| **OpenCode** | `opencode` | `opencode auth login` (or free/local) | No | Yes (`_session/steering`) | Handoff / native (full) | Local + HTTP |
| **Custom ACP** | Any ACP CLI | That CLI's own sign-in | No | Auto (`_session/steering`) / `steers` | Handoff / native (when advertised) | Local + HTTP (or HTTP only) |

- **Undo / fork:** "Native" rewinds or forks the vendor session directly. "Handoff" starts a fresh vendor session with the kept transcript handed over cleanly (file restoration via `/undo` works identically on every harness).
- **Mid-turn steering:** When a harness doesn't steer mid-turn (for example, a custom ACP CLI without `_session/steering` or `steers: true`), prompts sent while it works wait in Mi's queue for the next turn.
- **Modes & agents:** `build` and `plan` [modes](sessions.md#build-and-plan-modes) (<kbd>shift+tab</kbd> or `/plan`) and [agent presets](agents.md) (main sessions and subagents) work uniformly across every harness.

## Global instructions (`AGENTS.md`)

Keep one shared developer instructions file (`~/.config/mi/AGENTS.md`, `~/.agents/AGENTS.md`, or `instructions.source`)—plus optional per-harness sidecars (`~/.config/mi/AGENTS.<harness>.md`)—and sync them into every installed harness with [`mi instructions`](cli.md#mi-instructions) or `/instructions`. Sync and toggle shared skills (`~/.agents/skills`) across harnesses with [`mi skills`](cli.md#mi-skills) or `/skills manage`. Customize both under [`instructions` and `skills`](configuration.md#harnesses-modes-subagents) in `config.json`.

## Harness checks & lifecycle

Mi shows cached models immediately and checks installed harnesses in the background after the first frame. Open `/harnesses` anytime to inspect sign-in status, accounts, plans, and available models (checking never sends a prompt or opens a browser).

Idle harness processes close after 5 minutes (at most 2 idle processes kept warm) and resume automatically on your next prompt.

## Harness notes

Only user-facing differences and caveats are listed below. For protocol and driver internals, see [Development](development.md#harness-drivers).

### Claude Code

- Keeps your `claude` settings, `CLAUDE.md`, skills, and MCP servers. Your own Claude `deny` rules still apply alongside Mi's [permission rules](permissions.md).
- Supports Mi's [`sandbox`](permissions.md#sandbox) setting (`workspace-write` / `read-only` enables the Claude Code OS sandbox).
- Offers reasoning efforts (`low` to `max`) where supported.
- `/usage` displays your 5-hour, weekly, and per-model quota limits (refreshed live during sessions and via Anthropic's `/api/oauth/usage` endpoint).
- Also loads your account's claude.ai connectors unless `ENABLE_CLAUDEAI_MCP_SERVERS=false` is set.

### Codex

- Keeps your Codex config, `AGENTS.md`, and skills (Codex's own slash commands don't appear).
- Supports Mi's [`sandbox`](permissions.md#sandbox) setting (`workspace-write` without network by default unless mode is **Full access**, or forced on with `"sandbox": "workspace-write"`).
- Codex's native built-in web search has no per-call approval hook: setting `"websearch": "deny"` disables it completely, whereas `"websearch": "ask"` cannot intercept individual queries.
- `/usage` displays your 5-hour and weekly quota limits. Interrupting a turn also stops commands Codex left running.

### Antigravity

- Sign in once by running `agy` and signing in with Google (Mi never opens a browser).
- Supports mid-turn steering, native whole-session fork, checklists, questions, and automatic session titles. Undo or partial forks start a fresh session with a transcript handoff.
- **File read & edit approvals:** `agy acp` executes its built-in file reader and file editor directly without requesting ACP permission, so Mi's `read` / `edit` `deny` and `ask` rules (and `ask` mode for direct file edits) cannot intercept Antigravity's native file tools. Shell commands (including shell-based reads or edits such as `cat .env` or `sed -i`) and MCP tool calls still route through Mi's permission rules.

### Copilot

- Keeps your Copilot instructions, custom agents, skills, and MCP servers, and mirrors its native task subagents (including background ones).
- Supports Mi's [`sandbox`](permissions.md#sandbox) setting via `copilot --sandbox` (and passes extra `writable` paths via `--add-dir`), plus local + HTTP shared MCP servers (local `stdio` servers are injected via `--additional-mcp-config`, remote HTTP servers via ACP).
- Steers running turns via `_session/steering` when advertised (older Copilot builds queue prompts for the next turn). An account without Copilot CLI access (plan or org policy) is reported in `/harnesses`.

### OpenCode

- Runs over `opencode acp` using your connected OpenCode providers, models (`<provider>/<model>`), reasoning efforts, slash commands, and skills without modifying your OpenCode config.
- Supports mid-turn steering (`_session/steering`), native subagents (`opencode/session/child_update`), `/compact`, native whole-session fork, and importing existing OpenCode sessions. Undo or partial forks start a fresh session with a transcript handoff.

## Custom ACP harnesses

Add any other CLI that speaks ACP (such as Cursor, Kiro, fx, Muse, Kimi Code, Oh My Pi, Devin CLI, or Factory Droid) under `harnesses` in `~/.config/mi/config.json`. Saved edits apply immediately without restarting Mi:

```json
{
  "harnesses": {
    "cursor": {
      "name": "Cursor",
      "command": ["cursor-agent", "acp"],
      "env": { "NO_OPEN_BROWSER": "1" },
      "buildMode": "agent",
      "signIn": "Run `cursor-agent login` (or set CURSOR_API_KEY)."
    },
    "kiro": {
      "name": "Kiro",
      "command": ["kiro-cli", "acp"],
      "signIn": "Run `kiro-cli login` (or set KIRO_API_KEY)."
    },
    "fx": {
      "name": "fx",
      "command": ["fx", "acp"],
      "buildMode": "ask",
      "signIn": "Run `fx login`."
    },
    "muse": {
      "name": "Muse",
      "command": ["muse-acp"],
      "signIn": "Run `muse login`."
    },
    "kimi": {
      "name": "Kimi Code",
      "command": ["kimi", "acp"],
      "signIn": "Run `kimi login`."
    }
  }
}
```

See [Configuration](configuration.md#harnesses-modes-subagents) for all custom harness options (`env`, `buildMode`, `reopen`, `steers`, `alwaysSetModel`, `httpMcpOnly`, `authMethodId`, `enabled`).
