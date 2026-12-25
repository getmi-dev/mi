---
title: Plugins & custom tools
section: Configure
order: 5
description: Extend Mi with drop-in custom tools and full host + TUI plugins that work across every harness, guarded by hash-pinned project trust.
---

# Plugins & custom tools

Write a tool or plugin once and use it across every harness Mi drives.

- **Drop-in custom tools (`tools/*.ts`)** — single files that add MCP tools to every harness with zero boilerplate.
- **Full plugins (`plugins/<name>/`)** — combine a **host** entrypoint (`host.ts`: MCP tools, hooks, RPC, blind secrets) with an optional **TUI** entrypoint (`tui.tsx`: modals, slots, panels, keymaps, slash commands).

## Locations & hash-pinned trust

| Location | Scope | Trust |
|---|---|---|
| `~/.config/mi/tools/*.{ts,js,mjs}` | All projects | Implicitly trusted |
| `~/.config/mi/plugins/<name>/` | All projects | Implicitly trusted |
| `<project>/.mi/tools/*.{ts,js,mjs}` | That project only | Requires explicit approval |
| `<project>/.mi/plugins/<name>/` | That project only | Requires explicit approval |

### Project trust (hash-pinned)

- Repository-local code under `.mi/tools/` and `.mi/plugins/` runs with your user permissions and **never auto-loads**.
- Trust is stored in `~/.local/share/mi/trust.json` (`0600`) and pinned to the **SHA-256 hash of every file**; any add/edit/delete (including after `git pull` or a branch switch) marks trust as `changed` and disables project code until re-approved.
- Manage trust in the TUI with `/plugins` (`/trust`) or from the CLI with [`mi trust`](cli.md#mi-trust).

## Quick start: drop-in custom tool

Create `~/.config/mi/tools/ping.ts` (or `<project>/.mi/tools/ping.ts` and approve trust):

```ts
import type { MiToolDefinition } from "@mi-code/core/plugin"

export default {
  name: "ping_service",
  description: "Check if an HTTP endpoint responds with 2xx.",
  inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
  annotations: { readOnlyHint: true },
  async execute(args, ctx) {
    const res = await fetch(String(args.url), { signal: ctx.signal })
    return `${res.status} ${res.statusText}`
  },
} satisfies MiToolDefinition
```

Reload with `/plugins` → `r` and start a new session: every harness gets the tool (`mcp__mi__ping_service` on Claude Code, `mi_ping_service` elsewhere). Export multiple tools from one file with `export const tools: MiToolDefinition[] = [...]`.

## Full plugin layout & configuration

```text
~/.config/mi/plugins/deploy-helper/
├── plugin.json
├── host.ts      # MCP tools, hooks, host RPC, blind secrets (runs in mi host)
└── tui.tsx      # modals, slots, keymaps, slash commands (runs in @mi-code/tui)
```

`plugin.json`:

```json
{
  "id": "deploy",
  "name": "Deploy Helper",
  "version": "1.0.0",
  "host": "./host.ts",
  "tui": "./tui.tsx",
  "allowInSubagents": false
}
```

### Configuring & disabling plugins

Configure any plugin under [`plugins`](configuration.md#plugins) in `~/.config/mi/config.json`: set an ID to `false` to disable it, or to an options object passed to **both** `host.ts` (`api.options`) and `tui.tsx` (`ctx.options`):

```json
{
  "plugins": {
    "mi.notifications": false,
    "deploy": { "secret": "DEPLOY_TOKEN" }
  }
}
```

## Host plugin API (`host.ts`)

Export `default: { setup(api) }` (or `export function setup(api)`). Returning a cleanup function disposes resources on reload or shutdown.

### `MiPluginApi`

| Member | Purpose |
|---|---|
| `api.id`, `api.scope`, `api.directory`, `api.options` | Plugin ID, `"user"` \| `"project"`, plugin folder, and `plugins[id]` options. |
| `api.registerTool(def)` | Registers an MCP tool as `mi_<pluginId>_<name>` (or `mi_<name>` if already prefixed; `mcp__mi__…` on Claude Code). |
| `api.on(event, handler)` | Lifecycle hooks: `session.created`, `session.closed`, `turn.started`, `turn.completed`, `tool.completed`. |
| `api.onRpc(method, handler)` | Exposes a host RPC callable from `tui.tsx` via `ctx.mi.rpc(method, input)`. |
| `api.log(message, extra?)` | Structured logs to `~/.local/state/mi/host.log`. |

### `MiToolContext` (passed to `execute(args, ctx)`)

| Member | Purpose |
|---|---|
| `ctx.sessionId`, `ctx.directory`, `ctx.project`, `ctx.harness`, `ctx.model`, `ctx.signal` | Session metadata and abort signal. |
| `ctx.authorize(action, resources)` | Checks Mi [permission rules](permissions.md) (pair with `permission: "self"` to avoid double-prompting). |
| `ctx.askForm({ title, fields, secretFields? })` | Shows an inline form; keys in `secretFields` use `MaskedInput` and stay out of drafts/previews. |
| `ctx.ui.request(kind, payload)` | Sends an interactive modal request to `tui.tsx` (`ctx.mi.onUiRequest(kind, ...)`) and awaits the reply. |
| `ctx.secrets` | Accesses the session's [Blind Secrets Vault](secrets.md): `request(...)`, `has(name)`, `list()`, `withSecrets(names, fn)`. |
| `ctx.log(message, extra?)` | Structured logs to `host.log`, tagged with the tool name. |

### Tool permissions & blind secrets

- **Default (`permission: "rules"`):** Checked against standard MCP permission rules as `mi_<toolName>` (e.g. `"mi_ping_service": "allow"`).
- **Fine-grained (`permission: "self"`):** Skips the outer prompt so `execute()` can call `ctx.authorize("deploy.run", [env])` directly.
- **Built-in secrets:** Request credentials with `ctx.secrets.request(...)` and read them inside `ctx.secrets.withSecrets([name], fn)`. Pass secrets to child processes via `env` (never CLI arguments) so they never appear in `ps`. Mi automatically scrubs all session vault secrets from returned strings and thrown errors.

## TUI plugin API (`tui.tsx`)

Import `type { MiTuiPlugin }` from `@mi-code/tui/plugin`. Local TUI plugins hot-reload automatically on save (set `MI_DISABLE_FILEWATCHER=1` to disable).

| Member | Purpose |
|---|---|
| `ctx.options` | Plugin options from `plugins[id]`. |
| `ctx.ui.slot({ append \| prepend \| before \| after \| replace, render })` | Mounts UI in sidebar, footer, or prompt slots (see [Styling](styling.md#customizing-the-cli-interface-with-plugins)). |
| `ctx.ui.dialog.{ show, confirm, select, prompt, alert, clear }` | Centered modals (`prompt` accepts `masked: true`). |
| `ctx.ui.panel.{ open, close }` / `ctx.ui.router.register(...)` | Side panels and full-screen routes. |
| `ctx.keymap.layer(...)` | Keybinds, command palette entries (`palette: true`), and `/` slash commands (`slash: { name, aliases?, arguments? }`). |
| `ctx.mi.rpc(method, input?)` | Calls an `api.onRpc(method, ...)` handler in `host.ts`. |
| `ctx.mi.onUiRequest(kind, handler)` | Handles `ctx.ui.request(kind, payload)` from `host.ts` and responds via `controls.reply(result)` or `controls.cancel()`. |
| `ctx.mi.promptMasked({ title, description?, placeholder? })` | Masked modal backed by `MaskedInput` (buffers wiped on close). |

## Host + TUI example

A compact plugin wiring a self-authorized host tool (modal confirmation + blind secret), host RPC, a sidebar slot, and a `/deploy-env` slash command.

### `host.ts`

```ts
import type { MiHostPlugin } from "@mi-code/core/plugin"

export default {
  setup(api) {
    const secret = String(api.options.secret ?? "DEPLOY_TOKEN")
    let env = "staging"
    api.onRpc("env", ({ next }) => ({ env: typeof next === "string" ? (env = next) : env }))
    api.registerTool({
      name: "trigger",
      description: "Deploy to the active environment.",
      permission: "self",
      inputSchema: { type: "object", properties: { env: { type: "string" } }, additionalProperties: false },
      async execute(args, ctx) {
        const target = typeof args.env === "string" ? args.env : env
        await ctx.authorize("deploy.run", [target])
        if (!(await ctx.ui.request<{ ok?: boolean }>("confirm_deploy", { env: target }))?.ok) return "Cancelled."
        if (!ctx.secrets.has(secret) && !(await ctx.secrets.request({ name: secret, reason: `Deploy to ${target}`, scope: "session" }))) return "Cancelled."
        return ctx.secrets.withSecrets([secret], async (s) => {
          const res = await fetch(`https://deploy.example/${target}`, { method: "POST", headers: { Authorization: `Bearer ${s[secret]!.value}` } })
          return res.ok ? `Deployed to ${target}.` : `Failed (${res.status}).`
        })
      },
    })
  },
} satisfies MiHostPlugin
```

### `tui.tsx`

```tsx
import { createSignal, onMount } from "solid-js"
import type { MiTuiPlugin } from "@mi-code/tui/plugin"

export default {
  id: "deploy",
  setup(ctx) {
    const [env, setEnv] = createSignal("staging")
    ctx.mi.onUiRequest<{ env: string }, { ok: boolean }>("confirm_deploy", async (p, c) => {
      const ok = await ctx.ui.dialog.confirm({ title: `Deploy to ${p.env}?`, message: "Trigger deployment." })
      await (ok ? c.reply({ ok: true }) : c.cancel())
    })
    ctx.ui.slot({
      append: "sidebar.footer",
      render: () => {
        onMount(() => void ctx.mi.rpc<{ env: string }>("env").then((r) => setEnv(r.env)))
        return <text fg={ctx.theme.text.muted}>Deploy: {env()}</text>
      },
    })
    ctx.keymap.layer(() => ({
      commands: [{
        id: "deploy.env", title: "Switch deploy environment", palette: true, slash: { name: "deploy-env" },
        run: async () => {
          const next = await ctx.ui.dialog.select({ title: "Deploy environment", current: env(), options: ["staging", "production"].map((v) => ({ title: v, value: v })) })
          if (next) setEnv((await ctx.mi.rpc<{ env: string }>("env", { next })).env)
        },
      }],
    }))
  },
} satisfies MiTuiPlugin
```
