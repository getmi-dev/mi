---
title: Git & worktrees
section: Use
order: 5
description: Isolated subagent worktrees, safe automatic cleanup, worktree inspection, and shared Git/PR skills synced across every harness.
---

# Git & worktrees

Mi handles isolated subagent Git worktrees natively (creation, tracking, inspection, and safe auto-cleanup) while letting every harness run `git`, `gh`, or `glab` directly through normal shell commands and [shared skills](cli.md#mi-skills).

## Worktrees

Git worktrees let background subagents work on separate branches without colliding with your main checkout.

### Isolated subagent worktrees

Run [`@worker`](agents.md#built-in-presets) or ask for a subagent *"in its own worktree"* (`subagent(..., worktree: true)`). Mi checks `git.worktree`, creates a tracked worktree under `worktrees.location` with `worktrees.branchPrefix` (default `mi/`), runs the subagent in isolation from your current commit, and returns its branch name, commits, and any remaining uncommitted files so you can review or merge cleanly. See [Agents & Subagents](agents.md#isolated-worktrees).

### Inspecting & cleaning up worktrees (`/worktrees`)

Run `/worktrees` (alias `/worktree`, or `worktrees.open` in the command palette) to inspect and clean up leftover linked worktrees for the current repository. Each row shows the branch, path, and live status (`active`, `dirty`, `unpushed`, `merged`, or `clean`):

| Key | Action |
|---|---|
| <kbd>enter</kbd> | Run bulk **Clean up** (when the **Clean up** row is selected) |
| <kbd>ctrl+d</kbd> *(twice)* | Delete the selected linked worktree |
| <kbd>ctrl+r</kbd> | Refresh the list |

- **Dirty-worktree protection:** if a worktree you delete has uncommitted changes, Mi stops and opens a file-changes summary (showing modified, added, and deleted files with `+/-` line counts) before letting you confirm a force delete.

### Safe automatic & manual cleanup

Mi tracks the worktrees *it* created and **never** removes your main checkout or worktrees you created manually.

- Cleanup runs automatically when the background host starts and whenever `/worktrees` opens: merged branches (including rebases and one-commit squashes) are cleaned up by default while dirty, unpushed, or active worktrees are protected. See [`worktrees`](configuration.md#worktrees) in `config.json` for `location`, `branchPrefix`, `cleanup`, and `keepDirty`.
- **Manual cleanup row:** when removable worktrees exist (including merged worktrees when `cleanup` is `"never"`), `/worktrees` shows a **Clean up** row that previews exactly which worktrees and branches will be removed—and which ones are kept because they are dirty, unpushed, or busy—before you confirm.

---

## Shared Git & PR skills

Instead of baking opinionated Git/PR forge logic into core runtime tools, Mi lets you keep your own commit, PR, and review skills in `~/.agents/skills` and sync them across every installed harness via [`mi skills`](cli.md#mi-skills) and `/skills`:

- **One source of truth:** store `<name>/SKILL.md` in `~/.agents/skills` (or adopt existing harness-local skills with `mi skills adopt <harness>`), then run `mi skills sync` so every harness sees the same skills without duplicate copies.
- **Toggle effortlessly:** press <kbd>tab</kbd> inside `/skills` (or run `/skills manage` or `mi skills toggle <name>`) to toggle any shared skill on or off across every harness.
- **Enforced guardrails:** pair skills with [permission rules](permissions.md) (for example `"shell": { "git push*": "ask", "gh pr create*": "ask" }` or `"skill": { "pull-request": "ask" }`).
