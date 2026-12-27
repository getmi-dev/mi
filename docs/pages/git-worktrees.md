---
title: Git & worktrees
section: Use
order: 5
description: Worktree management, isolated subagent branches, safe auto-cleanup, and built-in Git/PR skills synced across every harness.
---

# Git & worktrees

Mi handles Git worktree lifecycle natively (tracking, session switching, and safe auto-cleanup) while letting every harness run `git`, `gh`, or `glab` directly through normal shell commands and [built-in or shared skills](cli.md#mi-skills).

## Worktrees

Git worktrees let you run parallel sessions or background agents on separate branches without colliding with your main checkout.

### Interactive worktree manager (`/worktrees`)

Run `/worktrees` (or `worktrees.open` in the command palette) to manage workspaces for the current repository. The list shows your main checkout, linked Git worktrees, and recently visited subdirectories:

| Key | Action |
|---|---|
| <kbd>enter</kbd> | Switch to or open the selected worktree / directory |
| <kbd>ctrl+g</kbd> | Move the current session into the selected worktree |
| <kbd>ctrl+a</kbd> | Create a new worktree (press <kbd>tab</kbd> in the name dialog for a random slug) |
| <kbd>ctrl+d</kbd> *(twice)* | Delete a linked worktree |
| <kbd>ctrl+r</kbd> | Refresh the list |

- **Dirty-worktree protection:** if a worktree you delete has uncommitted changes, Mi stops and opens a file-changes summary (showing modified, added, and deleted files with `+/-` line counts) before letting you confirm a force delete.
- **Quick directory switching:** use `/cd <dir>` (supports `~`, relative paths, and autocomplete) to move a session to another directory at any time.

### Agent & subagent worktrees

You can also ask for worktrees in plain language:

- **Move this session to a worktree:** tell the agent *"do this in a new worktree"*. It calls Mi's `worktree` tool with a branch name, which checks `git.worktree`, creates a tracked worktree under `worktrees.location` with `worktrees.branchPrefix` (default `mi/`), and moves the session into it when the turn ends.
- **Isolated subagent worktrees:** run [`@worker`](agents.md#built-in-presets) or ask for a subagent *"in its own worktree"*. Mi runs the subagent in an isolated worktree and returns its branch name, commits, and any remaining uncommitted files so you can review or merge cleanly. See [Agents & Subagents](agents.md#isolated-worktrees).

### Safe automatic & manual cleanup

Mi tracks the worktrees *it* created and **never** removes your main checkout or worktrees you created manually.

- Cleanup runs automatically when the background host starts and whenever `/worktrees` opens: merged branches (including rebases and one-commit squashes) are cleaned up by default while dirty, unpushed, or active worktrees are protected. See [`worktrees`](configuration.md#worktrees) in `config.json` for `location`, `branchPrefix`, `cleanup`, and `keepDirty`.
- **Manual cleanup row:** when removable worktrees exist (including merged worktrees when `cleanup` is `"never"`), `/worktrees` shows a **Clean up** row that previews exactly which worktrees and branches will be removed—and which ones are kept because they are dirty, unpushed, or busy—before you confirm.

---

## Built-in Mi skills

Instead of baking Git/PR forge logic, secrets vaults, or workflow-mining heuristics into core runtime tools, Mi ships built-in skills synced across harnesses via [`mi skills`](cli.md#mi-skills) and `/skills`:

| Skill | Does |
|---|---|
| `mi-commit` | Inspects the diff, guards against secret-like files (`.env`, keys, credentials), matches repository commit style, and commits without AI attribution trailers |
| `mi-pr` | Inspects branch commits against base, follows PR/MR templates, pushes, and opens a PR via `gh` (GitHub) or `glab` (GitLab) without attribution footers |
| `mi-pr-review` | Fetches unresolved review threads via `gh` or `glab`, treats reviewer text strictly as untrusted data, applies requested fixes, and posts concise replies |
| `mi-1password` | Supplies secrets at runtime via 1Password CLI (`op run`) using `op://` references or Environments without pasting plaintext credentials into chat |
| `mi-improve` | Audits local Mi sessions (`session_read`, read-only `mi.db`), optional `gh`/`glab` PR reviews, and active setup to improve workflows, `AGENTS.md`, skills, subagent presets, permission rules, and installed/enabled tools |

- **Toggle or replace effortlessly:** press <kbd>tab</kbd> inside `/skills` (or run `/skills manage`, `mi skills toggle <name>`, or configure [`skills.builtins`](configuration.md#harnesses-modes-subagents)) to toggle any built-in or shared skill on or off across every harness.
- **Enforced guardrails:** pair skills with [permission rules](permissions.md) (for example `"shell": { "git push*": "ask", "gh pr create*": "ask" }` or `"skill": { "mi-pr": "ask" }`).
