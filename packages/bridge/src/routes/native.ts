// The harnesses' own sessions, for `/sessions`: `POST /api/rpc/mi.native/<method>` with `{ input }`, answered with
// `{ output }`. `list` names the sessions Mi doesn't have yet; `import` makes one a Mi session that continues it.
import path from "node:path"
import { belongsToProject, type Handler } from "../context"
import { badRequest, body, decodeSegment, json } from "../http"

const PATH = "/api/rpc/mi.native/"

export const native: Handler = async (context, route) => {
  if (route.method !== "POST" || !route.pathname.startsWith(PATH)) return undefined
  const method = decodeSegment(route.pathname.slice(PATH.length))
  const input =
    (await body<{ input?: { directory?: unknown; all?: unknown; harness?: unknown; id?: unknown; title?: unknown } }>(route.request))
      .input ?? {}
  switch (method) {
    case "list": {
      if (input.directory !== undefined && typeof input.directory !== "string") {
        throw badRequest("directory must be a string")
      }
      const sessions = await context.host.call("native.list", input.all ? {} : { directory: input.directory ?? context.directory })
      return json({ output: { sessions } })
    }
    case "import": {
      if (
        typeof input.harness !== "string" ||
        !input.harness.trim() ||
        typeof input.id !== "string" ||
        !input.id.trim() ||
        typeof input.directory !== "string" ||
        !input.directory.trim()
      ) {
        throw badRequest("harness, id and directory are required")
      }
      const directory = path.resolve(input.directory)
      const info = await context.host.call("native.import", {
        harness: input.harness,
        id: input.id,
        directory,
        ...(typeof input.title === "string" && input.title ? { title: input.title } : {}),
        ...(belongsToProject(context, directory) ? { project: context.directory } : {}),
        mode: context.mode,
      })
      context.useHarness(input.harness)
      return json({ output: { session: info } })
    }
  }
  throw badRequest(`Unknown method ${method}`)
}
