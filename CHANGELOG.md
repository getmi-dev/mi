# Changelog

All notable changes to Mi are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Mi follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-24

Initial public alpha release of Mi — one open-source terminal UI for every coding agent harness.

### Added

- **Multi-harness terminal workspace:** Drives 10 built-in harnesses (Claude Code, Codex, Antigravity, Copilot, Cursor, Fx, Kiro, Muse Code, OpenCode, and Pi) plus custom ACP harnesses directly over their official local CLIs/SDKs with zero system-prompt injection, zero token resale, and automatic harness telemetry opt-outs.
- **Persistent shared host & native thin client:** Background `mi host` daemon keeps turns running across terminal restarts; native Zig thin client (`mi`) proxies terminal windows to a shared `mi-runtime ui` daemon.
- **Cross-harness switching, handoff & undo:** Switch models or harnesses mid-session via `/models` with `<mi-handoff>` context transfer, import existing harness sessions via `/sessions`, and roll back turns and modified files with git-backed `/undo`.
- **Built-in diff review & rich media:** Docked or fullscreen `/diff` viewer (`All`, `Committed`, `Uncommitted`, `Last turn`) with reviewed markers, inline line review comments, batch send-to-agent, and terminal image/video previews (with floating Picture-in-Picture).
- **Agents, subagents, Git/PRs & shared MCP:** Built-in (`reviewer`, `scout`, `worker`) and custom Markdown presets (`~/.config/mi/agents/`, `.mi/agents/`), built-in Git/PR/worktree workflows (`/commit`, `/pr`, `/worktrees`), and shared MCP server configuration across harnesses.
- **Security & local guardrails:** Unified `allow`/`ask`/`deny` permission rules with OS sandbox support (Claude Code, Codex, Muse Code), Blind Secrets Vault (`/secrets`), scoped `sudo`, and SHA-256 hash-pinned project plugins/tools (`mi trust`).
- **Analytics, mining & customization:** Local SQLite token/friction analytics (`/stats`, `mi stats`), read-only session mining (`/improve`, `mi improve`), 6 built-in layout presets (`opencode`, `claude`, `codex`, `pi`, `gemini`, `fx`), and 24 built-in themes hot-reloaded from `~/.config/mi/style.toml`.
- **Standalone release packaging & docs site:** Prebuilt tarballs for Linux and macOS (`x64` and `arm64`) with bundled syntax grammars, plus static documentation at [getmi.dev](https://getmi.dev).

[0.1.0]: https://github.com/getmi-dev/mi/releases/tag/v0.1.0
