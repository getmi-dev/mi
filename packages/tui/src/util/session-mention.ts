// Match complete generated IDs only, including while an assistant is streaming one.
const pattern = /(?<![\w/:@-])(?:@session:)?(ses_[A-Za-z0-9]{26})(?![\w/-])/g

export interface SessionMention {
  readonly id: string
  readonly text: string
  readonly start: number
  readonly end: number
}

export function sessionMentions(text: string): SessionMention[] {
  return Array.from(text.matchAll(pattern), (match) => ({
    id: match[1]!,
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }))
}

export function parseSessionMention(text: string): { readonly id: string } | undefined {
  const match = sessionMentions(text)[0]
  return match?.text === text ? { id: match.id } : undefined
}

/** Parses a direct session ID query (raw `ses_...` or `@session:ses_...`) for lookup inputs. */
export function parseSessionID(text: string): string | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const mention = parseSessionMention(trimmed)
  if (mention) return mention.id
  if (trimmed.length > 20 && trimmed.startsWith("ses_") && !/\s/.test(trimmed)) return trimmed
  return undefined
}

export function serializeSessionMention(mention: { readonly id: string }): string {
  return `@session:${mention.id}`
}
