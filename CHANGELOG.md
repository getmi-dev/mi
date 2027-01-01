# Changelog

All notable changes to Mi are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Mi follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2027-01-01

### Added

- **Persistent session MCP pool (`mi host`):** `mi mcp` CLI calls inside a Mi session now route configured external MCP servers through a persistent per-session proxy pool in `mi host`, preserving stateful stdio/HTTP server sessions across calls and turns and tearing them down when the session idles, closes, or is deleted.
- **Per-server MCP `cwd` and `timeout`:** Added `cwd` (supporting `~/` and relative paths; honored by `mi mcp`, Codex, and Copilot) and `timeout` in ms (honored by `mi mcp`, Claude Code, Codex, and Copilot, plus `--timeout <ms>` override on `mi mcp call`) to `mcp` entries in `config.json` and `/settings`.

### Changed

- **Copilot headless JSON-RPC driver:** Migrated the Copilot harness driver from `copilot --acp` to Copilot CLI's native headless JSON-RPC server (`copilot --headless --stdio` over `Content-Length`-framed stdio), with native `permissions.sandbox`, `mcp.servers`, manual single-use permissions, mid-turn steering, `ask_user` / MCP elicitation, SQL todos, native session listing/reading/resume, subagents, and compaction.

## [0.2.3] - 2026-12-29

### Added

- Per-harness `harnesses.<id>.mcp` (`"native"` | `"cli"`, default `"native"`) option in `~/.config/mi/config.json` for both built-in and custom ACP harnesses, allowing native MCP server injection to be skipped while keeping `/mcp/<token>`, `MI_MCP_URL`, and `mi mcp` working for `mi` and configured servers.

## [0.2.2] - 2026-12-28

### Changed

- Removed the blocked-MCP TUI popup, `/mcp-skill` slash command, and `mi mcp skill [print|install]` generator while keeping the `mi mcp` CLI bridge (`list`, `describe`, `call`) and session `MI_MCP_URL` export.

### Fixed

- Isolated per-window session environments and aligned `PWD` with each session's working directory across all harnesses, inline shell runs, forks, and subagents.
- Prevented stale UI daemons from retiring newer hosts during in-place upgrades and added launcher fallback when an older `mi-runtime` binary has been replaced on disk.
- Restored the muted bottom-right version footer on the Home splash screen and removed the duplicate version segment from the status bar.
- Blocked mutating and command-executing `find` (`-delete`, `-exec`, `-execdir`, `-ok`, `-okdir`, `-fprint*`, `-fls`) and `sed` (`-f`, GNU `e`, `w`/`W`) shell invocations under read-only permission rules while keeping safe inspection commands allowed.
- Streamed `mi mcp` HTTP/SSE replies incrementally so persistent `text/event-stream` servers return immediately when the matching JSON-RPC response arrives, forwarded caller env to stdio MCP servers, accepted flags before `mi mcp` subcommands, and warned on invalid `mcp` config entries.
- Synced `TRANSCRIPT_EVENTS` with emitted diff events (`session.shell.ended`, `session.compaction.*`, `session.step.failed`, `session.synthetic`) so transcript payloads route strictly to windows watching that session.
- Made `usage.limits({ refresh: true })` force a fresh rate-limit probe in `/usage` and post-turn refreshes, and scoped low-quota warning deduplication per window in `mi ui` with reset-window expiry pruning.
- Fixed `/settings` (`DialogConfig`) `subagents` master/preset toggle coherence, string-shorthand `sandbox` reset, external `style.toml` theme edit preservation, backdrop click unsaved-changes confirmation, and `DialogSelect` height clamping on short terminal panes.
- Scoped `belongsToProject` to tracked project worktrees and rejected relative paths in `worktree.remove` while invalidating cached worktrees on removal/cleanup.
- Batched host WebSocket event flushes in SolidJS, stopped redundant mid-turn `session.diff` runs while turns are streaming, limited reconnect resyncs to loaded/active sessions, and removed unused TUI modules.

## [0.2.1] - 2026-12-28

### Added

- **`mi mcp` CLI bridge & blocked-MCP skill fallback:** Added `mi mcp list [server]`, `mi mcp describe <server> <tool>`, `mi mcp call <server> <tool> [json]` (or `--stdin`), and `mi mcp skill [print|install]`, plus session-scoped `MI_MCP_URL` export so agents can invoke Mi's built-in tools and configured MCP servers over the shell when MCP servers are blocked. Detects blocked/disabled MCP servers in Copilot, Claude Code, and `httpMcpOnly` custom ACP harnesses and prompts in the TUI (or via `/mcp-skill`) to generate and sync the `mi-mcp` skill.

### Fixed

- Allowed freeform answers in Copilot `ask_user` elicitation dialogs and surfaced recommended defaults first.

### Packaging

- Automated `getmi-dev/homebrew-tap` formula updates on published GitHub releases.

## [0.2.0] - 2026-12-28

### Added

- **Cross-harness shared skills & global instructions sync:** `mi skills` / `/skills` for syncing and toggling `~/.agents/skills` across installed harnesses, and `mi instructions` / `/instructions` for syncing shared `AGENTS.md` (with optional per-harness sidecars).
- **Native Claude Code & Codex quota refresh:** `/usage` and the session status bar refresh 5-hour, weekly, and per-model rate limits natively for Claude Code and Codex.
- **Sectioned draft-mode `/settings` form:** Replaced the flat settings list with a sectioned draft-mode form covering both `config.json` and `style.toml` with live preview and fuzzy search.
- **`builtinTools` configuration:** Opt out of individual or all built-in Mi MCP tools (`subagent`, `switch_harness`, `session_read`, `sudo`) in `config.json`, with zero MCP server `instructions` sent.
- **Project `.mi/themes/*.toml` discovery:** Discover and hot-reload custom TOML palette themes from `<project>/.mi/themes/` alongside global themes.

### Changed

- **Unified one-line status bar:** Replaced the vertical left sidebar, home footer, and duplicate prompt footer with one unified status bar (`sidebar.inspector`: `bottom` by default docked directly beneath the prompt, or a transparent `top` bar with working indicator and shortcut hints under the prompt) combining clickable workspace, context, subagents, modified files, todos, cost, plan limits, and shortcut hints.
- **OpenCode via ACP & direct `MiClient`:** Migrated the OpenCode driver to `opencode acp`, removed the in-process HTTP/SSE `packages/bridge` facade and `@opencode/client`/`@opencode/util` dependencies, and upgraded all built-in themes and palettes to native v2.
- **Hardened `sudo` & read-only sandbox:** Simplified `sudo` to native OS dialogs (`pkexec` / SecurityAgent) with mandatory one-shot TUI confirmation, and hid and blocked `sudo` whenever any OS sandbox (`workspace-write` or `read-only`) is active.
- **Trimmed worktrees:** Scoped built-in worktrees to isolated subagent worktrees (`@worker`, `worktree: true`) plus `/worktrees` inspection and safe auto-cleanup.

### Fixed

- Unified `projectId` hashing across core and TUI so `/sessions` reliably matches current-project sessions.
- Detected signed-out Claude Code SDK accounts cleanly, suppressed duplicate auth notices, and excluded signed-out harnesses from catalog models and default model selection.
- Updated Codex protocol types for `codex-cli 0.180.0`, parsed YAML block-scalar skill descriptions, indexed inline `!` shell output in `/find`, and polished `/skills`, `/models`, `/usage`, and `/agents` interactions.

### Removed

- Dropped built-in drivers for Cursor, Fx, Kiro, Muse Code, and Pi (all remain supported via custom ACP entries under `harnesses` in `config.json`).
- Removed the built-in `/diff` PR-review viewer (keeping inline edit diffs and modified-files summary), video player / Picture-in-Picture (keeping the image viewer and on-the-fly conversion), Blind Secrets Vault, `/stats` / `mi stats`, `/improve` / `mi improve`, built-in Git/PR forge commands (`/commit`, `/pr`), bundled Mi skills, plugin runtime / `PanelHost` / `mi trust`, built-in session tabs, attention audio / desktop notifications (keeping OSC 7501 status reporting), editor context scraping (keeping `$EDITOR`), and redundant slash commands, prompt stash, and pinned session slots.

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

[Unreleased]: https://github.com/getmi-dev/mi/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/getmi-dev/mi/compare/v0.2.3...v0.3.0
[0.2.3]: https://github.com/getmi-dev/mi/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/getmi-dev/mi/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/getmi-dev/mi/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/getmi-dev/mi/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/getmi-dev/mi/releases/tag/v0.1.0
