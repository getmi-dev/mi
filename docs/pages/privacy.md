---
title: Privacy & security
section: More
order: 1
description: Security and compliance sheet — what leaves your machine, local guardrails, and automatic harness telemetry opt-outs.
---

# Privacy & security

Mi collects nothing about you. It is MIT open source, makes zero runtime downloads or background auto-updates (syntax grammars and UI assets are bundled at build time), and is **not an AI subprocessor**.

## Network & local IPC

- **Direct vendor traffic only:** The only network traffic leaving your machine is each harness talking directly to its own vendor or configured provider (using your existing accounts, enterprise contracts, and API keys), Mi's optional read-only Claude Code quota check (`GET https://api.anthropic.com/api/oauth/usage` with `redirect: "manual"` to populate `/usage`), and any explicit `gh`/`glab` CLI commands you run or authorize via skills.
- **Lazy harness launch:** A harness CLI runs only once you use it.
- **Loopback IPC only:** Mi's background host binds to `127.0.0.1` behind a per-user `0600` token; the shared UI daemon listens on a user-only `0600` Unix socket in a `0700` directory.

## Vendor compliance

**If the harness is allowed, Mi should be allowed.** Mi drives each vendor's official local CLI or SDK without modifying binaries, proxying credentials, or injecting hidden prompts—so existing enterprise agreements, zero-data-retention terms, and regional endpoints stay in force. Across every harness listed in [Harnesses](harnesses.md), Mi enforces four invariants:

1. **Unmodified vendor CLIs** driven over their official local interface.
2. **Credentials stay in vendor CLIs** — Mi never signs in for you, stores, logs, or proxies vendor auth tokens. (To refresh Claude Code `/usage` limits without spawning a session, Mi reads Claude Code's local OAuth token read-only to call Anthropic's `/api/oauth/usage` endpoint directly with redirects disabled; for Codex `/usage`, Mi checks `$CODEX_HOME/auth.json` auth mode locally before asking `codex app-server`.)
3. **Zero system prompt injection** — harnesses keep their native prompts, rules, and policies. Mi's built-in MCP server sends no `instructions` block and can be disabled completely with `"builtinTools": false` in `config.json`.
4. **No standing approvals** — Mi answers permission requests with single-use `once` or `reject` choices only, so your rules stay in charge.

## Local security guardrails

- **Permission rules & OS sandboxes:** User `deny` rules in `config.json` form a hard floor that project rules and subagent presets cannot loosen; OS sandboxes run on Claude Code, Codex, and Copilot. See [Permissions](permissions.md).
- **Scoped `sudo`:** Enforces `sudo`, `shell`, `read`, `edit`, and `external_directory` deny rules, always requires one-shot Mi TUI confirmation before delegating auth to the native OS dialog (`pkexec` on Linux, SecurityAgent on macOS), and hides and blocks `sudo` whenever any sandbox (`workspace-write` or `read-only`) is active, as well as in `plan` mode, subagents, blanket-deny policies, and headless/SSH/Windows sessions. See [Sudo](permissions.md#sudo).

## Automatic harness opt-outs

Mi sets telemetry, error-reporting, and auto-update opt-outs automatically for every supported harness:

| Harness | Set by Mi |
|---|---|
| Claude Code | `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER`, `DO_NOT_TRACK=1` |
| Codex | `analytics.enabled=false`, `DO_NOT_TRACK=1` |
| Antigravity | `--disable-telemetry`, `AGY_CLI_DISABLE_AUTO_UPDATE`, `DO_NOT_TRACK=1` |
| Copilot | `--disable-client-telemetry`, `--no-auto-update`, `DO_NOT_TRACK=1` |
| All other built-in & custom ACP harnesses | `DO_NOT_TRACK=1` |

Mi omits `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` because it disables Claude Code's session titles. See [Claude Code](harnesses.md#claude-code) for the claude.ai connector opt-out, and check Antigravity's settings for product-improvement data use.
