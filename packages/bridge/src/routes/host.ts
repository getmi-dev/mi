// Mi's own TUI commands, as `POST /api/rpc/mi.host/<method>` answered with `{ output }`:
// - `restart` (`/restart`) asks the host to stop when no session is running, answered with `{ restarting }`. The
//   window's next request starts a new host (HostClient reconnects).
import type { Handler } from "../context"
import { badRequest, body, decodeSegment, json } from "../http"

const HOST_PATH = "/api/rpc/mi.host/"

export const host: Handler = async (context, route) => {
  if (route.method !== "POST") return undefined

  if (!route.pathname.startsWith(HOST_PATH)) return undefined
  const method = decodeSegment(route.pathname.slice(HOST_PATH.length))
  if (method === "info") return json({ output: await context.host.call("host.info") })
  if (method === "restart") return json({ output: await context.host.call("host.restart") })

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

  // ── Cross-Harness Shared Skills Sync ─────────────────────────────────────────────────────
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
    const { input } = await body<{ input?: { harnesses?: unknown; dryRun?: unknown } }>(route.request)
    const harnesses = Array.isArray(input?.harnesses)
      ? input.harnesses.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : undefined
    return json({
      output: await context.host.call("skills.unlink", {
        ...(harnesses && harnesses.length > 0 ? { harnesses } : {}),
        ...(input?.dryRun === true ? { dryRun: true } : {}),
      }),
    })
  }

  throw badRequest(`Unknown method ${method}`)
}
