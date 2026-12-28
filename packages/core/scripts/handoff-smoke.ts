// Live: a session handed between two ready harnesses under a temporary MI_HOME — the second harness gets what the
// first did, an undo of an edit restores the file, and the first harness resumes with only what's new.
// Set HARNESS_A=<id> / HARNESS_B=<id> (and optional MODEL_A / MODEL_B) to pick specific harnesses.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { HostClient } from "../src/client"
import { miDirs } from "../src/dirs"

const miHome = mkdtempSync(path.join(os.tmpdir(), "mi-home-"))
const project = mkdtempSync(path.join(os.tmpdir(), "mi-handoff-"))
process.env.MI_HOME = miHome
writeFileSync(path.join(project, "notes.txt"), "one\n")

const client = new HostClient({
  dirs: miDirs(),
  build: "smoke",
  command: { command: process.execPath, args: [path.join(import.meta.dir, "../src/host.ts")] },
})

let finished = Promise.withResolvers<{ ok: boolean; error?: string }>()
client.onEvents((events) => {
  for (const event of events) {
    if (event.type === "session.execution.succeeded") finished.resolve({ ok: true })
    if (event.type === "session.execution.failed")
      finished.resolve({ ok: false, error: (event.data as { error?: { message?: string } })?.error?.message ?? "failed" })
  }
})

let failed = false
try {
  await client.connect()
  const harnesses = await client.call("harness.list")
  const checked = await Promise.all(
    harnesses.filter((h) => h.status.installed).map((h) => client.call("harness.check", { id: h.id }).catch(() => h)),
  )
  const ready = checked.filter((h) => h.status.installed && h.status.signedIn !== false && !h.status.problem)
  const first = process.env.HARNESS_A ? ready.find((h) => h.id === process.env.HARNESS_A) : ready[0]
  const second = process.env.HARNESS_B ? ready.find((h) => h.id === process.env.HARNESS_B) : ready.find((h) => h.id !== first?.id)
  if (!first || !second) {
    throw new Error(`handoff-smoke needs two ready harnesses (found: ${ready.map((h) => h.id).join(", ") || "none"})`)
  }
  const modelA = process.env.MODEL_A || first.status.defaultModel || first.status.models[0]?.id || "default"
  const modelB = process.env.MODEL_B || second.status.defaultModel || second.status.models[0]?.id || "default"
  console.log(`handoff: ${first.id} (${modelA}) <-> ${second.id} (${modelB})`)

  const session = (await client.call("session.create", { directory: project, harness: first.id, model: modelA, mode: "full-access" })).id
  const turn = async (id: string, text: string) => {
    finished = Promise.withResolvers()
    await client.call("session.prompt", { session, id, text, files: [], delivery: "steer" })
    const outcome = await finished.promise
    if (!outcome.ok) throw new Error(`${id} failed: ${outcome.error}`)
    const view = await client.call("session.view", { id: session })
    const last = [...view.messages].reverse().find((message) => message.type === "assistant") as
      | { type: string; content?: Array<{ type: string; text?: string }> }
      | undefined
    const reply = last?.content?.filter((part) => part.type === "text").map((part) => part.text).join(" ") ?? ""
    console.log(`[${id}] ${view.info.model?.providerID}: ${reply.replace(/\s+/g, " ").slice(0, 160)}`)
    return { view, reply }
  }

  await turn("msg_1", "Remember the code word: zebra. Reply only: ok")
  await client.call("session.model", { session, harness: second.id, model: modelB })
  const t2 = await turn("msg_2", "What is the code word? Reply with just the word.")
  console.log("notice:", JSON.stringify(t2.view.messages.find((message) => message.type === "system")))
  if (!t2.reply.toLowerCase().includes("zebra")) throw new Error(`second harness missed handoff code word: ${t2.reply}`)

  await turn("msg_3", "Append a line 'two' to notes.txt. Then reply: done")
  const edited = readFileSync(path.join(project, "notes.txt"), "utf8")
  console.log("file after second harness edit:", JSON.stringify(edited))
  if (!edited.includes("two")) throw new Error(`expected notes.txt to contain 'two', got ${JSON.stringify(edited)}`)

  await client.call("session.revert.stage", { session, message: "msg_3", files: true })
  await client.call("session.revert.commit", { session })
  const restored = readFileSync(path.join(project, "notes.txt"), "utf8")
  console.log("file after undo:", JSON.stringify(restored))
  if (restored !== "one\n") throw new Error(`expected undo to restore notes.txt to "one\\n", got ${JSON.stringify(restored)}`)

  await turn("msg_4", "Remember a second word: giraffe. Reply only: ok")
  await client.call("session.model", { session, harness: first.id, model: modelA })
  const t5 = await turn("msg_5", "What are the two words (first and second)? One short line.")
  if (!t5.reply.toLowerCase().includes("zebra") || !t5.reply.toLowerCase().includes("giraffe")) {
    throw new Error(`resumed first harness missed context: ${t5.reply}`)
  }
  console.log("messages:", t5.view.messages.map((message) => message.type).join(","))
} catch (error) {
  failed = true
  console.error("handoff-smoke failed:", error instanceof Error ? error.message : String(error))
} finally {
  await client.call("host.restart").catch(() => {})
  client.close()
  rmSync(miHome, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
