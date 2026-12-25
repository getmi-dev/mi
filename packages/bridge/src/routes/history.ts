// Undo, redo and fork, and the session's changes as a diff. Undo is staged first (the TUI hides the messages from
// the undone prompt on, and redo clears it); the next prompt, or an explicit commit, applies it: the files the undone
// turns changed go back to how they were, and the transcript is cut.
import { parsePatch } from "@mi-code/core"
import { sessionRoute, type Handler } from "../context"
import { badRequest, body, data, noContent } from "../http"

export const history: Handler = async (context, route) => {
  const session = sessionRoute(route)
  if (!session) return undefined
  const { host } = context
  const id = session.sessionID
  switch (`${session.method} ${session.rest}`) {
    case "POST revert/stage": {
      const input = await body<{ messageID?: unknown; files?: unknown }>(session.request)
      if (typeof input.messageID !== "string" || !input.messageID.trim()) throw badRequest("messageID is required")
      if (input.files !== undefined && typeof input.files !== "boolean") throw badRequest("files must be a boolean")
      const messageID = input.messageID.trim()
      await host.call("session.revert.stage", { session: id, message: messageID, files: input.files ?? true })
      return data({ messageID })
    }
    case "DELETE revert":
      await host.call("session.revert.clear", { session: id })
      return noContent()
    case "POST revert/commit":
      await host.call("session.revert.commit", { session: id })
      return noContent()
    case "POST fork": {
      const input = await body<{ before?: string }>(session.request)
      return data(await host.call("session.fork", { session: id, ...(input.before ? { before: input.before } : {}) }))
    }
    case "GET diff":
      return data(parsePatch(await host.call("session.diff", { session: id })))
  }
  return undefined
}
