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
| **Copilot** | `copilot` | `copilot login` | No | Queued | Handoff / handoff | HTTP only |
| **OpenCode** | `opencode` | `opencode auth login` (or free/local) | No | Yes | Native / native | Local + HTTP |
| **Pi** | `pi` | `pi auth login` or provider API key | No | Yes | Handoff / native (full) | User config only |
| **Cursor** | `cursor-agent` / `agent` | `cursor-agent login` or `CURSOR_API_KEY` | No | Queued | Handoff / handoff | Local + HTTP |
| **Muse Code** | `muse` | `muse login` | Yes | Yes | Handoff / native | Local + HTTP |
| **Kiro** | `kiro-cli` | `kiro-cli login` or `KIRO_API_KEY` | No | Yes (text) | Handoff / handoff | Local + HTTP |
| **fx** | `fx` | `fx login` | No | Queued | Handoff / handoff | Local + HTTP |
| **Custom ACP** | Any ACP CLI | That CLI's own sign-in | No | Optional (`steers`) | Handoff / handoff | Local + HTTP (or HTTP only) |

- **Undo / fork:** "Native" rewinds or forks the vendor session directly. "Handoff" starts a fresh vendor session with the kept transcript handed over cleanly (file restoration via `/undo` works identically on every harness).
- **Mid-turn steering:** When a harness doesn't steer mid-turn ("Queued"), prompts sent while it works wait in Mi's queue for the next turn.
- **Modes & agents:** `build` and `plan` [modes](sessions.md#build-and-plan-modes) (<kbd>shift+tab</kbd> or `/plan`) and [agent presets](agents.md) (main sessions and subagents) work uniformly across every harness.

## Global instructions (`AGENTS.md`)

Keep one shared developer instructions file (`~/.config/mi/AGENTS.md`, `~/.agents/AGENTS.md`, or `instructions.source`)—plus optional per-harness sidecars (`~/.config/mi/AGENTS.<harness>.md`)—and sync them into every installed harness with [`mi instructions`](cli.md#mi-instructions) or `/instructions`. Manage built-in and shared skills (`~/.agents/skills`) across harnesses with [`mi skills`](cli.md#mi-skills) or `/skills manage`. Customize both under [`instructions` and `skills`](configuration.md#harnesses-modes-subagents) in `config.json`.

## Harness checks & lifecycle

Mi shows cached models immediately and checks installed harnesses in the background after the first frame. Open `/harnesses` anytime to inspect sign-in status, accounts, plans, and available models (checking never sends a prompt or opens a browser).

Idle harness processes close after 5 minutes (at most 2 idle processes kept warm) and resume automatically on your next prompt.

## Harness notes

Only user-facing differences and caveats are listed below. For protocol and driver internals, see [Development](development.md#harness-drivers).

### Claude Code

- Keeps your `claude` settings, `CLAUDE.md`, skills, and MCP servers. Your own Claude `deny` rules still apply alongside Mi's [permission rules](permissions.md).
- Supports Mi's [`sandbox`](permissions.md#sandbox) setting (`workspace-write` / `read-only` enables the Claude Code OS sandbox).
- Offers reasoning efforts (`low` to `max`) where supported.
- Also loads your account's claude.ai connectors unless `ENABLE_CLAUDEAI_MCP_SERVERS=false` is set.

### Codex

- Keeps your Codex config, `AGENTS.md`, and skills (Codex's own slash commands don't appear).
- Supports Mi's [`sandbox`](permissions.md#sandbox) setting (`workspace-write` without network by default unless mode is **Full access**, or forced on with `"sandbox": "workspace-write"`).
- Codex's native built-in web search has no per-call approval hook: setting `"websearch": "deny"` disables it completely, whereas `"websearch": "ask"` cannot intercept individual queries.
- `/usage` displays your 5-hour and weekly quota limits. Interrupting a turn also stops commands Codex left running.

### Antigravity

- Sign in once by running `agy` and signing in with Google (Mi never opens a browser).
- Supports mid-turn steering, native whole-session fork, checklists, questions, and automatic session titles. Undo or partial forks start a fresh session with a transcript handoff.
- **File read approvals:** `agy acp` executes its built-in file reader directly without requesting ACP permission, so Mi's `read` `deny` / `ask` rules (including `.env` read rules) cannot intercept Antigravity's native file reads. Edits, shell commands (including shell-based reads such as `cat .env`), and MCP tool calls still route through Mi's permission rules.

### Copilot

- Keeps your Copilot instructions, custom agents, skills, and MCP servers, and mirrors its native task subagents (including background ones).
- **HTTP-only MCP:** Copilot accepts only remote HTTP MCP servers from Mi, so local (`stdio`) servers under `mcp` in `config.json` are skipped (a notice lists which).
- Prompts sent while Copilot works queue for the next turn. An account without Copilot CLI access (plan or org policy) is reported in `/harnesses`.

### OpenCode

- Uses your connected OpenCode providers, models (`<provider>/<model>`), reasoning variants, slash commands, skills, and usage limits without modifying your OpenCode config.
- Supports mid-turn steering, native subagents, `/compact`, native undo, partial forks, and importing existing OpenCode sessions.

### Pi

- Uses your Pi providers (`<provider>/<id>`), thinking levels, extensions, slash commands, and skills without modifying Pi's config.
- **Built-in bridge extension (`-e`):** Mi automatically loads a tiny built-in Pi extension so every Pi tool call routes through Mi's permission rules (with deny reasons) and Mi's built-in, secret, plugin, and custom tools work in Pi.
- **User MCP servers:** Configure user MCP servers directly in `~/.pi/agent/mcp.json` or `.pi/mcp.json` (`pi mcp add`); `mcp` entries in Mi's `config.json` aren't forwarded to Pi.
- Supports mid-turn steering, `/compact`, session import, and whole-session forks.

### Cursor

- Keeps your Cursor rules, skills, and MCP servers, with Mi's shared MCP servers added on top.
- Prompts sent while Cursor works queue for the next turn. Sign in with `cursor-agent login` (or `agent login`) or set `CURSOR_API_KEY`.

### Muse Code

- Keeps your Muse settings and supports Mi's [`sandbox`](permissions.md#sandbox) setting, mid-turn steering, native subagents, `/compact`, usage limits, session import, and partial forks.

### Kiro

- Sign in with `kiro-cli login` (free tier with Builder ID, GitHub, or Google) or set `KIRO_API_KEY`.
- Supports text-only mid-turn steering (prompts with attachments queue), native subagents, context usage, and `/compact`.

### fx

- Supports all signed-in fx backends (`gateway`, `google`, `codex`, `grok`, and custom endpoints in `~/.fx/settings.json`) as `<backend>:<model>` models, plus native subagents.
- Prompts sent while fx works queue for the next turn.

## Custom ACP harnesses

Add any other CLI that speaks ACP (such as Kimi Code, Oh My Pi, Devin CLI, or Factory Droid) under `harnesses` in `~/.config/mi/config.json`. Saved edits apply immediately without restarting Mi:

```json
{
  "harnesses": {
    "kimi": {
      "name": "Kimi Code",
      "command": ["kimi", "acp"],
      "signIn": "Run `kimi login`."
    }
  }
}
```

See [Configuration](configuration.md#harnesses-modes-subagents) for all custom harness options (`env`, `buildMode`, `reopen`, `steers`, `alwaysSetModel`, `httpMcpOnly`, `authMethodId`, `enabled`).
