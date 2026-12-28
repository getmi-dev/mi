// A scripted harness for tests: records what Mi sends it, and lets the test emit its events.
import type { Driver, DriverHost, DriverSession, HarnessStatus, NativeMessage, Prompt, StartInput } from "../src/driver"
import { flush } from "./fixture"

export class FakeSession implements DriverSession {
  nativeId: string | undefined
  readonly prompts: Prompt[] = []
  interrupted = 0
  readonly stoppedSubagents: string[] = []
  closed = false
  constructor(
    readonly input: StartInput,
    readonly host: DriverHost,
  ) {
    this.nativeId = input.resume
  }
  async prompt(prompt: Prompt) {
    this.prompts.push(prompt)
  }
  async compact(id: string) {
    this.prompts.push({ id, text: "/compact", files: [] })
  }
  async interrupt() {
    this.interrupted++
  }
  async stopSubagent(id: string) {
    this.stoppedSubagents.push(id)
  }
  async configure(_input: Parameters<DriverSession["configure"]>[0]) {}
  async close() {
    this.closed = true
  }
  /** Names the native session, as a harness does on its first turn. */
  named(id: string) {
    this.nativeId = id
    this.host.emit({ type: "native", id })
  }
}

export class FakeDriver implements Driver {
  capabilities?: { rewind?: boolean; forkAt?: boolean }
  limits?: Driver["limits"]
  readonly sessions: FakeSession[] = []
  readonly forks: Array<{ id: string; upTo?: string }> = []
  native: NativeMessage[] = []
  constructor(
    readonly id = "fake",
    readonly name = "Fake",
  ) {}
  known(): HarnessStatus {
    return { installed: true, models: [{ id: "m1", name: "M1" }], defaultModel: "m1", checkedAt: 0 }
  }
  async status() {
    return { ...this.known(), checkedAt: Date.now() }
  }
  start(input: StartInput, host: DriverHost) {
    const session = new FakeSession(input, host)
    this.sessions.push(session)
    return session
  }
  async fork(input: { id: string; upTo?: string }) {
    this.forks.push(input)
    return `${input.id}-fork`
  }
  async listNative(input: { directory?: string }) {
    return [{ id: "native-1", title: "Old work", directory: input.directory ?? "/elsewhere", updated: 1 }]
  }
  async readNative() {
    return this.native
  }
  get last() {
    return this.sessions.at(-1)!
  }
}

/** Flushes pending microtasks/macrotasks (or waits `ms` when testing an explicit timer). */
export const settle = (ms?: number) => (ms === undefined ? flush() : new Promise((resolve) => setTimeout(resolve, ms)))
