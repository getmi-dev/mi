import type { SessionMessageAssistant, SessionMessageInfo } from "../client"

export namespace SessionTurn {
  export interface Options {
    readonly index?: number
    readonly legacy?: boolean
  }

  /** Milliseconds from the prompt that started the turn until `message` completed, or 0 while it runs. */
  export function duration(
    messages: ReadonlyArray<SessionMessageInfo>,
    message: SessionMessageAssistant,
    options: Options = {},
  ): number {
    if (message.time.completed === undefined) return 0
    const index = options.index ?? messages.findIndex((item) => item.id === message.id)
    const input = messages[inputIndex(messages, index === -1 ? messages.length : index, options.legacy ?? legacy(messages))]
    return Math.max(0, message.time.completed - (input?.time.created ?? message.time.created))
  }

  /** Output and reasoning tokens per second while the provider streamed them, or undefined until every step has streamed. */
  export function tokensPerSecond(
    messages: ReadonlyArray<SessionMessageInfo>,
    message: SessionMessageAssistant,
    options: Options = {},
  ): number | undefined {
    const steps = turnSteps(messages, message, options)
    const durations = steps.flatMap((step) =>
      step.time.streamed === undefined
        ? []
        : [Math.max(0, step.time.streamed - (step.time.firstToken ?? step.time.created))],
    )
    if (steps.length === 0 || durations.length !== steps.length) return undefined
    const output = steps.reduce((total, step) => total + (step.tokens?.output ?? 0) + (step.tokens?.reasoning ?? 0), 0)
    const total = durations.reduce((sum, value) => sum + value, 0)
    if (output <= 0 || total <= 0) return undefined
    return output / (total / 1_000)
  }

  export function legacy(messages: ReadonlyArray<SessionMessageInfo>): boolean {
    return !messages.some((message) => message.type === "idle")
  }

  function turnSteps(
    messages: ReadonlyArray<SessionMessageInfo>,
    message: SessionMessageAssistant,
    options: Options,
  ): SessionMessageAssistant[] {
    const index = options.index ?? messages.findIndex((item) => item.id === message.id)
    const end = index === -1 ? messages.length : index + 1
    const start = inputIndex(messages, end, options.legacy ?? legacy(messages))
    return messages.slice(start + 1, end).filter((item): item is SessionMessageAssistant => item.type === "assistant")
  }

  function inputIndex(messages: ReadonlyArray<SessionMessageInfo>, end: number, isLegacy: boolean): number {
    let input = -1
    for (let index = end - 1; index >= 0; index--) {
      const message = messages[index]!
      if (message.type === "idle") return input
      if (message.type !== "user" && message.type !== "synthetic") continue
      if (isLegacy) return index
      input = index
    }
    return input
  }
}
