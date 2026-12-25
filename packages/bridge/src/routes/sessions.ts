// Sessions: the list, creating, reading, renaming, archiving, permission mode, model and agent, and the requests
// (permissions, questions) a turn waits on.
import { MODES, modeOf, type Mode } from "@mi-code/core"
import * as Catalog from "../catalog"
import { belongsToProject, projectId, sessionRoute, type Context, type Handler, type SessionRoute } from "../context"
import { badRequest, body, data, decodeSegment, json, noContent, nonNegativeInt, notFound, unsupported } from "../http"

export const sessions: Handler = async (context, route) => {
  const { pathname, method } = route
  if (pathname === "/api/session/active") {
    if (method !== "GET") return undefined
    const active = await context.host.call("session.active")
    return data(Object.fromEntries(active.map((id) => [id, { type: "running" }])))
  }
  if (pathname === "/api/session") {
    if (method === "GET") return list(context, route.url)
    if (method === "POST") return create(context, await body(route.request))
    return undefined
  }
  const session = sessionRoute(route)
  return session ? handle(context, session) : undefined
}

const loadSessionView = (host: Context["host"], id: string) => host.call("session.view", { id })

/** Falls back to `session.view` when connected to an older host that predates granular session read RPCs. */
export async function withSessionViewFallback<T>(
  host: Context["host"],
  method: string,
  id: string,
  call: () => Promise<T>,
  pick: (view: Awaited<ReturnType<typeof loadSessionView>>) => T,
): Promise<T> {
  try {
    return await call()
  } catch (error) {
    if (!(error instanceof Error) || error.message !== `Unknown method ${method}`) throw error
    return pick(await loadSessionView(host, id))
  }
}

async function handle(context: Context, route: SessionRoute) {
  const { host } = context
  const { method, sessionID: session, rest } = route
  if (rest === "") {
    if (method === "GET") {
      return data(
        await withSessionViewFallback(host, "session.info", session, () => host.call("session.info", { id: session }), (view) => view.info),
      )
    }
    if (method === "DELETE") {
      await host.call("session.delete", { session })
      return noContent()
    }
    if (method === "PATCH") return update(context, session, await body(route.request))
    return undefined
  }

  switch (`${method} ${rest}`) {
    case "GET message": {
      context.watchSession(session)
      const messages = await withSessionViewFallback(
        host,
        "session.messages",
        session,
        () => host.call("session.messages", { id: session }),
        (view) => view.messages,
      )
      return json({ data: [...messages].reverse(), cursor: {} })
    }
    case "GET context":
      context.watchSession(session)
      return data(
        await withSessionViewFallback(
          host,
          "session.messages",
          session,
          () => host.call("session.messages", { id: session }),
          (view) => view.messages,
        ),
      )
    case "GET permission":
      return data(
        await withSessionViewFallback(
          host,
          "session.permissions",
          session,
          () => host.call("session.permissions", { id: session }),
          (view) => view.permissions,
        ),
      )
    case "GET form":
      return data(
        await withSessionViewFallback(
          host,
          "session.forms",
          session,
          () => host.call("session.forms", { id: session }),
          (view) => view.forms,
        ),
      )
    case "POST interrupt":
      return json({ interrupted: await host.call("session.interrupt", { session }) })
    case "POST wait": {
      await host.call("session.wait", { session })
      return noContent()
    }
    case "POST agent": {
      const input = await body<{ agent?: unknown }>(route.request)
      if (typeof input.agent !== "string" || !input.agent.trim()) throw badRequest("agent is required")
      await host.call("session.update", { session, agent: input.agent.trim() })
      return noContent()
    }
    case "POST model": {
      const input = await body<{ model?: unknown }>(route.request)
      const model = parseModel(input.model)
      await host.call("session.model", {
        session,
        harness: model.providerID,
        model: model.id,
        ...(model.variant ? { variant: model.variant } : {}),
      })
      context.useHarness(model.providerID)
      return noContent()
    }
    case "GET export": {
      const view = await host.call("session.view", { id: session })
      return data({ info: view.info, messages: view.messages })
    }
    case "POST view":
      context.watchSession(session)
      return noContent()
    case "POST generate":
      throw unsupported("Generating text outside a session's harness")
  }

  const message = rest.match(/^message\/([^/]+)$/)
  if (message && method === "GET") {
    const messageID = decodeSegment(message[1]!)
    const found = await withSessionViewFallback(
      host,
      "session.message",
      session,
      () => host.call("session.message", { id: session, messageID }),
      (view) => view.messages.find((item) => item.id === messageID) ?? null,
    )
    if (!found) throw notFound("MessageNotFoundError", "Message not found", { sessionID: session, messageID })
    return data(found)
  }

  const permission = rest.match(/^permission\/([^/]+)(\/reply)?$/)
  if (permission) {
    const id = decodeSegment(permission[1]!)
    if (!permission[2] && method === "GET") {
      const pending = await host.call("session.permission", { session, id })
      if (!pending) throw notFound("PermissionNotFoundError", "Permission request not found")
      return data(pending)
    }
    if (permission[2] && method === "POST") {
      const reply = await body<{ decision?: unknown; message?: unknown }>(route.request)
      if (
        reply.decision !== "once" &&
        reply.decision !== "always" &&
        reply.decision !== "project" &&
        reply.decision !== "global" &&
        reply.decision !== "reject"
      ) {
        throw badRequest('decision must be "once", "always", "project", "global", or "reject"')
      }
      if (reply.message !== undefined && typeof reply.message !== "string") {
        throw badRequest("message must be a string")
      }
      const found = await host.call("session.permission.reply", {
        session,
        id,
        decision: reply.decision,
        ...(reply.message ? { message: reply.message } : {}),
      })
      if (!found) throw notFound("PermissionNotFoundError", "Permission request not found")
      return noContent()
    }
  }

  const form = rest.match(/^form\/([^/]+)(\/reply)?$/)
  if (form) {
    const id = decodeSegment(form[1]!)
    if (!form[2] && method === "GET") {
      const pending = await host.call("session.form", { session, id })
      if (!pending) throw notFound("FormNotFoundError", "Question not found", { id })
      return data(pending)
    }
    if ((form[2] && method === "POST") || (!form[2] && method === "DELETE")) {
      let answers: Record<string, unknown> | undefined
      if (method === "POST") {
        const parsed = await body<{ answer?: unknown }>(route.request)
        if (!parsed.answer || typeof parsed.answer !== "object" || Array.isArray(parsed.answer)) {
          throw badRequest("answer must be an object")
        }
        answers = parsed.answer as Record<string, unknown>
      }
      const found = await host.call("session.form.reply", { session, id, ...(answers ? { answers } : {}) })
      if (!found) throw notFound("FormNotFoundError", "Question not found", { id })
      return noContent()
    }
  }
  if (rest === "form" && method === "POST") throw unsupported("Asking questions from the TUI")
  if (rest === "permission" && method === "POST") throw unsupported("Requesting permissions from the TUI")
  return undefined
}

async function list(context: Context, url: URL) {
  // Subagents (Mi's `subagent` tool) are child sessions: listed under their parent, not with the rest.
  const parent = url.searchParams.get("parentID")
  const archived = url.searchParams.get("archived")
  const search = url.searchParams.get("search")?.toLowerCase()
  // Every project's, unless the TUI names a directory or a project.
  const directory = url.searchParams.get("directory")
  const project = url.searchParams.get("project")
  const rawLimit = url.searchParams.get("limit")
  const limit = rawLimit === null || rawLimit === "" ? undefined : nonNegativeInt(rawLimit, 0, "limit")
  const scope = project && project === projectId(context.directory) ? { project: context.directory } : {}
  const sessions = (await context.host.call("session.list", scope))
    .filter((info) => (parent && parent !== "null" ? info.parentID === parent : parent === "null" ? !info.parentID : true))
    .filter((info) => !directory || info.location.directory === directory)
    .filter((info) => !project || info.projectID === project)
    .filter((info) => (archived === "true" ? info.time.archived : archived === "false" ? !info.time.archived : true))
    .filter((info) => !search || (info.title ?? "").toLowerCase().includes(search))
    .sort((a, b) => (url.searchParams.get("order") === "asc" ? a.time.updated - b.time.updated : b.time.updated - a.time.updated))
  return json({ data: limit === undefined ? sessions : sessions.slice(0, limit), cursor: {} })
}

interface CreateBody {
  id?: string | null
  title?: string | null
  agent?: unknown
  model?: unknown
  metadata?: { permissionMode?: string } | null
  parentID?: string | null
  location?: { directory?: unknown } | null
}

async function create(context: Context, input: CreateBody) {
  if (input.parentID) throw unsupported("Creating child sessions")
  if (input.agent != null && (typeof input.agent !== "string" || !input.agent.trim())) {
    throw badRequest("agent must be a non-empty string")
  }
  const explicitModel = input.model !== undefined && input.model !== null ? parseModel(input.model) : undefined
  const requestedAgent = input.agent?.trim()
  const isCustom = Boolean(requestedAgent && requestedAgent !== "build" && requestedAgent !== "plan")
  const model: { providerID: string; id: string; variant?: string } | undefined =
    explicitModel ??
    (isCustom ? undefined : (Catalog.defaultModel(await context.harnesses()) ?? { providerID: "claude", id: "default" }))
  const requestedDir = input.location?.directory
  if (requestedDir !== undefined && (typeof requestedDir !== "string" || !requestedDir.trim())) {
    throw badRequest("location.directory must be a non-empty string")
  }
  const directory = requestedDir ?? context.directory
  if (directory !== context.directory) await context.worktreesReady
  const info = await context.host.call("session.create", {
    ...(input.id ? { id: input.id } : {}),
    directory,
    ...(belongsToProject(context, directory) ? { project: context.directory } : {}),
    ...(model ? { harness: model.providerID, model: model.id, ...(model.variant ? { variant: model.variant } : {}) } : {}),
    agent: requestedAgent ?? "build",
    mode: modeIn(input.metadata ?? {}) ?? context.mode,
    ...(input.title ? { title: input.title } : {}),
  })
  context.watchSession(info.id)
  const usedHarness = info.model?.providerID ?? model?.providerID
  if (usedHarness) context.useHarness(usedHarness)
  return data(info)
}

async function update(
  context: Context,
  session: string,
  input: { title?: unknown; archived?: unknown; metadata?: unknown; permissions?: unknown },
) {
  if (input.permissions !== undefined) throw unsupported("Session permission rules over the API (use config.json or .mi/permissions.json)")
  if (input.title !== undefined && typeof input.title !== "string") throw badRequest("title must be a string")
  if (input.archived !== undefined && typeof input.archived !== "boolean") throw badRequest("archived must be a boolean")
  if (input.metadata !== undefined && (typeof input.metadata !== "object" || input.metadata === null || Array.isArray(input.metadata))) {
    throw badRequest("metadata must be an object")
  }
  const metadata = (input.metadata as Record<string, unknown> | undefined) ?? {}
  const unknown = Object.keys(metadata).filter((key) => key !== "permissionMode")
  if (unknown.length > 0) throw badRequest(`Mi sessions only keep permissionMode in their metadata, not ${unknown.join(", ")}`)
  const mode = modeIn(metadata)
  await context.host.call("session.update", {
    session,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.archived === undefined ? {} : { archived: input.archived }),
    ...(mode ? { mode } : {}),
  })
  return noContent()
}

function parseModel(value: unknown): { providerID: string; id: string; variant?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw badRequest("model must be an object")
  const model = value as { providerID?: unknown; id?: unknown; variant?: unknown }
  if (typeof model.providerID !== "string" || !model.providerID.trim()) throw badRequest("model.providerID is required")
  if (typeof model.id !== "string" || !model.id.trim()) throw badRequest("model.id is required")
  if (model.variant !== undefined && typeof model.variant !== "string") throw badRequest("model.variant must be a string")
  return { providerID: model.providerID, id: model.id, ...(model.variant ? { variant: model.variant } : {}) }
}

/** The permission mode a request names. */
function modeIn(metadata: { permissionMode?: unknown }): Mode | undefined {
  const value = metadata.permissionMode
  if (value === undefined || value === null) return undefined
  const mode = modeOf(value)
  if (!mode) throw badRequest(`Unknown permission mode "${String(value)}"; use one of ${MODES.join(", ")}`)
  return mode
}
