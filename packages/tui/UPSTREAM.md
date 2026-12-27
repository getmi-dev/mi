# Upstream

`@mi-code/tui` is a fork of OpenCode's TUI (`packages/tui`), MIT licensed (see `LICENSE`).

- Repository: https://github.com/anomalyco/opencode
- Version: 2.5.1
- Commit: `b8c9dafa77fadf69307244ac8c0f887a4558b43b`

The TUI stays an OpenCode client. It talks to the Mi bridge through OpenCode's HTTP API and event stream, using
the published `@opencode/{client,plugin,schema,theme,util}@2.5.1` packages. Keep the diff small; every change below is
marked `Mi:` in a comment where it is not a plain deletion.

## Removed

- Inline mode: `src/mini/`, `test/mini/`, the `./mini` and `./mini/tool` exports.
- Storybook: `src/feature-plugins/system/storybook/`, `OPENCODE_STORY`.
- Simulation driver: `OPENCODE_DRIVE` in `app.tsx`, `test/simulation/`. `src/simulation/semantics.ts` stays with a
  local type, so the `@opencode/simulation` dependency is gone.
- Devtools: `src/devtools/`, `component/devtools-bar.tsx`, the "Developer tools" setting.
- OpenCode account and integration sign-in: `component/dialog-integration.tsx`. The model dialog's "connect" action is
  gone; `provider.connect` opens the Harnesses dialog instead (see Added).
- OpenCode Go upsell: `dialog-go-upsell.tsx`, `go-upsell-art.ts`, the offer in `routes/session/index.tsx` (restoring
  the prompt after a usage limit stays).
- Pairing (`dialog-pair.tsx`, `server.pair`), updates (`dialog-update.tsx`, `context/update-notification.tsx`,
  `opencode.update`, the `updater` input, the home update banner), the v1 migration overlay.
- MCP management: `dialog-mcp.tsx`, `feature-plugins/sidebar/mcp.tsx`, `context/client-mcp.tsx` and its experiment,
  the `mcp.list` command, the MCP failure toasts.
- Plugin manager dialog: `feature-plugins/system/plugins.tsx` (`plugins.list`). TUI plugin loading stays.
- LaTeX and Mermaid Markdown plugins (`@opencode/latex`, `@opencode/merman`, which are not on npm).
- Features Mi's core host has no counterpart for (the bridge does not serve them):
  - `/btw` (`feature-plugins/prompt/btw.tsx`), the goal pill and dialog (`feature-plugins/prompt/goal.tsx`,
    `/api/rpc/opencode.goal`), and upstream's stats plugin (`feature-plugins/system/stats.tsx`, `stats-data.ts`).
  - Background tools and jobs: the `session.background` command (ctrl+b) and its "move running work to the
    background" hint, the scripts and shell composer tabs (`routes/session/composer/{scripts,shell}-tab.tsx`,
    `component/dialog-shell-output.tsx`), `ownedJobs`, `scriptLabel`, `util/delayed-presence.ts`, and the job sync.
    The composer keeps the subagents (`session.child.first`, `down`) tab.
  - Persistent terminal panes: `context/session-terminals.tsx`, `component/terminal-pane.tsx`,
    `routes/session/composer/terminals-tab.tsx`, `persistentPty` client wiring in `context/client.tsx`, and the
    `/terminal` / `terminal.{toggle,select,close}` commands (`packages/bridge` reports `persistentPty: false`).
  - `/open` and multi-project switching (`component/dialog-open.tsx`), upstream `/reload` (`location.reload`;
    replaced by Mi's `app.reload` via `TuiInput.reload`), `/restart` (`service.restart`), `/status`
    (`component/dialog-status.tsx`, which only listed MCP servers; its `<leader>s` now opens the mode dialog).
  - Session environment calls (`session.environment` in `app.tsx` and on session create in the prompt).
  - Release highlights (`component/dialog-highlights.tsx`, `util/highlights.ts`, the command and the setting).
  - OpenCode Go and Console: the free-limit notice and Go prompt restore in `routes/session/index.tsx`, the Go
    section and Console wording of `/usage`, `goLimitName`/`goLimitLink`.
  - Integrations in the model picker: `component/dialog-model-free.tsx`, `openAfterSignIn`, the "connect
    integration" action and the integration filter of `DialogModel`.
  - OpenCode references (`/api/reference`) in `@` autocomplete.
  - The MCP and failed-plugin entries of the home footer; plugin failure toasts show the error instead of offering
    the plugin manager.
- Legacy v1 config (`src/config/v1/`, the `./config/v1` and `./config/v1/keybind` exports), unused keybind definitions
  in `src/config/keybind.ts` for removed commands, and unread config schema fields (`attention.soundPack`,
  `debug.devtools`, `debug.timing`).
- Graduated feature flags `useNewDesigns()` and `useRichMedia()` (`src/config/flag.ts`), inlining their enabled branches
  and dropping legacy fallbacks (`legacyFooter`, `LegacyDialogExportOptions`, `SessionImages`).
- Built-in `/diff` review viewer (`feature-plugins/system/diff-viewer*`, `diff.*` keybinds, `diffs.{source,tree,single,fullscreen}` config/settings, and `PatchDiff` review/virtualization plumbing; inline transcript and permission diffs in `component/patch-diff.tsx` stay).
- Built-in attention audio player, bundled MP3 assets, and desktop notification plugin (`attention.ts`, `attention-sounds.*`, `audio.ts`, `audio.d.ts`, `audio/*.mp3`, `context/attention.tsx`, `feature-plugins/system/notifications.ts`, `#attention-sounds` import map, and `attention.*` config/settings); OSC 7501 status reporting (`context/program-status.ts`) stays for terminal/multiplexer alerts.
- Tests for all of the above.

Kept on purpose, although they are OpenCode-specific: rich media (`component/media/*`, `context/media.tsx`), because the
transcript, prompt and session route use it throughout; usage limits (`/usage`, the sidebar limit and the prompt's
"$x left", fed by the bridge's `/api/experimental/usage/limits`); the client-side "auto accept" permission setting;
the `opencode` theme names; `OPENCODE_*` environment variables.

## Changed

- `package.json`: renamed to `@mi-code/tui`, `workspace:*` replaced by exact `@opencode/*@2.5.1`, dropped
  `@opencode/core`, `@opencode/ui`, `@opencode/simulation`, `@opencode/latex`, `@opencode/merman`; added `dev:fixture`.
  `tsconfig.json` has no project reference to `../core`.
- `@opencode/core` helper vendored: `src/util/slug.ts` (from `core/src/util/slug.ts`).
- Syntax grammars load from disk, never from the network: `routes/session/index.tsx` registers
  `localParsers(parsers.parsers)` (`util/grammars.ts`), which maps the URLs in `parsers-config.ts` to the files
  `scripts/grammars.ts` fetched and drops parsers without them. `parsers-config.ts` is unchanged; re-pin with
  `bun scripts/grammars.ts --update` after merging upstream changes to it.
- `app.tsx`: `TuiInput.server.fetch` injects the fetch used for every request and the event stream (the bridge runs
  in-process). Defaults to `noTimeoutFetch`.
- Branding: `logo.ts` (the Mi icon from `style/icon.ts`), terminal titles, crash screen and its issue link, epilogue
  (`mi -s`), sidebar onboarding copy, permission prompt, docs link, `.opencode` project directories are
  `.mi` (`util/config-directories.ts`,
  `plugin/discovery.ts`). Global directories come from the caller's `Global.Service`.
- Root workspace: catalog versions pinned as upstream, `overrides` for OpenTUI, Effect and Solid, the
  `solid-js@1.9.17` patch in `/patches`.

- Usage limits are harness plan limits (`util/usage-limits.ts`, `component/usage.tsx`): budgets are keyed by harness
  provider ID, and a budget covering all models applies to the harness named by its `id` or its `models`, with no
  OpenCode Console gating or free-model exception. Without a model price, the share left of the limit sets the
  low/out level. `/usage` lists only the current model's harness. Budgets the bridge marks `unit: "percent"` read as
  "N% left", and a `label`ed budget is one plan window ("Codex · Weekly"): a row of its own in `/usage` and a line in
  the sidebar Limit section (`harnessBudget`, `formatLeft`, `formatUsed`).
- Providers are harnesses: the model picker's empty state names the harnesses, `hasConnectedProvider` counts
  `opencode` (Mi's OpenCode harness) like any provider, the prompt reads `Build · Model · Harness`
  (`component/prompt/metadata.tsx`), and "Connect a provider" reads "No harness ready".
- A running shell tool shows `metadata.output`, the output so far the bridge streams (`Shell` in
  `routes/session/index.tsx`).

## Added

- `/sessions` lists each harness's own sessions that Mi doesn't have yet below Mi's, under the harness's name
  (`util/native-sessions.ts`, the bridge's `mi.native` RPC); selecting one imports it and opens it.
- `dev/fixture.ts` (`bun run dev:fixture`): the TUI against a fake in-process client built on `test/fixture/tui-client.ts`.
- Permission mode: `util/permission-mode.ts`, `component/dialog-permission-mode.tsx`, `local.permissionMode` in
  `context/local.tsx`, the `mode.switch` command (`/mode`, `<leader>s`) and
  the mode after the model in the prompt. An open session's mode is `SessionInfo.metadata.permissionMode`, changed
  with `PATCH /api/session/:id` `{ metadata: { permissionMode } }`; a mode picked before the session exists goes
  into the create request's `metadata`. Sessions reporting a legacy `runtimeMode` read as the mode it stands for.
- Permission rules: `permissions` in the `config.json` schema (`config/index.tsx`), read by the bridge. "Always allow"
  reads "for this session" (`util/permission.ts`), and a tool call whose `metadata.permission.effect` is `deny` shows
  as denied (`routes/session/index.tsx` `InlineTool`).
- Harnesses dialog: `component/dialog-harness.tsx` and `util/harness.ts`. The `provider.connect` command (`/harnesses`,
  `/login`, `/connect`) lists harnesses with their status, checks idle harnesses, and shows CLI sign-in instructions.
  The model picker checks idle harnesses with no loaded models and shows "Checking…". Calls go through OpenCode's
  generic RPC route (`client.api.rpc.call`, RPC ID `mi.harness`); check updates arrive as `rpc.mi.harness.updated`.
- Slash commands: `util/slash-commands.ts` (the catalog and overrides) and `component/prompt/slash.ts` build the
  prompt's commands for the current harness. The autocomplete and the prompt's submit resolve `/name` through it,
  so a harness command Mi covers is hidden, a renamed one is sent under its own name, and a typed Mi command runs.
  `commands` in the `config.json` schema; fallback commands `status.show` (`/status`, `app.tsx`),
  `mode.plan` (`/plan`, `app.tsx`) and `session.context` (`/context`, `routes/session/index.tsx`). `/effort` has
  no slash command for a model without reasoning effort levels.

- Styling (`src/style/`, tests in `test/style/`): `style.toml` and Omarchy colors. `schema.ts` (options, defaults,
  presets, validation, the starter file), `toml.ts` (line lookup, in-place edits), `palette.ts` (Omarchy `colors.toml`
  resolution and the v1 theme made from it), `load.ts` (reads and watches `style.toml`, `themes/*.toml` and Omarchy's
  theme directory), `context.tsx` (`StyleProvider`, `useStyle`, `StyleIssueToast`),
  `colors.ts` (`[colors]` overrides over any theme), `border.ts`, `icons.ts`, `icon.ts` (the Mi icon, the default
  splash, checked against `assets/icon/mi.svg`), `figlet.ts` (built-in block wordmark font). `run()` mounts it only with `TuiInput.style` (the CLI and the fixture),
  so upstream tests keep configuring themes through `MemoryStyleProvider`. Small `Mi:` edits thread it into:
  - `context/theme.tsx`: theme name and mode come from `ThemeSettings` (style.toml with a `StyleProvider`, else
    local signals), palette themes are registered, tokens go through `overlayTheme`, `palette()`/`styleColors()` are
    exposed, `set(name, persist)` previews without saving. `theme/index.ts`: `setStyleThemes`, a priority layer.
  - `component/dialog-theme-list.tsx` (previews don't persist), `component/logo.tsx` (rewritten: icon, block wordmark, art
    file, gradients), `routes/home.tsx` (show, tagline, align), `component/prompt/index.tsx`
    (border, padding, focus color, placeholder, footer items, status), `component/prompt/metadata.tsx` (ordered
    items and separator), `feature-plugins/prompt/footer.tsx` (usage and hints items), `ui/dialog.tsx` (frame,
    padding), `ui/toast.tsx` (frame), `routes/session/sidebar.tsx` and `component/session-frame.tsx` (width, frame),
    `routes/session/index.tsx` (transcript padding, message spacing, user message style, tool block and diff
    borders, tool icons and color, tool output default, reasoning default, assistant label, timestamps),
    `routes/session/message-parts.tsx` (reasoning color), `routes/session/permission.tsx` and `form.tsx` (prompt
    frame, permission icon), `component/spinner.tsx` (spinner style), `component/todo-item.tsx` (markers),
    `app.tsx` (`StyleProvider`, `StyleIssueToast`, `TuiInput.style`).
  - `dev/fixture.ts`: `MI_HOME` keeps its config dir, `MI_FIXTURE_CONFIG` takes `config.json` JSON.

## Merging upstream

1. Check out the new upstream commit next to this repo and diff its `packages/tui` against the commit above:
   `git diff b8c9dafa..<new> -- packages/tui`.
2. Apply that diff here (`git apply --3way --directory=packages/tui -p3`, or patch by hand). Drop hunks for removed
   files, and re-apply `Mi:` changes on conflicts.
3. Bump `@opencode/*` to the matching npm version, and the catalog, `overrides` and patches in the root `package.json`
   to upstream's. Run `bun install`.
4. Run `bun run typecheck`, `bun run test` and `bun run dev:fixture`, then update the commit and version above.
