// Turns the difference between two session views into the OpenCode events the TUI's data store applies.
// Messages that didn't change are the same objects in both views, so long transcripts diff cheaply.
// Appends stream as fine-grained events. Anything else (an earlier part rewritten, a message removed or
// reordered) truncates the transcript at the first difference and replays the rest.
import type {
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
} from "@opencode/client"
import type { SessionView } from "./view"

export interface CoreEvent {
  /** Set when the TUI derives a message ID from the event's (`evt_x` → `msg_x`). */
  readonly id?: string
  readonly type: string
  readonly data: Record<string, unknown>
  /** Set on location-scoped events (catalogs, VCS); the TUI ignores those without it. */
  readonly location?: { readonly directory: string }
}

type Part = SessionMessageAssistant["content"][number]
type Assistant = SessionMessageAssistant
type Tool = SessionMessageAssistantTool

const EMPTY_TOKENS = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

export function diffSession(prev: SessionView | undefined, next: SessionView): CoreEvent[] {
  const sessionID = next.info.id
  const events: CoreEvent[] = []
  const emit = (type: string, data: Record<string, unknown>) => events.push({ type, data: { sessionID, ...data } })

  if (!prev) {
    emit("session.created", {
      projectID: next.info.projectID,
      location: next.info.location,
      slug: sessionID,
      title: next.info.title,
      agent: next.info.agent,
      model: next.info.model,
      version: "mi",
    })
  } else if (prev.info.title !== next.info.title && next.info.title) {
    emit("session.renamed", { title: next.info.title })
  }
  if (prev && prev.info.agent !== next.info.agent && next.info.agent)
    emit("session.agent.selected", { agent: next.info.agent, previous: prev.info.agent })
  if (
    prev &&
    next.info.model &&
    (prev.info.model?.providerID !== next.info.model.providerID ||
      prev.info.model?.id !== next.info.model.id ||
      prev.info.model?.variant !== next.info.model.variant)
  )
    emit("session.model.selected", { model: next.info.model, previous: prev.info.model })

  if (prev && prev.info.location.directory !== next.info.location.directory)
    emit("session.moved", { location: next.info.location, projectID: next.info.projectID })
  if (prev && !prev.info.time.archived && next.info.time.archived) emit("session.archived", {})
  if (prev?.info.time.archived && !next.info.time.archived) emit("session.unarchived", {})
  if (prev && prev.info.metadata !== next.info.metadata && JSON.stringify(prev.info.metadata) !== JSON.stringify(next.info.metadata))
    emit("session.metadata.updated", { metadata: next.info.metadata ?? {} })
  if (prev && (prev.info.cost !== next.info.cost || !sameTokens(prev.info.tokens, next.info.tokens)))
    emit("session.usage.updated", { cost: next.info.cost, tokens: next.info.tokens })
  if (prev && prev.info.revert !== next.info.revert && JSON.stringify(prev.info.revert) !== JSON.stringify(next.info.revert)) {
    if (next.info.revert) emit("session.revert.staged", { revert: next.info.revert })
    else emit("session.revert.cleared", {})
  }

  if (!prev?.busy && next.busy) emit("session.execution.started", {})

  diffMessages(prev?.messages ?? [], next.messages, (event) => events.push(withSession(sessionID, event)))
  diffQueue(prev, next, emit)

  const prevPermissions = new Set(prev?.permissions.map((request) => request.id))
  const nextPermissions = new Set(next.permissions.map((request) => request.id))
  for (const request of next.permissions)
    if (!prevPermissions.has(request.id)) events.push({ type: "permission.asked", data: { ...request } })
  for (const request of prev?.permissions ?? [])
    if (!nextPermissions.has(request.id)) emit("permission.replied", { requestID: request.id, reply: "once" })

  const prevForms = new Set(prev?.forms.map((form) => form.id))
  const nextForms = new Set(next.forms.map((form) => form.id))
  // OpenCode's client applies form events only when they name a location; without one a question asked mid-session
  // never reaches the TUI.
  const location = { directory: next.info.location.directory }
  for (const form of next.forms)
    if (!prevForms.has(form.id)) events.push({ type: "form.created", data: { form }, location })
  for (const form of prev?.forms ?? [])
    if (!nextForms.has(form.id)) events.push({ type: "form.replied", data: { sessionID, id: form.id }, location })

  // Background commands, as OpenCode lists its shells.
  const shells = new Set(prev?.shells.map((shell) => shell.id))
  for (const shell of next.shells)
    if (!shells.has(shell.id)) events.push({ type: "shell.created", data: { info: shell }, location })
  const still = new Set(next.shells.map((shell) => shell.id))
  for (const shell of prev?.shells ?? [])
    if (!still.has(shell.id)) events.push({ type: "shell.exited", data: { id: shell.id, status: "exited" }, location })

  if (prev?.busy && !next.busy) {
    const outcome = next.info.outcome
    if (outcome === "failed")
      emit("session.execution.failed", { error: { type: "provider", message: lastError(next) ?? "The run failed" } })
    else if (outcome === "interrupted") emit("session.execution.interrupted", { reason: "user" })
    else emit("session.execution.succeeded", {})
  }
  return events
}

function lastError(view: SessionView) {
  for (const message of view.messages.toReversed())
    if (message.type === "assistant" && message.error) return message.error.message
  return undefined
}

interface MessageEvent {
  readonly id?: string
  readonly type: string
  readonly data: Record<string, unknown>
}
type Emit = (event: MessageEvent) => void

const withSession = (sessionID: string, event: MessageEvent): CoreEvent => ({
  ...event,
  data: { sessionID, ...event.data },
})

/** The event whose ID the TUI turns into `messageID` (`SessionMessage.ID.fromEvent`). */
const eventID = (messageID: string) => messageID.replace(/^msg_/, "evt_")

function diffQueue(prev: SessionView | undefined, next: SessionView, emit: (type: string, data: Record<string, unknown>) => void) {
  if (!prev?.queued.length && !next.queued.length) return
  const before = new Map(prev?.queued.map((item) => [item.id, item]))
  const after = new Set(next.queued.map((item) => item.id))
  for (const item of next.queued) {
    const old = before.get(item.id)
    if (old && old.delivery === item.delivery && JSON.stringify(old.payload) === JSON.stringify(item.payload)) continue
    emit("session.inbox.enqueued", { inboxID: item.id, item: { type: "user", delivery: item.delivery, payload: item.payload } })
  }
  // A prompt that left the queue either started (its message arrives) or was cancelled.
  if (before.size === 0) return
  const delivered = new Set([...next.messages.map((message) => message.id), ...next.started])
  for (const id of before.keys())
    if (!after.has(id) && !delivered.has(id)) emit("session.inbox.cancelled", { inboxID: id })
}

// Idle markers are written by the TUI itself when an execution ends, so they never need events.
const transcript = (messages: ReadonlyArray<SessionMessageInfo>) =>
  messages.some((message) => message.type === "idle") ? messages.filter((message) => message.type !== "idle") : messages

function sameTokens(a: SessionView["info"]["tokens"], b: SessionView["info"]["tokens"]) {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.reasoning === b.reasoning &&
    a.cache.read === b.cache.read &&
    a.cache.write === b.cache.write
  )
}

function diffMessages(prevAll: ReadonlyArray<SessionMessageInfo>, nextAll: ReadonlyArray<SessionMessageInfo>, emit: Emit) {
  if (prevAll === nextAll) return
  const prev = transcript(prevAll)
  const next = transcript(nextAll)
  let start = 0
  for (; start < prev.length; start++) {
    const before = prev[start]!
    const after = next[start]
    if (!after || after.id !== before.id || !appendable(before, after)) break
  }
  if (start < prev.length) {
    // The kept prefix may still have grown; the first diverging message is cut and replayed whole.
    for (let index = 0; index < start; index++) updateMessage(prev[index]!, next[index]!, emit)
    const cut = prev[start]!
    emit({ type: "session.revert.committed", data: { to: cut.id } })
    for (const message of next.slice(start)) addMessage(message, emit)
    return
  }
  for (let index = 0; index < prev.length; index++) updateMessage(prev[index]!, next[index]!, emit)
  for (const message of next.slice(prev.length)) addMessage(message, emit)
}

/** Whether `after` only extends `before`, so events can bring the TUI from one to the other. */
function appendable(before: SessionMessageInfo, after: SessionMessageInfo): boolean {
  if (before === after) return true
  if (before.type !== after.type) return false
  // A running compaction ends with its summary.
  if (before.type === "compaction" && before.status === "running") return true
  if (before.type !== "assistant" || after.type !== "assistant") return JSON.stringify(before) === JSON.stringify(after)
  if (after.content.length < before.content.length) return false
  return before.content.every((part, index) => partAppendable(part, after.content[index]!, index, before, after))
}

function partAppendable(before: Part, after: Part, index: number, prevMessage: Assistant, nextMessage: Assistant) {
  if (before === after) return true
  if (before.type !== after.type) return false
  // The TUI keeps a tool part's name, input and settled shell as initially emitted, so changes to them replay the message.
  if (before.type === "tool" && after.type === "tool")
    return (
      before.id === after.id &&
      before.name === after.name &&
      shellOf(after) === shellOf(before) &&
      (toolInput(before) === toolInput(after) || JSON.stringify(toolInput(before)) === JSON.stringify(toolInput(after)))
    )
  if (before.type === "text" || before.type === "reasoning") {
    const afterText = (after as { text: string }).text
    if (afterText === before.text) return true
    // Only the latest part of a kind can stream, since the TUI edits the last text or reasoning part.
    const kind = before.type
    const lastOfKind = (message: Assistant) => message.content.findLastIndex((part) => part.type === kind)
    return lastOfKind(prevMessage) === index && lastOfKind(nextMessage) === index && afterText.startsWith(before.text)
  }
  return false
}

const shellOf = (part: Tool) => (part.state.status === "completed" ? part.state.metadata?.shellID : undefined)
const toolInput = (part: Tool) => (part.state.status === "streaming" ? {} : part.state.input)

function addMessage(message: SessionMessageInfo, emit: Emit) {
  const send = (type: string, data: Record<string, unknown>) => emit({ type, data })
  switch (message.type) {
    case "user":
      send("session.inbox.enqueued", {
        inboxID: message.id,
        item: {
          type: "user",
          delivery: "steer",
          payload: { text: message.text, ...(message.files ? { files: message.files } : {}) },
        },
      })
      send("session.inbox.delivered", { inboxID: message.id })
      return
    case "assistant": {
      send("session.step.started", {
        assistantMessageID: message.id,
        agent: message.agent,
        model: message.model,
        started: message.time.created,
      })
      const empty = { ...message, content: [] } as Assistant
      updateAssistant(empty, message, send)
      return
    }
    case "system":
      emit({
        id: eventID(message.id),
        type: "session.synthetic",
        data: { text: message.text, description: message.description },
      })
      return
    case "shell": {
      const shell = message as unknown as Shell
      emit({ id: `evt_sh_${shell.shellID}`, type: "session.shell.started", data: { shell: shellInfo(shell) } })
      if (shell.status !== "running") updateMessage({ ...message, status: "running" } as SessionMessageInfo, message, emit)
      return
    }
    case "compaction":
      // Started carries the TUI's request ID, so its queued row becomes this message.
      emit({
        id: eventID(message.id),
        type: "session.compaction.started",
        data: { inputID: message.id, reason: message.reason },
      })
      updateMessage({ ...message, status: "running", summary: "" } as SessionMessageInfo, message, emit)
      return
    default:
      return
  }
}

function updateMessage(before: SessionMessageInfo, after: SessionMessageInfo, emit: Emit) {
  if (before === after) return
  const send = (type: string, data: Record<string, unknown>) => emit({ type, data })
  if (before.type === "assistant" && after.type === "assistant") updateAssistant(before, after, send)
  if (before.type === "shell" && after.type === "shell") {
    const shell = after as unknown as Shell
    if ((before as unknown as Shell).status === "running" && shell.status !== "running")
      send("session.shell.ended", { shell: shellInfo(shell), output: shell.output })
  }
  if (before.type === "compaction" && after.type === "compaction" && before.status === "running") {
    if (after.status === "completed") send("session.compaction.ended", { reason: after.reason, text: after.summary })
    if (after.status === "failed") send("session.compaction.failed", { reason: after.reason, error: after.error })
  }
}

type Send = (type: string, data: Record<string, unknown>) => void

function updateAssistant(before: Assistant, after: Assistant, emit: Send) {
  const assistantMessageID = after.id
  // The TUI indexes text and reasoning parts by per-kind ordinal (`resolvePart` / `reduceSessionRows`), not content index.
  const ordinals = { text: 0, reasoning: 0 }
  after.content.forEach((part, index) => {
    const old = before.content[index]
    switch (part.type) {
      case "text": {
        const ordinal = ordinals.text++
        const previous = old?.type === "text" ? old.text : undefined
        if (previous === undefined) {
          emit("session.text.started", { assistantMessageID, ordinal })
          if (part.text) emit("session.text.delta", { assistantMessageID, ordinal, delta: part.text })
        } else if (part.text !== previous) {
          emit("session.text.delta", { assistantMessageID, ordinal, delta: part.text.slice(previous.length) })
        }
        return
      }
      case "reasoning": {
        const ordinal = ordinals.reasoning++
        const previous = old?.type === "reasoning" ? old : undefined
        if (!previous) {
          emit("session.reasoning.started", { assistantMessageID, ordinal })
          if (part.text) emit("session.reasoning.delta", { assistantMessageID, ordinal, delta: part.text })
        } else if (part.text !== previous.text) {
          emit("session.reasoning.delta", {
            assistantMessageID,
            ordinal,
            delta: part.text.slice(previous.text.length),
          })
        }
        if (part.time?.completed && !previous?.time?.completed)
          emit("session.reasoning.ended", { assistantMessageID, ordinal, text: part.text })
        return
      }
      case "tool":
        updateTool(old?.type === "tool" ? old : undefined, part, assistantMessageID, emit)
        return
    }
  })

  if (after.error && !before.error)
    emit("session.step.failed", { assistantMessageID, error: after.error })
  else if (after.time.completed && !before.time.completed) {
    // Close text streams, then the step.
    let textOrdinal = 0
    for (const part of after.content) {
      if (part.type === "text") emit("session.text.ended", { assistantMessageID, ordinal: textOrdinal++, text: part.text })
    }
    emit("session.step.ended", {
      assistantMessageID,
      finish: after.finish ?? "stop",
      cost: after.cost ?? 0,
      tokens: after.tokens ?? EMPTY_TOKENS,
    })
  }
}

function updateTool(before: Tool | undefined, after: Tool, assistantMessageID: string, emit: Send) {
  const base = { assistantMessageID, id: after.id }
  const input = after.state.status === "streaming" ? {} : after.state.input
  if (!before) {
    emit("session.tool.input.started", { ...base, name: after.name })
    emit("session.tool.called", { ...base, input, executed: true })
  }
  const was = before?.state.status ?? "running"
  if (after.state.status === "running") {
    const metadata = after.state.metadata
    if (before?.state.status === "running" && before.state.metadata !== metadata && JSON.stringify(before.state.metadata) !== JSON.stringify(metadata))
      emit("session.tool.progress", { ...base, metadata })
    return
  }
  if (after.state.status === was) return
  if (after.state.status === "completed")
    emit("session.tool.success", {
      ...base,
      content: after.state.content,
      metadata: after.state.metadata,
      executed: true,
    })
  else if (after.state.status === "error")
    emit("session.tool.failed", {
      ...base,
      error: after.state.error,
      ...(after.state.content ? { content: after.state.content } : {}),
      metadata: after.state.metadata,
      executed: true,
    })
}

interface Shell {
  shellID: string
  command: string
  cwd?: string
  status: string
  exit?: number
  output?: unknown
  time: { created: number }
}

const shellInfo = (shell: Shell) => ({
  id: shell.shellID,
  status: shell.status,
  command: shell.command,
  cwd: shell.cwd ?? "",
  shell: "sh",
  file: "",
  ...(shell.exit === undefined ? {} : { exit: shell.exit }),
  metadata: {},
  time: { started: shell.time.created },
})
