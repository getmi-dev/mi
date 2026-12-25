---
title: Examples
section: Start
order: 3
description: Combined multi-feature workflows across harnesses, subagents, worktrees, diff review, sandboxes, secrets, and local mining.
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

## 2. Parallel `@worker` in a worktree → inline `/diff` review → `/pr`

Offload a bounded task without touching your current checkout, review it line by line, and open a PR cleanly:

1. Delegate to `@worker` (runs in its own tracked Git worktree on a `mi/` branch and commits its work without merging):
   ```text
   @worker add pagination tests for src/api/list.ts and run the test suite
   ```
2. Open `/worktrees` (<kbd>enter</kbd>) to inspect the branch, then press `/diff` (`d` → **All**, `c` or click lines to add review comments, `S` to send all comments back to the agent in one turn).
3. Run `/pr` to draft the PR title and body with [`writer`](configuration.md#writer), edit if needed, and push via `gh`. Once merged, Mi cleans up the worktree automatically.

See [Git & worktrees](git-worktrees.md) and [Diffs & media](diffs-media.md#diff-viewer).

## 3. Hands-off `full-access` inside an OS sandbox with a deny floor

Auto-approve everyday workspace commands while keeping an OS sandbox on (Claude Code, Codex, Muse Code), blocking secret files, and requiring confirmation before pushes or deploys:

1. In `~/.config/mi/config.json`, keep `"mode": "full-access"` and set `"sandbox": { "mode": "workspace-write", "network": false }` so the OS sandbox stays active even without approval prompts (see [Sandbox](permissions.md#sandbox)).
2. Add user-level `deny` rules for sensitive paths (`secrets/*`) and `ask` rules for `git.push` or sensitive skills — user `deny` rules act as a hard floor that neither `.mi/permissions.json` nor subagent presets can loosen (see [Permission recipes](permissions.md#recipes)).
3. For a one-off careful audit, override from the shell with `mi --mode ask --prompt "audit src/auth"`.

## 4. Authenticated API calls & scripts without leaking credentials

Let an agent hit staging APIs or run authenticated smoke tests while keeping tokens out of chat, transcripts, and logs:

1. Ask the agent to verify a staging endpoint using your `STAGING_TOKEN` secret—or add it ahead of time with `/secrets` → `a` (set TTL to `once` or `1h`).
2. The agent calls `secrets_request` (if missing) and executes via `secrets_http` or `secrets_exec`.
3. Even if the command or server echoes the token, Mi scrubs raw, URL-encoded, base64, and JSON-escaped forms before the model sees the output.

Pair with scoped `secrets.http` / `secrets.exec` rules in `config.json` — see [Secrets permissions](secrets.md#permissions).

## 5. Custom layout preset that adapts to terminal multiplexers

Save a reusable preset in `~/.config/mi/presets/<name>.toml` (inheriting from a built-in preset like `claude` with compact density, ASCII borders, and custom icons) and select it in `~/.config/mi/style.toml` for live hot-reload.

In standalone terminals, `tabs.mode` and `sidebar.inspector` default to `"auto"` and show automatically; inside Herdr, Rex, or cmux, both hide automatically so the multiplexer owns panes and chrome (set `tabs.mode: "on"` or `sidebar.inspector: "show"` in `config.json` to keep either visible). See [Custom presets](styling.md#custom-presets) and [Configuration](configuration.md#tabs).

## 6. Weekly hygiene loop: `/stats` + `mi improve --pr`

Turn repeated friction and human PR feedback into lasting repo improvements:

1. Run `mi stats --period 7d --format md` to review spend, cache rates, undo rates, and friction.
2. Run `mi improve --period 30d --pr` (add `--ai` for LLM synthesis) or open `/improve` inside Mi to refine findings with `w` and apply updates directly to `AGENTS.md`, `.mi/permissions.json`, skills, or subagent presets.

See [`mi stats`](cli.md#mi-stats) and [`mi improve`](cli.md#mi-improve).
