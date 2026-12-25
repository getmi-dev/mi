---
title: Privacy & security
section: More
order: 1
description: Security and compliance sheet — what leaves your machine, local guardrails, and automatic harness telemetry opt-outs.
---

# Privacy & security

Mi collects nothing about you. It is MIT open source, makes zero runtime downloads or background auto-updates (syntax grammars and UI assets are bundled at build time), and is **not an AI subprocessor**.

## Network & local IPC

- **Direct vendor traffic only:** The only network traffic leaving your machine is each harness talking directly to its own vendor or configured provider (using your existing accounts, enterprise contracts, and API keys), optional `gh` calls on detected GitHub repositories (disable with `"git": { "forge": "off" }`) or when `mi improve --pr` is used, and explicit `secrets_http` requests.
- **Local stats & mining by default:** `mi stats` / `/stats` and default `mi improve` / `/improve` read local SQLite only and send nothing. `--pr` queries merged PR reviews via `gh`, and on-demand `--ai` or `--agent` sends mined findings to the harness you pick.
- **Lazy harness launch:** A harness CLI runs only once you use it.
- **Loopback IPC only:** Mi's background host binds to `127.0.0.1` behind a per-user `0600` token; the shared UI daemon listens on a user-only `0600` Unix socket in a `0700` directory.

## Vendor compliance

**If the harness is allowed, Mi should be allowed.** Mi drives each vendor's official local CLI or SDK without modifying binaries, proxying credentials, or injecting hidden prompts—so existing enterprise agreements, zero-data-retention terms, and regional endpoints stay in force. Across every harness listed in [Harnesses](harnesses.md), Mi enforces four invariants:

1. **Unmodified vendor CLIs** driven over their official local interface.
2. **Credentials stay in vendor CLIs** — Mi never reads, stores, or proxies vendor auth tokens.
3. **Zero system prompt injection** — harnesses keep their native prompts, rules, and policies.
4. **No standing approvals** — Mi answers permission requests with single-use `once` or `reject` choices only, so your rules stay in charge.

## Local security guardrails

- **Permission rules & OS sandboxes:** User `deny` rules in `config.json` form a hard floor that project rules and subagent presets cannot loosen; OS sandboxes run on Claude Code, Codex, and Muse Code. See [Permissions](permissions.md).
- **Blind Secrets Vault:** Session secrets stay in host RAM with short TTLs, never enter LLM context or logs, and are scrubbed from all outputs. See [Secrets](secrets.md).
- **Scoped `sudo`:** Checks `sudo` deny rules first and prompts outside model context via native OS auth or a masked TUI modal. See [Sudo](permissions.md#sudo).
- **Hash-pinned project trust:** Repository `.mi/plugins/` and `.mi/tools/` never auto-run and re-prompt whenever any file hash changes. See [Project trust](plugins.md#project-trust-hash-pinned).

## Automatic harness opt-outs

Mi sets telemetry, error-reporting, and auto-update opt-outs automatically for every supported harness:

| Harness | Set by Mi |
|---|---|
| Claude Code | `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER`, `DO_NOT_TRACK=1` |
| Codex | `analytics.enabled=false`, `DO_NOT_TRACK=1` |
| Antigravity | `--disable-telemetry`, `AGY_CLI_DISABLE_AUTO_UPDATE`, `DO_NOT_TRACK=1` |
| Copilot | `--disable-client-telemetry`, `--no-auto-update`, `DO_NOT_TRACK=1` |
| Muse Code | `MUSE_NO_AUTO_UPDATE=1`, `DO_NOT_TRACK=1` |
| Cursor | `DO_NOT_TRACK=1`, `NO_OPEN_BROWSER=1` |
| All other built-in & custom ACP harnesses | `DO_NOT_TRACK=1` |

Mi omits `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` because it disables Claude Code's session titles. See [Claude Code](harnesses.md#claude-code) for the claude.ai connector opt-out, and check Antigravity's settings for product-improvement data use.
