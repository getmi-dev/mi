// Server info, the harness catalog (providers, models, agents, commands, skills, usage limits), and the read-only
// answers the TUI needs to boot for features Mi doesn't have.
import os from "node:os"
import path from "node:path"
import * as Catalog from "../catalog"
import { projectId, requestedDirectory, type Context, type Handler } from "../context"
import { decodeSegment, json, notFound, unsupported } from "../http"

function projectInfo(directory: string, startedAt: number) {
  return {
    id: projectId(directory),
    canonical: directory,
    name: path.basename(directory) || directory,
    time: { created: startedAt, updated: startedAt, active: startedAt },
    sandboxes: [],
  }
}

export const catalog = (info: { readonly version: string }): Handler => {
  const startedAt = Date.now()
  /** Agent-file warnings already shown, so each shows once. */
  const warned = new Set<string>()
  /** Primary modes (`build`, `plan`) and subagent presets (`reviewer`, `scout`, `worker`, user/project presets). */
  const agents = async (context: Context) => {
    const listed = await context.host.call("agent.list", { project: context.directory })
    const fresh = listed.warnings.filter((warning) => !warned.has(warning))
    for (const warning of fresh) warned.add(warning)
    if (fresh.length) context.notify({ title: "Agents", message: fresh.join("\n"), variant: "warning" })
    return Catalog.agents(listed.agents)
  }
  return async (context, route) => {
    const { pathname, method } = route
    if (method !== "GET") return undefined
    // The TUI keeps catalogs per directory: answer for the one it asks about (a session in another project).
    const located = (value: unknown) => json({ location: { directory: requestedDirectory(context, route.url) }, data: value })
    switch (pathname) {
      case "/api/event":
        return context.events.response(route.request.signal)
      case "/api/info":
        return json({
          version: info.version,
          pid: process.pid,
          urls: [],
          paths: { tmp: path.join(os.tmpdir(), "mi") },
          capabilities: { persistentPty: false },
        })
      case "/api/project":
        return json([projectInfo(context.directory, startedAt)])
      case "/api/agent":
        return located(await agents(context))
      case "/api/provider":
        return located(Catalog.providers(await context.harnesses()))
      case "/api/model":
        return located(Catalog.models(await context.harnesses()))
      case "/api/model/default": {
        const model = Catalog.defaultModel(await context.harnesses())
        if (!model) throw notFound("ModelNotFoundError", "No coding agent harness is ready")
        return located(model)
      }
      case "/api/command":
        return located(Catalog.commands(await context.currentHarness()))
      case "/api/skill":
        return located(Catalog.skills(await context.currentHarness()))
      case "/api/plugin": {
        const dir = requestedDirectory(context, route.url)
        const inventory = await context.host.call("plugin.list", { project: dir }).catch(() => undefined)
        const mapped = (inventory?.plugins ?? []).map((plugin) => ({
          id: plugin.id,
          source: { type: "local" as const, path: plugin.path },
          features: { server: plugin.features.host, tui: plugin.features.tui },
          state:
            plugin.status === "failed"
              ? { status: "failed" as const, error: plugin.error ?? "Plugin failed to load" }
              : plugin.status === "active"
                ? { status: "active" as const }
                : { status: "inactive" as const },
        }))
        return located(mapped)
      }
      case "/api/experimental/usage/limits":
        return located(Catalog.usageLimits(await context.harnesses()))
    }
    const projectMatch = pathname.match(/^\/api\/project\/([^/]+)$/)
    if (projectMatch) {
      const id = decodeSegment(projectMatch[1]!)
      const current = projectInfo(context.directory, startedAt)
      if (id !== current.id) throw notFound("ProjectNotFoundError", `Project not found: ${id}`)
      return json(current)
    }
    const agent = pathname.match(/^\/api\/agent\/([^/]+)$/)
    if (agent) {
      const id = decodeSegment(agent[1]!)
      const found = (await agents(context)).find((item) => item.id === id)
      if (!found) throw notFound("AgentNotFoundError", `No agent ${id}`)
      return located(found)
    }
    const provider = pathname.match(/^\/api\/provider\/([^/]+)$/)
    if (provider) {
      const id = decodeSegment(provider[1]!)
      const found = Catalog.providers(await context.harnesses()).find((item) => item.id === id)
      if (!found) throw notFound("ProviderNotFoundError", `No harness ${id}`)
      return located(found)
    }
    return undefined
  }
}

/** Reads the TUI makes while booting, for features Mi has nothing behind: empty but valid. */
const EMPTY_READS: Record<string, unknown> = {
  "/api/integration": [],
  "/api/mcp": [],
  "/api/mcp/resource": { resources: [], templates: [] },
  "/api/websearch/provider": [],
  "/api/form": [],
  "/api/permission/request": [],
  "/api/permission/saved": [],
  "/api/shell": [],
  "/api/reference": [],
  "/api/experimental/flag": {},
}

/** Everything no other route handles: boot reads answer empty, the rest fails with a readable error. */
export const fallback: Handler = (context, route) => {
  const { pathname, method } = route
  if (method === "GET" && pathname in EMPTY_READS)
    return json({ location: { directory: requestedDirectory(context, route.url) }, data: EMPTY_READS[pathname] })
  if (method === "GET" && pathname === "/api/config") return json([])
  context.log("unsupported request", { method, pathname })
  throw unsupported(`${method} ${pathname.replace(/^\/api\//, "")}`)
}
