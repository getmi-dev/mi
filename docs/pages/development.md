---
title: Development
section: More
order: 2
description: Build Mi, run checks and smoke tests, architecture layout, harness driver protocols, and internal plumbing.
---

# Development

## Build a binary

```sh
bun run build           # dist/mi-code-<version>-<os>-<arch>.tar.gz for this machine
bun run install-local   # installs it as ~/.local/bin/mi
```

The archive holds the licenses and, when `zig` is on `PATH` (Linux and macOS), two executables: `mi`, a small native Zig thin client (`packages/cli/native/mi-client.zig`) that proxies interactive terminal windows to a shared UI daemon, and `mi-runtime`, the Bun-compiled bytecode binary for the CLI, TUI, UI daemon and host. Without `zig`, the build falls back to a single Bun-compiled `mi` executable. Syntax grammars are embedded as a zstd tarball unpacked into `~/.cache/mi/grammars/<hash>/` on first use. `--target <os>-<arch>` is passed to Bun and Zig for other platforms, though only host builds are tested.

Syntax highlighting never downloads at runtime. Grammars named in `packages/tui/src/parsers-config.ts` are fetched by `scripts/grammars.ts` from pinned, sha256-verified URLs in `scripts/grammars.lock.json`. After changing `parsers-config.ts`, run `bun scripts/grammars.ts --update`.

## Checks

```sh
bun run check                            # typecheck and tests for every package
bun run --cwd packages/tui dev:fixture   # the TUI against fake data
```

Live smoke tests (they use your harness sign-ins):

```sh
bun packages/core/scripts/harness-smoke.ts list                 # check all 10 built-in harnesses
bun packages/core/scripts/harness-smoke.ts all                  # run one turn on every ready harness
bun packages/core/scripts/harness-smoke.ts <harness>            # run one turn on a single harness (e.g. claude, codex)
bun packages/core/scripts/host-smoke.ts                         # host, session, turn, diff and undo under a temporary MI_HOME
bun packages/core/scripts/handoff-smoke.ts                      # a session handed between Claude Code and Codex, with an undo
bun packages/core/scripts/codex-protocol.ts                     # regenerate Codex's protocol types after upgrading codex
```

## Layout

| Package | Role |
|---|---|
| `packages/core` | Sessions, harness drivers, permission rules, snapshots, handoff, and the host every window shares |
| `packages/bridge` | Serves the OpenCode API the TUI uses, from the host |
| `packages/tui` | Fork of OpenCode's TUI (see `packages/tui/UPSTREAM.md`) |
| `packages/cli` | The `mi` command, native Zig thin client, and shared UI daemon |
| `docs` | This site: `bun run docs` |

<figure class="arch" aria-label="Mi process architecture: native Zig mi thin clients connect over a Unix socket to a shared mi-runtime ui daemon running per-window TUI and bridge instances, which multiplex over a single loopback WebSocket JSON-RPC connection to mi-runtime host">
  <div class="arch-tier-head">
    <span><strong>Terminal windows</strong> <span class="dim">· native Zig thin client</span></span>
    <span class="dim">packages/cli/native/mi-client.zig</span>
  </div>
  <div class="arch-clients">
    <div class="arch-client active"><span class="arch-client-name"><span class="accent">▸</span> <strong>mi</strong> <span class="dim">window 1</span></span><span class="arch-badge">~1 MiB</span></div>
    <div class="arch-client"><span class="arch-client-name"><span class="dim">▸</span> <strong>mi</strong> <span class="dim">window 2</span></span><span class="arch-badge">~1 MiB</span></div>
    <div class="arch-client more"><span class="arch-client-name">▸ mi window N</span><span class="arch-badge">TTY proxy</span></div>
  </div>
  <div class="arch-conn" aria-hidden="true">
    <svg class="arch-conn-fan" viewBox="0 0 600 16" preserveAspectRatio="none">
      <path d="M97 0 V10 H503 V0 M300 0 V16" fill="none" stroke="currentColor" stroke-width="1.25" vector-effect="non-scaling-stroke"/>
    </svg>
    <span class="arch-proto"><strong>Unix socket</strong> <code>ui.sock</code> <span class="dim">· framed I/O, resize, signals</span></span>
    <svg class="arch-conn-arrow" viewBox="0 0 12 14">
      <path d="M6 0 V12 M2.5 8.5 L6 12 L9.5 8.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  </div>
  <div class="arch-box arch-ui">
    <div class="arch-head">
      <span class="arch-title"><span class="arch-dot accent">●</span> mi-runtime ui</span>
      <span class="dim">shared UI daemon · 1 Bun process</span>
    </div>
    <div class="arch-body">
      <div class="arch-windows">
        <div class="arch-win">
          <div class="arch-win-label"><span>window 1</span><span>own cwd &amp; env</span></div>
          <div class="arch-layer tui"><strong>tui</strong><span class="dim">OpenTUI · SolidJS</span></div>
          <div class="arch-internal">↕ OpenCode client API (fetch + SSE)</div>
          <div class="arch-layer"><strong>bridge</strong><span class="dim">OpenCode API facade</span></div>
        </div>
        <div class="arch-win">
          <div class="arch-win-label"><span>window 2</span><span>own cwd &amp; env</span></div>
          <div class="arch-layer tui"><strong>tui</strong><span class="dim">OpenTUI · SolidJS</span></div>
          <div class="arch-internal">↕ OpenCode client API (fetch + SSE)</div>
          <div class="arch-layer"><strong>bridge</strong><span class="dim">OpenCode API facade</span></div>
        </div>
      </div>
      <div class="arch-mux">
        <strong>SharedHostMultiplexer</strong>
        <span class="dim">one shared connection · session-scoped event routing</span>
      </div>
    </div>
  </div>
  <div class="arch-conn" aria-hidden="true">
    <svg class="arch-conn-arrow info" viewBox="0 0 12 14">
      <path d="M6 2 V14 M2.5 5.5 L6 2 L9.5 5.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
    <span class="arch-proto"><strong>Loopback WebSocket</strong> <span class="dim">· JSON-RPC · token-authenticated</span></span>
    <svg class="arch-conn-arrow info" viewBox="0 0 12 14">
      <path d="M6 0 V12 M2.5 8.5 L6 12 L9.5 8.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  </div>
  <div class="arch-box arch-host">
    <div class="arch-head">
      <span class="arch-title"><span class="arch-dot info">●</span> mi-runtime host</span>
      <span class="dim">shared core · survives UI restarts</span>
    </div>
    <div class="arch-body">
      <div class="arch-core-grid">
        <div class="arch-card">
          <div class="arch-card-head"><strong>core</strong><span class="dim">packages/core</span></div>
          <p>sessions, turns, queue, permissions, undo, handoff, MCP server</p>
        </div>
        <div class="arch-card">
          <div class="arch-card-head"><strong>state</strong><span class="dim">local</span></div>
          <p>SQLite store (<code>mi.db</code>) · git snapshots</p>
        </div>
      </div>
      <div class="arch-card">
        <div class="arch-card-head"><strong>drivers</strong><span class="dim">10 built-in + custom ACP</span></div>
        <div class="arch-chips">
          <span class="arch-chip">Claude</span>
          <span class="arch-chip">Codex</span>
          <span class="arch-chip">Antigravity</span>
          <span class="arch-chip">Copilot</span>
          <span class="arch-chip">Cursor</span>
          <span class="arch-chip">Fx</span>
          <span class="arch-chip">Kiro</span>
          <span class="arch-chip">Muse</span>
          <span class="arch-chip">OpenCode</span>
          <span class="arch-chip">Pi</span>
          <span class="arch-chip more">+ custom ACP</span>
        </div>
      </div>
    </div>
  </div>
  <figcaption class="arch-note">
    Standalone mode (<code>bun run dev</code>, <code>MI_STANDALONE=1</code>, non-TTY runs, or builds without <code>zig</code>): <code>tui</code> + <code>bridge</code> run directly in the window process and connect straight to <code>mi host</code>.
  </figcaption>
</figure>

## Harness drivers

Each driver in `packages/core/src/drivers/` enforces single-use permission gating (`once` / `reject` only) and maps the vendor's native transport to Mi's `Driver` interface:

| Driver | Transport & permission gate | Notes |
|---|---|---|
| `claude.ts` | Claude Agent SDK streaming `query()`; flag-settings ask rule + `canUseTool` | Inline `agents` presets; `resumeSessionAt` rewind; `forkSession`; SDK `mcpServers` |
| `codex.ts` | `codex app-server` (JSON-RPC); `untrusted` approval policy | `collaborationMode` plan; `developerInstructions` presets; `turn/steer`, `thread/revert`, `thread/fork`; `mcp_servers.<name>` overrides |
| `antigravity.ts` | `agy acp` (ACP); default ask mode (`allow_once` / `reject_once`) | `session/resume` reopen; `session/fork`; mid-turn steering |
| `copilot.ts` | `copilot --acp` (ACP); `agent` mode (never `autopilot`) | HTTP-only `mcpServers`; queued prompts |
| `opencode.ts` | Private `opencode serve` (v2 HTTP/SSE) + ephemeral `OPENCODE_PASSWORD` | `*: ask` session rules (`once`/`reject`); inline `OPENCODE_CONFIG_CONTENT`; `session.revert`, `session.fork` |
| `pi.ts` | `pi --mode rpc` (NDJSON stdio) + built-in `-e` bridge extension | `--tools read,grep,find,ls` in plan mode; `--append-system-prompt` presets; `steer`, `pi --fork` |
| `cursor.ts` | `cursor-agent acp` / `agent acp` (ACP); `agent` mode (`NO_OPEN_BROWSER=1`) | `session/load` reopen; never passes `--force` / `--yolo` |
| `muse.ts` | `muse serve` (MSP JSON-RPC); `:ask-me` + `promptUnmatched` + `approval/decide` (`scope: "once"`) | Read-only probe (`--disable-shell --disable-write --no-session-log`); `developerPrompt`; `sessionMcp`; `turn/steer`, `session/fork` |
| `kiro.ts` | `kiro-cli acp --agent-engine=v3 --auth-method=cli`; `autopilot` off | Probes via `whoami` & `chat --list-models`; `_session/steer` (text-only), `_kiro/session/compact` |
| `fx.ts` | `fx acp`; forces `mode: "ask"` on every session | Probes via `fx status` & `fx models --json`; `<backend>:<model>` IDs |
| `custom-acp.ts` | Any ACP command from `config.json` (`harnesses.<id>`) | Configurable `buildMode`, `reopen`, `steers`, `alwaysSetModel`, `httpMcpOnly`, `authMethodId` |

## Internals

### Internal CLI commands

Managed automatically by Mi (never needed directly in normal use):

- `mi host` — runs the shared background host daemon.
- `mi ui` — runs the shared UI daemon proxying native `mi` thin-client windows.
- `mi askpass` — ephemeral loopback `SUDO_ASKPASS` helper used by Mi's `sudo` shim.

### Internal state, cache & runtime files

| Path | Purpose |
|---|---|
| `data/host.json` | Background host port and auth token (`0600`) |
| `data/ui.json` | Shared UI daemon PID, socket path, and build metadata (`0600`) |
| `data/sudo/` | `sudo` PATH shim and ephemeral `SUDO_ASKPASS` helpers (`0700`) |
| `data/attachments/` | Prompt attachments |
| `data/harnesses.json` | Cached harness availability and model check |
| `data/instructions/` | Generated per-harness global instruction files (when `AGENTS.<harness>.md` exists) and sync state (`state.json`) |
| `data/trust.json` | SHA-256 repository trust records (`0600`) |
| `state/ui.log` | Shared UI daemon (`mi ui`) log (rotates at 5 MB) |
| `state/prompt-history.jsonl`, `prompt-stash.jsonl` | Prompt history and stash (`state/prompt-media/` holds persisted media) |
| `state/model.json`, `session.json`, `frecency.jsonl` | Recent/favorite models, pinned sessions, and `@` file frecency |
| `$XDG_RUNTIME_DIR/mi/ui.sock` | Unix socket between the native `mi` thin client and `mi ui` (`0600`; fallback `/tmp/mi-<uid>/ui.sock` or `data/ui.sock` under `MI_HOME`) |
| `cache/grammars/` | Bundled syntax grammars unpacked on first use |

### Override & developer environment variables

| Variable / option | Effect |
|---|---|
| `MI_DB` | Override SQLite database path (default `data/mi.db`) |
| `MI_DEBUG_RPC=1` | Log host RPC requests and non-delta driver events to `state/host.log` |
| `MI_STANDALONE=1` | Bypass the shared UI daemon (`mi ui`) and run TUI + bridge in the foreground |
| `MI_UI_SOCK` | Override the shared UI daemon Unix socket path |
| `MI_RUNTIME` | Override the `mi-runtime` binary path invoked by the native `mi` thin client |
| `MI_GRAMMARS` | Override the syntax grammar directory |
| `MI_DISABLE_FILEWATCHER=1` | Disable watching config, style, and plugin files |
| `MI_OMARCHY_THEME_DIR` | Override Omarchy theme directory |
| `MI_ZED_DB` | Override Zed workspace SQLite DB path for editor context (`prompt.editor`) |
| `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_SSE_PORT` | Override Claude Code config dir and IDE extension context port (`~/.claude/ide/*.lock`) |
| `debug.turnTokens` (`config.json`) | `true` or `"verbose"` — show per-turn token usage diagnostics in the transcript |

## These docs

```sh
bun run docs          # build into docs/dist
bun run docs:dev      # rebuild on change and serve on http://localhost:4321
```

Pages are Markdown in `docs/pages`. Theme colors are generated at build time from the TUI's own themes, so the site always matches the terminal.
