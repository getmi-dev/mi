---
title: Permissions
section: Use
order: 7
description: One set of permission rules, OS sandbox settings, and scoped sudo for every harness, with a user deny floor and project overrides.
---

# Permissions

One set of rules decides what every harness may run.

## Rules

Global rules go in `~/.config/mi/config.json`, mapping each action to an effect (`allow`, `ask`, `deny`) or a map of resource patterns:

```json
{
  "permissions": {
    "read": {
      "*.env": "deny",
      "*.env.*": "deny",
      "*.env.example": "allow"
    },
    "edit": {
      "*.env": "deny",
      "*.env.*": "deny"
    },
    "shell": {
      "rm *": "deny",
      "git push*": "ask"
    }
  }
}
```

> [!TIP]
> Avoid putting `"*": "allow"` in `config.json` unless you want to override every mode. Use top-level `"mode": "full-access"` (the default) so switching to **Ask** or **Accept edits** with `/mode` still works.

Project rules go in two files, in the same format (or wrapped in `{ "permissions": { ... } }`):

- `<project>/.mi/permissions.json` — shared team rules committed to the repository.
- `<project>/.mi/permissions.local.json` — personal project overrides (gitignored).

All rule files are read for every request, so edits apply at once. Invalid entries are skipped with a warning.

## Matching and precedence

- Each action maps to `allow`, `deny`, or `ask` (applying to every resource of that action), or to `{ "<pattern>": "<effect>" }`.
- `*` matches any text, slashes included. `?` matches one character.
- A pattern ending in ` *` also matches without it: `"rm *": "deny"` matches `rm`.
- **User `deny` rules always win.** If your `~/.config/mi/config.json` resolves a request to `deny`, neither `.mi/permissions.json`, `.mi/permissions.local.json`, nor an agent preset can loosen it. (Exceptions written later *within* `config.json` itself—like `"*.env.*": "deny"` followed by `"*.env.example": "allow"`—resolve before the deny floor is checked.)
- For everything your user rules do not deny, **the last matching rule wins**, in top-to-bottom order: the mode's built-in rules, then `config.json`, then `.mi/permissions.json`, then `.mi/permissions.local.json`.
- **Agent preset rules only tighten.** Rules on an active [agent preset](agents.md#frontmatter-reference) (whether running as a main session or as a subagent) can tighten the session policy to `deny` or `ask`, never loosen it past `ask` mode or user rules.
- A request with several resources takes the strictest result (`deny` > `ask` > `allow`).
- When nothing matches, Mi asks.

## Actions and resources

Every harness's native tools (Claude `Bash`/`Read`/`Edit`, Codex shell/patches, Pi `bash`/`read`/`edit`, ACP tools, etc.) map to one unified set of actions for both transcript rendering and permission rules:

| Action | Resource & examples |
|---|---|
| `shell` | Each simple command (`ls -la && rm x` checks `ls -la` and `rm x`; `bash -lc '…'` and prefix runners like `env`, `command`, `nohup`, `nice`, `timeout`, `exec`, `stdbuf` are unwrapped; executable paths like `/bin/rm` normalize to `rm`; leading `git` global flags normalize to `git <subcmd>` and `-C` outside the workspace checks `external_directory`). Commands with `$(…)`, backticks, subshells, heredocs, or loops are checked whole and ask when a `shell`, `read`, `edit`, or `external_directory` deny rule exists. |
| `read`, `edit` | The path, relative to the session directory if inside it, else absolute. Plain shell readers (`cat`, `head`, `tail`…) also check `read`; shell redirections (`> .env`) and mutating commands (`rm`, `mv`, `cp`, `tee`, `touch`, `truncate`, `chmod`, `chown`, `sed -i`, `perl -i`) also check `edit` and `external_directory`. *(Note: Antigravity's `agy acp` does not send ACP permission requests for its native file reader, so `read` rules cannot intercept built-in file reads on Antigravity; see [Harnesses](harnesses.md#antigravity).)* |
| `external_directory` | `dir/*` for a read, edit, shell read/write, or `git -C` outside the session directory |
| `glob`, `grep` | The search pattern |
| `webfetch`, `websearch` | The URL or query (on Codex, `"websearch": "deny"` disables native web search; see [Harnesses](harnesses.md#codex)) |
| `skill` | The skill name (e.g. `"skill": { "deploy-prod": "ask" }`) |
| `subagent` | Harness-native subagent type (Mi's own `subagent` tool runs without asking; its child session checks its own tool calls and `git.worktree` when `worktree` is set) |
| `git.worktree` | Mi's `worktree` tool and `subagent` with `worktree`: the new branch |
| `sudo` | Mi's `sudo` tool: the command (see [Sudo](#sudo)) |
| `<server>_<tool>` | MCP tools (e.g. `github_create_issue`) and [plugin/custom tools](plugins.md) (`mi_<tool>`), resource `*` |
| Other tools | Their lowercase name (e.g. `todowrite`), resource `*` |

## Modes

The mode decides what happens to actions no rule matches. Rules always win. Set the default in `~/.config/mi/config.json` (`"mode": "ask"`), override per launch with `MI_MODE` or `mi --mode`, or switch live with `/mode` (also `/permissions`, `/approvals`) or <kbd>leader</kbd> <kbd>s</kbd>.

| Mode | `--mode` | Unmatched actions |
|---|---|---|
| Ask | `ask` | Ask, except reading and searching the project (`.env` files ask; `.env.example` stays allowed) |
| Accept edits | `accept-edits` | Also allow edits in the project |
| Full access *(default)* | `full-access` | Allow |

## Sandbox

For harnesses with an OS-level sandbox (**Claude Code**, **Codex**, **Muse Code**), `sandbox` in `config.json` controls the second fence independently of your permission mode:

```json
{
  "mode": "full-access",
  "sandbox": {
    "mode": "workspace-write",
    "network": false,
    "writable": ["~/.cache"]
  }
}
```

Or use a shorthand string: `"sandbox": "auto" | "workspace-write" | "read-only" | "off"`.

| Value | Effect |
|---|---|
| `auto` *(default)* | `workspace-write` (no network) in `ask` and `accept-edits`; `off` in `full-access` (the default mode) |
| `workspace-write` | Keep the OS sandbox on even in `full-access` mode — ideal for auto-approving in-workspace commands safely; also hides and blocks `sudo` |
| `read-only` | Read-only sandbox: enables read-only OS sandboxes on Codex, Muse, and Claude Code (`denyWrite`), enforces Mi's `edit`/mutation deny floor (even in `full-access`), and hides and blocks `worktree` and `sudo` |
| `off` | Disable the harness sandbox |

- `network` (`boolean`): allow network access inside the sandbox (defaults to `false` when sandboxed).
- `writable` (`string[]`): extra writable paths outside the workspace.

## Sudo

When an agent needs root privileges in an unsandboxed session (`sandbox` resolved to `off`), Mi provides a `sudo` tool gated by both Mi's TUI confirmation and the native OS authentication dialog:

- Evaluates `sudo`, `shell`, `read`, `edit`, and `external_directory` `deny` rules first (for example `"sudo": { "rm *": "deny" }`, `"sudo": "deny"`, or `"shell": { "rm *": "deny" }`).
- Always asks for one-shot confirmation in Mi's TUI (showing the exact command, reason, working directory, and any opaque-command warnings) before triggering native OS auth (`pkexec` / Polkit on Linux, SecurityAgent / Touch ID on macOS) — never auto-allowed by `full-access` mode or TUI auto-accept, and never saved as a standing allow rule.
- Automatically hidden from MCP tool lists and blocked at runtime whenever any sandbox (`workspace-write` or `read-only`, including `"sandbox": "auto"` in `ask` / `accept-edits` modes) is active, as well as in `plan` mode, subagents, when `"sudo": "deny"` is configured, and on platforms/sessions without a native OS dialog (Windows, SSH, headless Linux).
- Mi never receives, handles, or caches sudo passwords; cancelling either prompt aborts without running the command.

## What each effect does

- **deny** declines the call with the matching rule (e.g. `Blocked by Mi permission rule shell "rm *"`). Claude Code, Pi, OpenCode, and Muse Code receive that reason text directly; Codex and ACP harnesses see a decline while Mi shows the rule on the tool call.
- **allow** approves once.
- **ask** shows Mi's permission prompt with four approval scopes:
  - **Allow once** — approves this single call.
  - **Allow for session** — approves the shown patterns (`git status *`, a site, all files) for this session only; settles later asks without overriding rules.
  - **Allow in project** — writes the patterns to `<project>/.mi/permissions.local.json` and approves for this session.
  - **Allow globally** — writes the patterns to `~/.config/mi/config.json` and approves for this session.

Neither deny nor allow shows a prompt; the tool call keeps the rule in its metadata, and `host.log` lists every decision. Mi never gives a harness a standing grant, so the harness keeps asking and your rules stay in charge.

## Recipes

Read-only reviewer mode in `config.json`:

```json
{
  "mode": "ask",
  "permissions": {
    "read": "allow",
    "glob": "allow",
    "grep": "allow"
  }
}
```

Keep secrets and the network out, per project, in `.mi/permissions.json`:

```json
{
  "read": { "secrets/*": "deny" },
  "edit": { "secrets/*": "deny" },
  "webfetch": "ask",
  "shell": {
    "curl *": "ask",
    "bun test*": "allow"
  }
}
```

Never push, deploy, or run risky skills without asking:

```json
{
  "skill": {
    "deploy-prod": "ask"
  },
  "shell": {
    "git push*": "ask",
    "gh pr merge*": "ask",
    "kubectl *": "deny"
  }
}
```

## Questions and forms

With any harness, an MCP server asking for input (an elicitation) shows as a form built from its schema; one that needs a link opened shows the link and asks you to confirm when done. On Codex, MCP tool-call approvals route through Mi's `<server>_<tool>` permission rules instead of prompting unconditionally as a form, while genuine forms, URL flows, and sensitive prompts still ask.
