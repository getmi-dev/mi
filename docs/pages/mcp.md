---
title: MCP servers
section: Use
order: 8
description: Give every harness the same MCP servers from one place, in OpenCode's format.
---

# MCP servers

Each harness keeps its own MCP servers (`claude mcp add`, `codex mcp add`, `agy mcp add`, and Copilot's or OpenCode's own config). To share a server across harnesses, add it once under `mcp` in `~/.config/mi/config.json`, in OpenCode's format.

```json
{
  "mcp": {
    "github": {
      "type": "local",
      "command": ["github-mcp-server", "stdio"],
      "env": { "GITHUB_TOKEN": "..." }
    },
    "docs": {
      "type": "remote",
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ..." }
    },
    "old": { "type": "local", "command": ["old-server"], "enabled": false }
  }
}
```

| Key | Type | For |
|---|---|---|
| `type` | `"local"` \| `"remote"` | stdio process or HTTP server |
| `command` | `string[]` | local: the command and its arguments |
| `env` | `object` | local: extra environment variables |
| `cwd` | `string` | local: working directory (supports `~/`; honored by `mi mcp`, Codex, and Copilot) |
| `url` | `string` | remote: the server URL |
| `headers` | `object` | remote: HTTP headers |
| `timeout` | `number` | default request timeout in ms (honored by `mi mcp`, Claude Code, and Codex) |
| `enabled` | `boolean` | `false` keeps the entry but doesn't pass it |

## How it applies

- Every harness session receives these servers alongside its own when it starts—Mi never modifies a harness's config files.
- **Disabling native injection per harness:** Set `"harnesses": { "<id>": { "mcp": "cli" } }` (for example `"copilot": { "mcp": "cli" }`) to stop Mi from injecting MCP servers into that harness while keeping `MI_MCP_URL` and [`mi mcp`](#cli-bridge-mi-mcp) active for both configured servers and Mi's built-in `mi` server.
- **Harness limits:** Some harnesses load vendor connectors alongside Mi's (for example Claude Code loads claude.ai connectors), and custom ACP harnesses can set `httpMcpOnly: true` when they only accept HTTP servers; see [Harnesses](harnesses.md#supported-harnesses).
- Changes apply to harness sessions started afterwards (a new session, after 5 idle minutes, or `/restart`).
- Use names that differ from your harnesses' own servers, and avoid `mi` (reserved for Mi's built-in tools).
- To opt out of Mi's built-in MCP tools (`subagent`, `switch_harness`, `session_read`, `sudo`), set `"builtinTools": false` in `~/.config/mi/config.json` (which omits the `mi` server entirely), or toggle individual tools with `"builtinTools": { "sudo": false }`.
- Tools show as `<server>_<tool>` in [permission rules](permissions.md#actions-and-resources): `"github_create_issue": "ask"`.

## CLI bridge (`mi mcp`)

If you prefer calling MCP tools over the shell instead of using native MCP injection—or when native MCP isn't working or a custom ACP harness sets `httpMcpOnly: true`—every server in `~/.config/mi/config.json` plus Mi's built-in server (`mi`, via `MI_MCP_URL` in top-level sessions with `builtinTools` enabled) can be called with `mi mcp`:

```sh
mi mcp list                                    # list available servers
mi mcp list <server>                           # list tools on a server
mi mcp describe <server> <tool>                # inspect a tool's schema
mi mcp call <server> <tool> '{"key":"value"}'  # invoke a tool (or `--stdin`)
```

To skip native MCP injection on a specific harness while keeping `mi mcp` working for `mi` and all enabled servers in `config.json`, set `mcp: "cli"` on that harness:

```json
{
  "harnesses": {
    "copilot": { "mcp": "cli" }
  }
}
```

- With `mcp: "cli"`, Mi passes no MCP servers to the harness (`mcpServers: []`, omitting `--additional-mcp-config` on Copilot) but still serves `/mcp/<token>` and exports `MI_MCP_URL` to top-level sessions so `mi mcp call mi ...` keeps working.
- Calls to `mi` hit the same session-scoped host endpoint and enforce `builtinTools`, sandbox, plan-mode, and TUI `sudo` confirmation rules.
- Calls to external servers run through shell execution (and therefore shell permission rules rather than `<server>_<tool>` MCP rules). Inside a Mi session, `mi mcp` routes configured servers through `mi host`'s persistent per-session MCP pool—preserving stateful server state (such as browser tabs) and avoiding cold-start overhead—and falls back to direct one-shot connections outside a Mi session.
- `mi mcp call` respects per-server `timeout` and accepts `--timeout <ms>` to override per call.
- If you want agents to use `mi mcp` automatically, add a short note to your `AGENTS.md` or shared skills.

## Browser automation

Any MCP-compatible browser server can be shared across harnesses with a standard `mcp` entry in `~/.config/mi/config.json`:

```json
{
  "mcp": {
    "browser": { "type": "local", "command": ["<your-browser-mcp-server>"] }
  }
}
```
