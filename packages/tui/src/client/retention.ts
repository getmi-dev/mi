// Session hydration retention and context-usage helpers.
import { createEffect, untrack, type Accessor } from "solid-js"
import type { SessionInfo, SessionMessageAssistant, SessionMessageInfo } from "./types"

export function lastAssistantWithUsage(
  messages: ReadonlyArray<SessionMessageInfo>,
  boundary?: string,
): (SessionMessageAssistant & { tokens: NonNullable<SessionMessageAssistant["tokens"]> }) | undefined {
  const boundaryIndex = boundary ? messages.findIndex((message) => message.id === boundary) : -1
  if (boundary && boundaryIndex === -1) return undefined
  const end = boundaryIndex === -1 ? messages.length : boundaryIndex
  const compactionIndex = messages.findLastIndex(
    (message, index) => message.type === "compaction" && message.status === "completed" && index < end,
  )
  return messages.findLast(
    (message, index) =>
      message.type === "assistant" && message.tokens !== undefined && index > compactionIndex && index < end,
  ) as (SessionMessageAssistant & { tokens: NonNullable<SessionMessageAssistant["tokens"]> }) | undefined
}

export function createSessionRetention(input: {
  session: {
    list(): SessionInfo[]
    root(sessionID: string): string
    evict(sessionID: string): void
    message?: { list(sessionID: string): SessionMessageInfo[] }
  }
  current: Accessor<string | undefined>
  keep: Accessor<readonly string[]>
  limit: number
}) {
  let previous: string | undefined
  let recent: string[] = []
  let evicted = new Map<string, string>()

  createEffect(() => {
    const viewed = input.current()
    const current = viewed === undefined ? undefined : input.session.root(viewed)
    const keep = new Set(input.keep().map((id) => input.session.root(id)))
    recent = [
      ...new Set([
        ...(viewed !== previous && current !== undefined ? [current] : []),
        ...recent.map((id) => input.session.root(id)),
      ]),
    ]
    previous = viewed
    const retained = new Set([...keep, ...recent.filter((id) => !keep.has(id)).slice(0, input.limit)])
    if (current !== undefined) retained.add(current)
    recent = recent.filter((id) => retained.has(id))

    const count = (id: string) => untrack(() => input.session.message?.list(id).length ?? 0)
    const excluded = new Map<string, string>(
      input.session.list().flatMap((session) => {
        const root = input.session.root(session.id)
        return retained.has(root) ? [] : [[session.id, root] as const]
      }),
    )
    const roots = new Set(
      [...excluded].filter(([id, root]) => evicted.get(id) !== `${root}:${count(id)}`).map(([, root]) => root),
    )
    untrack(() => roots.forEach((root) => input.session.evict(root)))
    evicted = new Map([...excluded].map(([id, root]) => [id, `${root}:${count(id)}`]))
  })
}
