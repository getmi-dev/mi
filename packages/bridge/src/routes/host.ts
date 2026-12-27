// Mi's own TUI commands, as `POST /api/rpc/mi.host/<method>` (and `POST /api/rpc/mi.plugin/<pluginId>:<method>`)
// answered with `{ output }`:
// - `restart` (`/restart`) asks the host to stop when no session is running, answered with `{ restarting }`. The
//   window's next request starts a new host (HostClient reconnects).
// - `stats` (`/stats`) reads the local stats for `{ period, project }`; `project` limits them to this window's project.
// - `secret.*`: built-in blind secrets vault operations and masked modal replies.
// - `sudo.*`: built-in sudo modal pending list and approval/password replies.
// - `plugin.*`: plugin inventory, project trust approval/revocation, reload, and host↔TUI modal replies.
import type { Handler } from "../context"
import { badRequest, body, decodeSegment, json } from "../http"

const HOST_PATH = "/api/rpc/mi.host/"
const PLUGIN_PATH = "/api/rpc/mi.plugin/"

export const host: Handler = async (context, route) => {
  if (route.method !== "POST") return undefined

  if (route.pathname.startsWith(PLUGIN_PATH)) {
    const raw = decodeSegment(route.pathname.slice(PLUGIN_PATH.length))
    const sep = raw.indexOf(":")
    if (sep <= 0 || sep === raw.length - 1) throw badRequest("Plugin RPC must use `<pluginId>:<method>`")
    const pluginId = raw.slice(0, sep)
    const method = raw.slice(sep + 1)
    const { input } = await body<{ input?: Record<string, unknown> }>(route.request)
    const sessionId = typeof input?.sessionId === "string" ? input.sessionId : undefined
    const output = await context.host.call("plugin.rpc", {
      pluginId,
      method,
      input: input ?? {},
      directory: context.directory,
      ...(sessionId ? { sessionId } : {}),
    })
    return json({ output })
  }

  if (!route.pathname.startsWith(HOST_PATH)) return undefined
  const method = decodeSegment(route.pathname.slice(HOST_PATH.length))
  if (method === "info") return json({ output: await context.host.call("host.info") })
  if (method === "restart") return json({ output: await context.host.call("host.restart") })
  if (method === "stats") {
    const { input } = await body<{ input?: { period?: string; project?: boolean } }>(route.request)
    const output = await context.host.call("stats.get", {
      ...(input?.period ? { period: input.period } : {}),
      ...(input?.project ? { directory: context.directory } : {}),
    })
    return json({ output })
  }
  if (method === "improve.run") {
    const { input } = await body<{
      input?: {
        runId?: string
        period?: string
        project?: boolean
        includePr?: boolean
        scope?: string
        synthesize?: boolean
        offline?: boolean
        writer?: string
        includeApplied?: boolean
      }
    }>(route.request)
    const output = await context.host.call("improve.run", {
      ...(typeof input?.runId === "string" && input.runId.trim() ? { runId: input.runId.trim() } : {}),
      ...(input?.period ? { period: input.period } : {}),
      ...(input?.project !== false ? { directory: context.directory } : {}),
      baseDir: context.directory,
      includePr: input?.includePr === true,
      ...(input?.scope === "developer" || input?.scope === "project" ? { scope: input.scope } : {}),
      ...(input?.synthesize === true ? { synthesize: true } : {}),
      ...(input?.offline === true ? { offline: true } : {}),
      ...(typeof input?.writer === "string" && input.writer.trim() ? { writer: input.writer.trim() } : {}),
      ...(input?.includeApplied === true ? { includeApplied: true } : {}),
    })
    return json({ output })
  }
  if (method === "improve.cancel") {
    const { input } = await body<{ input?: { runId?: unknown } }>(route.request)
    if (typeof input?.runId !== "string" || !input.runId.trim()) throw badRequest("`runId` is required")
    return json({ output: await context.host.call("improve.cancel", { runId: input.runId.trim() }) })
  }
  if (method === "improve.investigate") {
    const { input } = await body<{
      input?: {
        period?: string
        projectOnly?: boolean
        includePr?: boolean
        scope?: string
        proposalId?: string
        report?: unknown
        harness?: string
        model?: string
        variant?: string
        agent?: string
      }
    }>(route.request)
    const output = await context.host.call("improve.investigate", {
      ...(input?.period ? { period: input.period } : {}),
      directory: context.directory,
      ...(input?.projectOnly !== undefined ? { projectOnly: input.projectOnly } : {}),
      includePr: input?.includePr === true,
      ...(input?.scope === "developer" || input?.scope === "project" ? { scope: input.scope } : {}),
      ...(typeof input?.proposalId === "string" && input.proposalId.trim() ? { proposalId: input.proposalId.trim() } : {}),
      ...(input?.report && typeof input.report === "object" ? { report: input.report as never } : {}),
      ...(typeof input?.harness === "string" && input.harness.trim() ? { harness: input.harness.trim() } : {}),
      ...(typeof input?.model === "string" && input.model.trim() ? { model: input.model.trim() } : {}),
      ...(typeof input?.variant === "string" && input.variant.trim() ? { variant: input.variant.trim() } : {}),
      ...(typeof input?.agent === "string" && input.agent.trim() ? { agent: input.agent.trim() } : {}),
    })
    return json({ output })
  }
  if (method === "improve.apply") {
    const { input } = await body<{ input?: { proposal?: unknown } }>(route.request)
    if (!input?.proposal || typeof input.proposal !== "object") throw badRequest("`proposal` is required")
    return json({ output: await context.host.call("improve.apply", { proposal: input.proposal as never, directory: context.directory }) })
  }

  // ── Built-in Blind Secrets Vault ─────────────────────────────────────────────────────────
  if (method === "secret.list" || method === "secret.clear") {
    const { input } = await body<{ input?: { session?: unknown } }>(route.request)
    if (typeof input?.session !== "string") throw badRequest("`session` is required")
    return json({ output: await context.host.call(method, { session: input.session }) })
  }
  if (method === "secret.set") {
    const { input } = await body<{ input?: Record<string, unknown> }>(route.request)
    if (typeof input?.session !== "string" || typeof input?.name !== "string" || typeof input?.value !== "string") {
      throw badRequest("`session`, `name`, and `value` are required")
    }
    return json({ output: await context.host.call("secret.set", input as never) })
  }
  if (method === "secret.delete") {
    const { input } = await body<{ input?: { session?: unknown; name?: unknown } }>(route.request)
    if (typeof input?.session !== "string" || typeof input?.name !== "string") {
      throw badRequest("`session` and `name` are required")
    }
    return json({ output: await context.host.call("secret.delete", { session: input.session, name: input.name }) })
  }
  if (method === "secret.pending") {
    const { input } = await body<{ input?: { session?: unknown } }>(route.request)
    const session = typeof input?.session === "string" ? input.session : undefined
    return json({ output: await context.host.call("secret.pending", session ? { session } : {}) })
  }
  if (method === "secret.reply") {
    const { input } = await body<{ input?: { id?: unknown; reply?: unknown } }>(route.request)
    if (typeof input?.id !== "string" || !input?.reply || typeof input.reply !== "object") {
      throw badRequest("`id` and `reply` are required")
    }
    return json({ output: await context.host.call("secret.reply", { id: input.id, reply: input.reply as never }) })
  }

  // ── Built-in Sudo Prompt ─────────────────────────────────────────────────────────────────
  if (method === "sudo.pending") {
    const { input } = await body<{ input?: { session?: unknown } }>(route.request)
    const session = typeof input?.session === "string" ? input.session : undefined
    return json({ output: await context.host.call("sudo.pending", { ...(session ? { session } : {}), project: context.directory }) })
  }
  if (method === "sudo.reply") {
    const { input } = await body<{ input?: { id?: unknown; reply?: unknown } }>(route.request)
    if (typeof input?.id !== "string" || !input?.reply || typeof input.reply !== "object") {
      throw badRequest("`id` and `reply` are required")
    }
    return json({ output: await context.host.call("sudo.reply", { id: input.id, reply: input.reply as never }) })
  }

  // ── Plugins & Project Trust ──────────────────────────────────────────────────────────────
  if (method === "plugin.list" || method === "plugin.reload") {
    const { input } = await body<{ input?: { project?: unknown } }>(route.request)
    const project = typeof input?.project === "string" ? input.project : context.directory
    return json({ output: await context.host.call(method, { project }) })
  }
  if (method === "plugin.trust.status" || method === "plugin.trust.approve" || method === "plugin.trust.revoke") {
    const { input } = await body<{ input?: { project?: unknown } }>(route.request)
    const project = typeof input?.project === "string" ? input.project : context.directory
    return json({ output: await context.host.call(method, { project }) })
  }
  if (method === "plugin.ui.pending") {
    const { input } = await body<{ input?: { session?: unknown } }>(route.request)
    const session = typeof input?.session === "string" ? input.session : undefined
    return json({ output: await context.host.call("plugin.ui.pending", session ? { session } : {}) })
  }
  if (method === "plugin.ui.reply") {
    const { input } = await body<{ input?: { id?: unknown; result?: unknown } }>(route.request)
    if (typeof input?.id !== "string") throw badRequest("`id` is required")
    return json({ output: await context.host.call("plugin.ui.reply", { id: input.id, result: input.result }) })
  }

  // ── Global AGENTS.md Instructions Sync ───────────────────────────────────────────────────
  if (method === "instructions.status") {
    return json({ output: await context.host.call("instructions.status") })
  }
  if (method === "instructions.sync") {
    const { input } = await body<{
      input?: { harnesses?: unknown; force?: unknown; backup?: unknown; dryRun?: unknown }
    }>(route.request)
    const harnesses = Array.isArray(input?.harnesses)
      ? input.harnesses.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : undefined
    return json({
      output: await context.host.call("instructions.sync", {
        ...(harnesses && harnesses.length > 0 ? { harnesses } : {}),
        ...(input?.force === true ? { force: true } : {}),
        ...(input?.backup === true ? { backup: true } : {}),
        ...(input?.dryRun === true ? { dryRun: true } : {}),
      }),
    })
  }
  if (method === "instructions.unlink") {
    const { input } = await body<{ input?: { harnesses?: unknown; dryRun?: unknown } }>(route.request)
    const harnesses = Array.isArray(input?.harnesses)
      ? input.harnesses.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : undefined
    return json({
      output: await context.host.call("instructions.unlink", {
        ...(harnesses && harnesses.length > 0 ? { harnesses } : {}),
        ...(input?.dryRun === true ? { dryRun: true } : {}),
      }),
    })
  }
  if (method === "instructions.adopt") {
    const { input } = await body<{ input?: { from?: unknown; force?: unknown; backup?: unknown } }>(route.request)
    if (typeof input?.from !== "string" || !input.from.trim()) throw badRequest("`from` is required")
    return json({
      output: await context.host.call("instructions.adopt", {
        from: input.from.trim(),
        ...(input?.force === true ? { force: true } : {}),
        ...(input?.backup === true ? { backup: true } : {}),
      }),
    })
  }

  // ── Cross-Harness Shared & Built-in Skills Sync ──────────────────────────────────────────
  if (method === "skills.status") {
    return json({ output: await context.host.call("skills.status") })
  }
  if (method === "skills.sync") {
    const { input } = await body<{
      input?: { harnesses?: unknown; force?: unknown; backup?: unknown; dryRun?: unknown }
    }>(route.request)
    const harnesses = Array.isArray(input?.harnesses)
      ? input.harnesses.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : undefined
    return json({
      output: await context.host.call("skills.sync", {
        ...(harnesses && harnesses.length > 0 ? { harnesses } : {}),
        ...(input?.force === true ? { force: true } : {}),
        ...(input?.backup === true ? { backup: true } : {}),
        ...(input?.dryRun === true ? { dryRun: true } : {}),
      }),
    })
  }
  if (method === "skills.toggle") {
    const { input } = await body<{ input?: { name?: unknown; enabled?: unknown } }>(route.request)
    if (typeof input?.name !== "string" || !input.name.trim()) throw badRequest("`name` is required")
    return json({
      output: await context.host.call("skills.toggle", {
        name: input.name.trim(),
        ...(typeof input?.enabled === "boolean" ? { enabled: input.enabled } : {}),
      }),
    })
  }
  if (method === "skills.adopt") {
    const { input } = await body<{ input?: { from?: unknown; force?: unknown; backup?: unknown; move?: unknown } }>(route.request)
    if (typeof input?.from !== "string" || !input.from.trim()) throw badRequest("`from` is required")
    return json({
      output: await context.host.call("skills.adopt", {
        from: input.from.trim(),
        ...(input?.force === true ? { force: true } : {}),
        ...(input?.backup === true ? { backup: true } : {}),
        ...(input?.move === true ? { move: true } : {}),
      }),
    })
  }
  if (method === "skills.unlink") {
    const { input } = await body<{ input?: { harnesses?: unknown; includeBuiltins?: unknown; dryRun?: unknown } }>(route.request)
    const harnesses = Array.isArray(input?.harnesses)
      ? input.harnesses.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : undefined
    return json({
      output: await context.host.call("skills.unlink", {
        ...(harnesses && harnesses.length > 0 ? { harnesses } : {}),
        ...(typeof input?.includeBuiltins === "boolean" ? { includeBuiltins: input.includeBuiltins } : {}),
        ...(input?.dryRun === true ? { dryRun: true } : {}),
      }),
    })
  }

  throw badRequest(`Unknown method ${method}`)
}
