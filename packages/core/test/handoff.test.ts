// The handoff block and session_read's pages of the transcript.
import { describe, expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { countEntries, readTranscript, renderHandoff } from "../src/handoff"

const user = (text: string) => ({ id: `u-${text}`, type: "user", text, time: { created: 0 } }) as SessionMessageInfo
const reply = (text: string) =>
  ({
    id: `a-${text}`,
    type: "assistant",
    content: [
      { type: "text", text },
      { type: "tool", name: "bash", state: { status: "completed", input: { command: "ls" }, content: [{ type: "text", text: "listing" }] } },
    ],
  }) as unknown as SessionMessageInfo
const notice = { id: "n", type: "system", text: "Handed over", time: { created: 0 } } as SessionMessageInfo

describe("renderHandoff", () => {
  const messages = [user("one"), reply("two"), user("three"), reply("four")]

  test("large tool histories retain both the request and its correction without paging", () => {
    const history = [user("Clean timed out"), reply("investigating"), user("Keep the selection"), ...Array.from({ length: 60 }, () => reply("x".repeat(1500)))]
    const handed = renderHandoff(history, "Antigravity", 64000, 0)!
    expect(handed).toContain("[user]\nClean timed out")
    expect(handed).toContain("[user]\nKeep the selection")
    expect(handed).toContain("If more context is needed")
    expect(handed.length).toBeLessThan(65000)
  })

  test("points at session_read only when entries were left out and the harness can read them", () => {
    const short = renderHandoff(messages, "Other", 60, 5)!
    expect(short).toContain("oldest entries are left out")
    const omitted = Number(/the (\d+) oldest/.exec(short)![1])
    expect(short).toContain(`\`session_read\` tool, starting at \`before: ${5 + omitted}\``)
    expect(short.split("\n").filter((line) => line.includes("session_read"))).toHaveLength(1)
    expect(renderHandoff(messages, "Other", 60)).not.toContain("session_read")
    expect(renderHandoff(messages, "Other", undefined, 5)).not.toContain("session_read")
  })
})

describe("readTranscript", () => {
  test("numbers entries from the session's start, without tool output or Mi's notices", () => {
    const messages = [user("one"), notice, reply("two")]
    expect(countEntries(messages)).toBe(3)
    const page = readTranscript(messages)
    expect(page).toContain("#2 [tool bash] ls")
    expect(page).not.toContain("listing")
    expect(page).not.toContain("Handed over")
    expect(readTranscript(messages, { before: 1, query: "nothing" })).toContain('No entries matching "nothing" before #1.')
  })

  test("filtered pages skip gaps and stop after the last match", () => {
    const messages = [user("other"), user("first hit"), notice, reply("skip"), user("last hit")]
    const first = readTranscript(messages, { query: "HIT", limit: 1 })
    expect(first).toContain("#4 [user]\nlast hit")
    expect(first).toContain("before: 2")
    const last = readTranscript(messages, { query: "hit", limit: 1, before: 2 })
    expect(last).toContain("#1 [user]\nfirst hit")
    expect(last).toContain("start of the session")
  })

  test("a page cut short by the character budget resumes at the first omitted entry", () => {
    const messages = Array.from({ length: 10 }, (_, index) => user(index + "x".repeat(5000)))
    const page = readTranscript(messages)
    expect(page).toContain("before: 3")
    expect(page).not.toContain("#2 [user]")
    expect(readTranscript(messages, { before: 3 })).toContain("#2 [user]\n2")
  })

  test("the cursor in the handoff line reaches the first left-out entry", () => {
    const messages = [user("one"), reply("two"), user("three"), reply("four")]
    const seen = 2
    const handed = renderHandoff(messages.slice(seen), "Other", 30, countEntries(messages.slice(0, seen)))!
    expect(handed).toContain("before: 5")
    expect(handed).not.toContain("four")
    expect(readTranscript(messages, { before: 5, limit: 1 })).toContain("#4 [assistant]\nfour")
  })
})
