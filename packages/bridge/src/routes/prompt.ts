// Sending to a session: prompts with their files, harness slash commands and skills, editor context, `!` shell
// commands, compaction, and the queue of prompts waiting for the running turn.
import { sessionRoute, type Context, type Handler, type SessionRoute } from "../context"
import { badRequest, body, data, decodeSegment, noContent, notFound } from "../http"
import { promptFiles, type PromptFile } from "../media"
import { withSessionViewFallback } from "./sessions"

type Delivery = "steer" | "queue"

export const prompting: Handler = async (context, route) => {
  const session = sessionRoute(route)
  if (!session) return undefined
  const { method, rest, sessionID } = session
  switch (`${method} ${rest}`) {
    case "POST prompt": {
      const input = await body<{ id?: string | null; text?: unknown; files?: PromptFile[]; delivery?: Delivery | null }>(session.request)
      if (input.text !== undefined && typeof input.text !== "string") throw badRequest("text must be a string")
      return data(await send(context, session, { ...input, text: input.text ?? "" }))
    }
    case "POST command": {
      const input = await body<{ name?: unknown; text?: unknown; files?: PromptFile[]; delivery?: Delivery | null }>(session.request)
      if (typeof input.name !== "string" || !input.name.trim()) throw badRequest("name is required")
      if (input.text !== undefined && typeof input.text !== "string") throw badRequest("text must be a string")
      const name = input.name.trim().replace(/^\/+/, "")
      const args = input.text?.trim()
      await send(context, session, { files: input.files, delivery: input.delivery, text: `/${name}${args ? ` ${args}` : ""}` })
      return noContent()
    }
    case "POST skill": {
      const input = await body<{ id?: unknown }>(session.request)
      if (typeof input.id !== "string" || !input.id.trim()) throw badRequest("id is required")
      const id = input.id.trim().replace(/^\/+/, "")
      await send(context, session, { text: `/${id}` })
      return noContent()
    }
    case "POST synthetic": {
      // Editor context: the next prompt carries it ahead of the user's text.
      const input = await body<{ id?: string | null; text?: unknown; description?: string | null; delivery?: Delivery | null }>(session.request)
      if (typeof input.text !== "string" || !input.text.trim()) throw badRequest("text is required")
      await context.host.call("session.context", { session: sessionID, text: input.text })
      return data({
        id: input.id ?? `msg_${crypto.randomUUID()}`,
        sessionID,
        time: { created: Date.now() },
        type: "synthetic",
        delivery: input.delivery ?? "steer",
        payload: { text: input.text, ...(input.description ? { description: input.description } : {}) },
      })
    }
    case "POST shell": {
      const input = await body<{ id?: string; command?: unknown }>(session.request)
      if (typeof input.command !== "string" || !input.command.trim()) throw badRequest("command is required")
      context.watchSession(sessionID)
      await context.host.call("session.shell", {
        session: sessionID,
        command: input.command,
        ...(input.id ? { id: input.id } : {}),
        ...(context.env ? { env: { ...context.env } } : {}),
      })
      return noContent()
    }
    case "POST compact": {
      const input = await body<{ id?: string; delivery?: Delivery }>(session.request)
      const id = input.id ?? `msg_${crypto.randomUUID()}`
      context.watchSession(sessionID)
      await context.host.call("session.compact", { session: sessionID, id })
      return data({ id, sessionID, time: { created: Date.now() }, type: "compaction", delivery: input.delivery ?? "steer", payload: {} })
    }
    case "GET inbox":
      return data(
        await withSessionViewFallback(
          context.host,
          "session.inbox",
          sessionID,
          () => context.host.call("session.inbox", { id: sessionID }),
          (view) => view.queued,
        ),
      )
  }
  const inbox = rest.match(/^inbox\/([^/]+)$/)
  if (inbox && (method === "PATCH" || method === "DELETE")) {
    const id = decodeSegment(inbox[1]!)
    if (method === "PATCH") {
      const input = await body<{ delivery?: unknown }>(session.request)
      if (input.delivery === "queue") {
        throw badRequest("Steered prompts cannot be moved back to the queue")
      }
      if (input.delivery !== "steer") {
        throw badRequest('delivery must be "steer" or "queue"')
      }
    }
    const done = await context.host.call("session.dequeue", { session: sessionID, id, action: method === "DELETE" ? "cancel" : "steer" })
    if (!done) throw notFound("MessageNotFoundError", "That prompt is no longer queued", { sessionID, messageID: id })
    return noContent()
  }
  return undefined
}

interface Send {
  id?: string | null
  text: string
  files?: ReadonlyArray<PromptFile>
  delivery?: Delivery | null
}

async function send(context: Context, route: SessionRoute, input: Send) {
  context.watchSession(route.sessionID)
  const id = input.id ?? `msg_${crypto.randomUUID()}`
  const delivery: Delivery = input.delivery ?? "steer"
  const directory =
    input.files && input.files.length > 0
      ? (
          await withSessionViewFallback(
            context.host,
            "session.info",
            route.sessionID,
            () => context.host.call("session.info", { id: route.sessionID }),
            (view) => view.info,
          )
        ).location.directory
      : context.directory
  const { files, shown } = await promptFiles({ files: input.files ?? [], directory, attachmentsDir: context.attachmentsDir })
  await context.host.call("session.prompt", { session: route.sessionID, id, text: input.text, files, shown, delivery })
  const payload = { text: input.text, ...(shown.length > 0 ? { files: shown } : {}) }
  return { id, sessionID: route.sessionID, time: { created: Date.now() }, type: "user" as const, delivery, payload }
}
