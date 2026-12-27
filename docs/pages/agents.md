---
title: Agents & Subagents
section: Use
order: 6
description: Define reusable agents once and run them as interactive main sessions or isolated cross-harness subagents, run ad-hoc subagents, or hand over the entire session.
---

# Agents & Subagents

In Mi, an **agent** is *who runs* (a reusable preset in `agents/<name>.md` with instructions, enforced permission rules, and optional harness/model/effort defaults), while a **subagent** is *how it runs* (an isolated child session delegated from a parent turn).

Every agent preset (`reviewer`, `scout`, `worker`, or your own) can run either way:

| | Main session (`/agents`, `mi --agent <name>`) | Subagent (`@<name> <task>`, `subagent` tool) |
|---|---|---|
| **Interaction** | Full multi-turn conversation with you | One delegated task; returns final reply to parent (permissions & questions still surface) |
| **Context** | Its own top-level session | Fresh isolated child session; keeps intermediate noise out of parent |
| **Lifetime** | Fixed at session start (no mid-session switching; `Shift+Tab` still toggles `plan` ↔ `build`) | Runs for one turn; stops/deletes with parent |
| **`worktree: true`** | Ignored (uses current directory; use `/worktree` when needed) | Creates an isolated Git worktree on a new branch |
| **Best for** | Interactive reviews, audits, or locked-down specialist sessions | Adversarial checks, noisy codebase/log scouting, parallel background work |

### How Modes, Skills, Agents, and Subagents fit together

| Concept | What it is | Scope & enforcement |
|---|---|---|
| **Mode** (`plan` \| `build`) | Workflow phase (`Shift+Tab` / `/plan`) | Live-toggleable anytime inside any session |
| **Skill** (`SKILL.md`) | Reusable procedure or checklist | Loaded mid-session with shared context & prompt cache; advisory only (no permission enforcement) |
| **Agent** (`agents/<name>.md`) | Specialist instructions + **enforced permission floor** + launch defaults | Fixed for a session's lifetime (main session or subagent) |
| **Subagent** | Execution topology (isolated child session) | Delegates a preset (`@name`) or an ad-hoc harness/model task |

### Delegating in a prompt

In any top-level session, mention an agent with `@<name>` to delegate it as a subagent, ask Mi to delegate ad-hoc to any harness/model, or hand over the entire session:

> `@reviewer` check my changes for regressions

> have Codex review this

> send `@worker` to add unit tests for the parser

> switch to Claude Code with opus and finish the refactor

`subagent` and `switch_harness` run without asking; creating a worktree checks `git.worktree`.

## Built-in presets

Run `/agents` (alias `/subagents`, `<leader>a`) to start a new main session with a preset, run `mi --agent <name>` from the CLI, or mention `@<name>` in a prompt to delegate it as a subagent:

| Preset | Default mode | Permissions / isolation | What it's for |
|---|---|---|---|
| `reviewer` | `plan` | Read-only (`edit` denied; only read-only `git` commands allowed) | Reviewing diffs, PRs, and code for bugs, edge cases, and security issues |
| `scout` | `plan` | Read-only (`edit` denied; read/search, read-only `git`, `rg`/`ls`/`find`/`wc`) | Exploring code paths or digesting large logs into concise summaries |
| `worker` | `build` | Own Git worktree on a new branch when run as a subagent (`worktree: true`) | Focused implementation tasks (tests, refactors, docs) |

## Writing, overriding, and disabling presets

| Location | Scope |
|---|---|
| Built-in (`reviewer`, `scout`, `worker`) | Available everywhere unless overridden or disabled |
| `~/.config/mi/agents/<name>.md` | User presets; override built-ins of the same name |
| `<project>/.mi/agents/<name>.md` | Project presets; override user presets and built-ins |

Override any default by creating a file with the same `name`, or disable a preset everywhere in `~/.config/mi/config.json` (`"subagents": { "worker": false }`).

Example (`~/.config/mi/agents/reviewer.md`):

```markdown
---
name: reviewer
description: Adversarial Codex reviewer for diffs and PRs
mode: plan
harness: codex
model: gpt-5.4
effort: high
permissions:
  edit: deny
  shell:
    "*": deny
    "git diff*": allow
    "git status*": allow
    "git log*": allow
    "git show*": allow
---
Review the diff thoroughly without editing files. List real bugs, edge cases,
and missing tests ordered by severity with file and line numbers.
```

### Frontmatter reference

| Field | Required | Effect |
|---|---|---|
| `name` | yes | Must match the filename (`reviewer` for `reviewer.md`); not `build` or `plan`. |
| `description` | yes | Shown in `/agents` and Mi's `subagent` tool schema. |
| `mode` | no | Initial workflow mode: `build` (default) or `plan`. |
| `harness` | no | Default harness ID (any built-in ID in [Harnesses](harnesses.md#supported-harnesses) or a custom ACP harness). Falls back to the session's/recent harness. |
| `model` | no | Default model ID on that harness. |
| `effort` | no | Reasoning effort (`low`, `medium`, `high`, `max`…). |
| `worktree` | no | `true` runs the preset in its own Git worktree on a new branch when delegated as a subagent (default `false`; ignored for main sessions). |
| `permissions` | no | Extra Mi [permission rules](permissions.md) (same action-map format as `config.json`; can only tighten the session policy, never loosen user `deny` or `ask` rules). |

The Markdown body is the agent's instructions (passed natively per harness—no symlinks or vendor agent files written).

## Isolated worktrees

When delegated as a subagent with `worktree: true` (including `@worker`), Mi creates a new Git worktree branched from your session's current commit (commit first if it needs uncommitted changes). When the subagent finishes, Mi returns the branch name, its commits, and any leftover uncommitted files—nothing is merged automatically. Worktrees clean up per [`worktrees.cleanup`](configuration.md#worktrees).

## The `subagent` and `switch_harness` tools

- **`subagent(agent?, harness?, model?, effort?, prompt, description?, worktree?)`** — runs a preset or ad-hoc subagent in an isolated child session and returns its final reply. Its permission prompts and questions surface in the parent session; interrupting or deleting the parent stops/deletes its subagents. Subagents cannot spawn subagents.
- **`switch_harness(harness, model?, prompt?)`** — hands the whole session to another harness when the turn ends, passing a `<mi-handoff>` summary (see [Sessions](sessions.md#switch-harness-mid-session)).

## Following & managing subagents

Both Mi's `subagent` sessions and mirrored harness-native subagents appear in the same controls:

- Click a subagent in the transcript or in the sidebar's **Subagents** panel to open its live transcript.
- Press <kbd>↓</kbd> with an empty prompt to open the inline [subagent picker](interface.md#subagent-composer-picker) (<kbd>enter</kbd> open, <kbd>ctrl+d</kbd> interrupt, <kbd>ctrl+a</kbd> toggle inactive; <kbd>↑</kbd> inside a subagent returns to its parent).
- Enable `attention.sound` or `attention.notifications` for `subagent_done` alerts.

## Disabling subagents

Set `"subagents": false` in `~/.config/mi/config.json` to disable Mi's `subagent` delegation tool (agent presets stay available for main sessions via `/agents` and `mi --agent <name>`; Mi's other built-in tools stay enabled; harnesses keep their own native subagents). To disable individual presets everywhere, map them to `false`: `"subagents": { "worker": false }`. To disable all of Mi's built-in MCP tools at once (or toggle `switch_harness`, `session_read`, `worktree`, or `sudo` individually), use [`builtinTools`](configuration.md#harnesses-modes-subagents).
