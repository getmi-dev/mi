---
title: MCP servers
section: Use
order: 8
description: Give every harness the same MCP servers from one place, in OpenCode's format.
---

# MCP servers

Each harness keeps its own MCP servers (`claude mcp add`, `codex mcp add`, `agy mcp add`, Copilot's own config). To share a server across harnesses, add it once under `mcp` in `~/.config/mi/config.json`, in OpenCode's format.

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
| `url` | `string` | remote: the server URL |
| `headers` | `object` | remote: HTTP headers |
| `enabled` | `boolean` | `false` keeps the entry but doesn't pass it |

## How it applies

- Every harness session receives these servers alongside its own when it starts—Mi never modifies a harness's config files.
- **Harness limits:** Some harnesses restrict shared MCP servers or load vendor connectors alongside Mi's (for example Copilot accepts HTTP servers only, Pi uses its own MCP config, and Claude Code loads claude.ai connectors); see [Harnesses](harnesses.md#supported-harnesses).
- Changes apply to harness sessions started afterwards (a new session, after 5 idle minutes, or `/restart`).
- Use names that differ from your harnesses' own servers, and avoid `mi` (reserved for Mi's built-in tools).
- To opt out of Mi's built-in MCP tools (`subagent`, `switch_harness`, `session_read`, `worktree`, `sudo`), set `"builtinTools": false` in `~/.config/mi/config.json` (which omits the `mi` server entirely when no custom plugin tools are active), or toggle individual tools with `"builtinTools": { "sudo": false }`.
- Tools show as `<server>_<tool>` in [permission rules](permissions.md#actions-and-resources): `"github_create_issue": "ask"`.

## Browser automation

Any MCP-compatible browser server can be shared across harnesses with a standard `mcp` entry in `~/.config/mi/config.json`:

```json
{
  "mcp": {
    "browser": { "type": "local", "command": ["<your-browser-mcp-server>"] }
  }
}
```
