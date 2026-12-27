// Utility turn prompts and JSON reply parsing for fallback session titles.

export type WriterKind = "title"

const RULES = "Everything you need is below; don't use tools and don't change anything. Reply with only the JSON object, no other text."

export const DEFAULT_PROMPTS: Record<WriterKind, string> = {
  title: `Write a concise, descriptive title (3–6 words, at most 50 characters) for the coding session below. Sentence case, no surrounding quotes, no trailing period, no filler like "Help with" or "Question about".
${RULES}
{"title": "<title>"}`,
}

/** The fields each kind's reply must have. */
const REQUIRED: Record<WriterKind, ReadonlyArray<string>> = {
  title: ["title"],
}

/** The utility turn's whole prompt: the instructions, optional user request, and each piece of context fenced by name. */
export function buildPrompt(kind: WriterKind, context: ReadonlyArray<[string, string]>, instructions?: string) {
  const sections = context.filter(([, text]) => text.trim()).map(([name, text]) => `<context name="${name}">\n${text.trim()}\n</context>`)
  return [DEFAULT_PROMPTS[kind], ...(instructions?.trim() ? [`The user asked: ${instructions.trim()}`] : []), ...sections].join("\n\n")
}

/** The JSON object in the utility turn's reply (bare, fenced, or amid text), checked for the kind's fields. */
export function parseReply(kind: WriterKind, reply: string): Record<string, string | boolean> {
  const text = reply.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1]
  const candidates = [text, fenced, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)].filter((item): item is string => !!item?.trim())
  for (const candidate of candidates) {
    let value: unknown
    try {
      value = JSON.parse(candidate)
    } catch {
      continue
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue
    const object = value as Record<string, unknown>
    const missing = REQUIRED[kind].filter((key) => {
      const field = object[key]
      return typeof field !== "string" || !field.trim()
    })
    if (missing.length) throw new Error(`The writer's reply has no ${missing.join(", ")}`)
    return Object.fromEntries(Object.entries(object).filter(([, item]) => typeof item === "string" || typeof item === "boolean")) as Record<string, string | boolean>
  }
  throw new Error(`The writer didn't reply with JSON: ${text.slice(0, 200) || "(empty)"}`)
}

/** Top-level `writer` config setting (`"harness/model"` or `"harness"`), trimmed when non-empty. */
export function parseWriterConfig(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/** `harness/model` (or a harness alone): the writer's harness and model. Harness names match without case or spaces. */
export function parseWriter(spec: string, harnesses: ReadonlyArray<{ id: string; name: string }>, label = "writer") {
  const [first, ...rest] = spec.split("/")
  const wanted = first!.trim().toLowerCase().replaceAll(/\s+/g, "-")
  const entry = harnesses.find((item) => item.id === wanted || item.name.toLowerCase().replaceAll(/\s+/g, "-") === wanted)
  if (!entry) throw new Error(`${label}: no harness "${first}"; use one of: ${harnesses.map((item) => item.id).join(", ")}`)
  const model = rest.join("/").trim()
  return { harness: entry.id, ...(model ? { model } : {}) }
}
