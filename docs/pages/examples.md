---
title: Examples
section: Start
order: 3
description: Combined multi-feature workflows across harnesses, subagents, worktrees, sandboxes, shared skills, and custom presets.
---

# Examples

End-to-end workflows that combine Mi's features across harnesses.

## 1. Plan on one harness, implement on another, audit with `@reviewer`

Use your favorite reasoning model to plan, hand off cleanly for implementation, and get a read-only second opinion before committing:

1. Press <kbd>shift+tab</kbd> to enter enforced `plan` mode and refine the design with Claude Opus.
2. Press <kbd>shift+tab</kbd> back to `build` and hand the session over—either pick a Codex model in `/models` or write:
   ```text
   switch to codex and implement the plan
   ```
   Mi passes a `<mi-handoff>` summary of the conversation without inflating the prompt.
3. Ask the built-in read-only preset to audit the result:
   ```text
   @reviewer check the uncommitted diff for real bugs and edge cases only
   ```

See [Sessions](sessions.md#switch-harness-mid-session) and [Agents & Subagents](agents.md#built-in-presets).

## 2. Parallel `@worker` in a worktree → open a PR

Offload a bounded task without touching your current checkout and open a PR cleanly:

1. Delegate to `@worker` (runs in its own tracked Git worktree on a `mi/` branch and commits its work without merging):
   ```text
   @worker add pagination tests for src/api/list.ts and run the test suite
   ```
2. Open `/worktrees` to inspect the worktree branch and its dirty/merged status (or inspect the branch directly in your editor or git viewer).
3. Ask the agent to push and open the PR via `gh` or `glab` (or invoke your own shared PR skill synced via `mi skills`). Once merged, Mi cleans up the worktree automatically.

See [Git & worktrees](git-worktrees.md).

## 3. Hands-off `full-access` inside an OS sandbox with a deny floor

Auto-approve everyday workspace commands while keeping an OS sandbox on (Claude Code, Codex, Copilot), blocking secret files, and requiring confirmation before pushes or deploys:

1. In `~/.config/mi/config.json`, keep `"mode": "full-access"` and set `"sandbox": { "mode": "workspace-write", "network": false }` so the OS sandbox stays active even without approval prompts (see [Sandbox](permissions.md#sandbox)).
2. Add user-level `deny` rules for sensitive paths (`secrets/*`) and `ask` rules for `shell` (`git push*`) or sensitive skills — user `deny` rules act as a hard floor that neither `.mi/permissions.json` nor subagent presets can loosen (see [Permission recipes](permissions.md#recipes)).
3. For a one-off careful audit, override from the shell with `mi --mode ask --prompt "audit src/auth"`.

## 4. Sync shared skills & global `AGENTS.md` across every harness

Maintain one library of skills and developer instructions across Claude Code, Codex, Antigravity, OpenCode, and other harnesses without duplicate copies:

1. Pull existing harness-local skills into `~/.agents/skills` with `mi skills adopt claude` (or place `<name>/SKILL.md` directories there directly), then run `mi skills sync` (or `/skills` → <kbd>tab</kbd>).
2. Keep one shared `~/.config/mi/AGENTS.md` (plus optional `AGENTS.<harness>.md` sidecars) and sync with `mi instructions sync` (or `/instructions`).
3. Toggle individual shared skills on or off across every harness anytime with `mi skills toggle <name>` or `/skills manage`.

See [`mi skills`](cli.md#mi-skills) and [`mi instructions`](cli.md#mi-instructions).

## 5. Custom layout preset that adapts to terminal multiplexers

Save a reusable preset in `~/.config/mi/presets/<name>.toml` (inheriting from a built-in preset like `claude` with compact density, ASCII borders, and custom icons) and select it in `~/.config/mi/style.toml` for live hot-reload.

In standalone terminals, `sidebar.inspector` defaults to `"auto"` (one-line top status bar) and hides automatically inside Herdr, Rex, or cmux so the multiplexer owns panes and chrome (set `sidebar.inspector` to `"top"`, `"bottom"`, or `"off"` in `config.json` to place or hide it explicitly). See [Custom presets](styling.md#custom-presets) and [Configuration](configuration.md#session-status-bar-view).
