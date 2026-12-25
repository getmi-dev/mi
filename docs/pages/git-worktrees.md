---
title: Git & worktrees
section: Use
order: 5
description: Worktree management, isolated subagent branches, safe auto-cleanup, unified Git and GitHub PR tools, and footer PR indicators across every harness.
---

# Git & worktrees

Every harness has different habits for commits, branches, pull requests, and worktrees. Mi replaces that variance with one built-in Git and worktree layer—run directly by Mi with `git` and `gh`, governed by your [permission rules](permissions.md), and available identically across every harness.

## Worktrees

Git worktrees let you run parallel sessions or background agents on separate branches without colliding with your main checkout.

### Interactive worktree manager (`/worktrees`)

Run `/worktrees` (or `worktrees.open` in the command palette) to manage workspaces for the current repository. The list shows your main checkout, linked Git worktrees, and recently visited subdirectories:

| Key | Action |
|---|---|
| <kbd>enter</kbd> | Switch to or open the selected worktree / directory |
| <kbd>ctrl+m</kbd> | Move the current session into the selected worktree |
| <kbd>ctrl+a</kbd> | Create a new worktree (press <kbd>tab</kbd> in the name dialog for a random slug) |
| <kbd>ctrl+d</kbd> *(twice)* | Delete a linked worktree |
| <kbd>ctrl+r</kbd> | Refresh the list |

- **Dirty-worktree protection:** if a worktree you delete has uncommitted changes, Mi stops and opens a file-changes summary (showing modified, added, and deleted files with `+/-` line counts) before letting you confirm a force delete.
- **Quick directory switching:** use `/cd <dir>` (supports `~`, relative paths, and autocomplete) to move a session to another directory at any time.

### Agent & subagent worktrees

You can also ask for worktrees in plain language:

- **Move this session to a worktree:** tell the agent *"do this in a new worktree"*. It calls Mi's `worktree` tool, which creates a tracked worktree under `worktrees.location` with `worktrees.branchPrefix` (default `mi/`) and moves the session into it when the turn ends.
- **Isolated subagent worktrees:** run [`@worker`](agents.md#built-in-presets) or ask for a subagent *"in its own worktree"*. Mi runs the subagent in an isolated worktree, commits any remaining edits on its branch without merging, and returns the branch name so you can review it in [`/diff`](diffs-media.md#diff-viewer) or merge it yourself. See [Agents & Subagents](agents.md#isolated-worktrees).

### Safe automatic & manual cleanup

Mi tracks the worktrees *it* created and **never** removes your main checkout or worktrees you created manually.

- Cleanup runs automatically when the background host starts and whenever `/worktrees` opens: merged branches (including rebases and one-commit squashes) are cleaned up by default while dirty, unpushed, or active worktrees are protected. See [`worktrees`](configuration.md#worktrees) in `config.json` for `location`, `branchPrefix`, `cleanup`, and `keepDirty`.
- **Manual cleanup row:** when removable worktrees exist (including merged worktrees when `cleanup` is `"never"`), `/worktrees` shows a **Clean up** row that previews exactly which worktrees and branches will be removed—and which ones are kept because they are dirty, unpushed, or busy—before you confirm.

---

## Direct Git commands (`/commit` and `/pr`)

Run `/commit` or `/pr` when you want Mi to handle Git directly with **no agent turn**:

- **`/commit`:** stages all changes, blocks secret-like files (`.env`, `*.pem`, `*.key`, credentials) from accidental commits, drafts a commit message in a hidden read-only writer turn, and opens an editable dialog before committing.
- **`/pr`:** drafts a PR title (first line) and body from the branch's commits—following your repo's PR template, `CONTRIBUTING.md`, `AGENTS.md`, or `CLAUDE.md`—lets you edit the draft, then pushes the branch and opens the pull request with `gh`.

## Agent Git & GitHub tools

When you want selective staging, draft PRs, or review-comment handling, just ask in plain words (*"commit only the parser changes"*, *"open a draft PR against develop"*, *"address the review comments"*). Every harness gets Mi's six Git tools:

| Tool | Permission action | Does |
|---|---|---|
| `commit` | `git.commit` | Stages specified or all files (refusing secret-like files unless explicitly listed), drafts message, commits |
| `branch` | *(auto)* | Creates a new branch in the repository's style and switches to it, keeping uncommitted changes |
| `worktree` | `git.worktree` | Creates a tracked worktree on a new branch and moves the session into it on turn end |
| `pull_request` | `git.push`, `pr.create` | Pushes the branch and opens a PR via `gh` |
| `pr_comments` | *(read-only)* | Fetches unresolved GitHub review threads wrapped in untrusted-data guards |
| `pr_reply` | `pr.comment` | Drafts and posts replies to GitHub review threads |

## Footer PR indicator & configuration

Mi auto-detects GitHub repositories locally from your Git remotes (`github.com` and hosts in `GH_HOST` or `gh`'s `hosts.yml`), so PR tools, `/pr`, and the live PR indicator work with zero configuration. Whenever the current branch has an open GitHub pull request, Mi displays `#123` next to the branch name in the sidebar and prompt footers—click it to open the PR in your browser. It refreshes automatically on branch changes, turn completion, and `/pr`.

- **Drafting model:** Set top-level [`writer`](configuration.md#writer) (e.g. `"claude/haiku"`) in `config.json` to draft commits, branch names, PR descriptions, and review replies in a hidden read-only turn without cluttering the session transcript.
- **GitHub forge override:** Set [`git.forge`](configuration.md#git) to `"github"` for custom Enterprise hosts not in `gh`'s `hosts.yml`, or `"off"` to disable PR tools, `/pr`, and the footer indicator.
