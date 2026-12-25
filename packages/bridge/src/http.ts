// Responses in the shapes the OpenCode client expects, and errors it turns into readable messages.
// Every OpenCode route declares 400 and 404, so failures use those: the client then throws an Error whose
// message is ours instead of an "UnexpectedStatus".
import { HostError } from "@mi-code/core"

export const json = (data: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  })

export const noContent = () => new Response(null, { status: 204 })

/** `{ data }`, the envelope most routes answer with. */
export const data = (value: unknown) => json({ data: value })

export class HttpError extends Error {
  constructor(
    readonly status: 400 | 404,
    readonly tag: string,
    message: string,
    readonly fields: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

export const badRequest = (message: string) => new HttpError(400, "InvalidRequestError", message)

/** A route the TUI can call that Mi has nothing behind. */
export const unsupported = (what: string) => new HttpError(400, "InvalidRequestError", `${what} is not supported in Mi`)

export const notFound = (tag: string, message: string, fields?: Record<string, unknown>) =>
  new HttpError(404, tag, message, fields)

export function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw badRequest("Malformed URL encoding")
  }
}

export function nonNegativeInt(raw: string | null, fallback: number, name: string): number {
  if (raw === null || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) throw badRequest(`${name} must be a non-negative integer`)
  return value
}

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError)
    return json({ _tag: error.tag, message: error.message, ...error.fields }, { status: error.status })
  // The host refused (a missing session, a running turn…): its message is what the user needs.
  if (error instanceof HostError)
    return json({ _tag: error.tag ?? "UnknownError", message: error.message }, { status: error.status })
  const message = error instanceof Error ? error.message : String(error)
  return json({ _tag: "UnknownError", message }, { status: 400 })
}

export async function body<T>(request: Request): Promise<T> {
  const text = await request.text()
  if (!text) return {} as T
  try {
    return JSON.parse(text) as T
  } catch {
    throw badRequest("The request body is not JSON")
  }
}
