---
title: Secrets
section: Use
order: 9
description: Hand API keys, passwords and logins to agents through Mi's built-in Blind Secrets Vault without ever exposing values to the model or transcripts.
---

# Blind Secrets Vault

Mi includes a built-in **Blind Secrets Vault** so coding agents can run authenticated commands, write `.env` files, or call APIs **without ever seeing the secret value**.

Secret values live only in `mi host` RAM, scoped to a session. They **never** enter LLM context, tool outputs, error messages, SQLite transcripts, handoffs, or logs.

## How it works

1. **Agent requests a secret** via `secrets_request` (instead of asking you to paste it in chat).
2. **Masked modal pops up** (`Secret › <NAME>` or `Login › <NAME>`) showing which harness is asking, the name, and the reason.
   - Input is masked with `•` (<kbd>ctrl+r</kbd> toggles peek; <kbd>tab</kbd>/<kbd>shift+tab</kbd> picks retention scope).
   - Login requests collect username and masked password (<kbd>tab</kbd> or <kbd>↑</kbd>/<kbd>↓</kbd> switches fields).
   - Buffers wipe immediately on submit, cancel, or unmount.
3. **Host stores the secret in RAM** under the session's root ID with your chosen TTL: `session` (until deleted/cleared), `once` (deleted after first use), `10m`, or `1h`.
4. **Agent uses it blindly by name** via `secrets_exec`, `secrets_write_env`, or `secrets_http`.
5. **Mi scrubs every output** — raw, trimmed, URL-encoded, base64, and JSON-escaped variants of all session secrets are replaced with `[REDACTED:<NAME>]` before returning output or errors from secrets tools, `sudo`, or host plugins.

> [!NOTE]
> Even if a command runs `echo $API_KEY` or an HTTP endpoint echoes back an `Authorization` header, Mi strips the value before the model sees it.

## Built-in tools

Available on every harness through Mi's built-in tool server:

| Tool | Permission action | Purpose |
|---|---|---|
| `secrets_request` | *(user modal)* | Opens a masked modal for a `secret` or `login`. Returns confirmation metadata only. |
| `secrets_list` | *(read-only)* | Lists secret names, kinds, scopes, and remaining TTLs. Never returns values. |
| `secrets_exec` | `secrets.exec` | Runs a shell command with named secrets injected as env vars (`NAME`, or `NAME_USERNAME` + `NAME_PASSWORD` + `NAME`; optional `env_map`, `cwd`, `timeout_ms`). Scrubs stdout/stderr/errors. |
| `secrets_write_env` | `secrets.write_env` | Writes/updates named secrets in a project `.env` file (`0600`; optional `env_map`), preserving other lines. Refuses paths outside the session directory. |
| `secrets_http` | `secrets.http` | Sends an HTTP request substituting `{{secret:NAME}}`, `{{secret:NAME.username}}`, or `{{secret:NAME.password}}` in URL, headers, and body. Scrubs response and errors. |

## Managing secrets in the TUI

Run `/secrets` to open the **Secrets** dialog:

| Key | Action |
|---|---|
| <kbd>↑</kbd> / <kbd>↓</kbd> or <kbd>j</kbd> / <kbd>k</kbd> | Select a secret |
| <kbd>a</kbd> | Add a secret proactively |
| <kbd>d</kbd> | Delete the selected secret |
| <kbd>c</kbd> | Clear all secrets for this session |
| <kbd>esc</kbd> | Close |

Deleting a session or restarting `mi host` wipes every secret in memory.

## Permissions

`secrets.exec`, `secrets.write_env`, and `secrets.http` follow Mi's standard [permission rules](permissions.md). Each call checks **both** the target (`command`, relative `path`, or `METHOD URL`) and every referenced secret name, taking the strictest match:

```json
{
  "permissions": {
    "secrets.exec": "ask",
    "secrets.write_env": {
      "*": "ask",
      ".env.local": "allow",
      "STRIPE_API_KEY": "allow"
    },
    "secrets.http": {
      "*": "ask",
      "GET https://api.github.com/*": "allow",
      "GH_TOKEN": "allow"
    }
  }
}
```

Host plugins can also use the vault via `ctx.secrets` — see [Plugins & custom tools](plugins.md#tool-permissions-blind-secrets).
