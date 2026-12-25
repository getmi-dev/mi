// Live: a session handed between Claude Code and Codex under a temporary MI_HOME — the second harness gets what the
// first did, an undo of a Codex turn restores its file and rewinds Codex, and Claude resumes with only what's new.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { HostClient } from "../src/client"
import { miDirs } from "../src/dirs"

process.env.MI_HOME = mkdtempSync(path.join(os.tmpdir(), "mi-home-"))
const project = mkdtempSync(path.join(os.tmpdir(), "mi-handoff-"))
writeFileSync(path.join(project, "notes.txt"), "one\n")
const client = new HostClient({ dirs: miDirs(), build: "smoke", command: { command: process.execPath, args: [path.join(import.meta.dir, "../src/host.ts")] } })
let finished = Promise.withResolvers<void>()
client.onEvents((events) => {
  for (const event of events) if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") finished.resolve()
})
const session = (await client.call("session.create", { directory: project, harness: "claude", model: "haiku", mode: "full-access" })).id
const turn = async (id: string, text: string) => {
  finished = Promise.withResolvers<void>()
  await client.call("session.prompt", { session, id, text, files: [], delivery: "steer" })
  await finished.promise
  const view = await client.call("session.view", { id: session })
  const last = view.messages.at(-1) as { type: string; content?: Array<{ type: string; text?: string }> }
  const reply = last.content?.filter((part) => part.type === "text").map((part) => part.text).join(" ") ?? ""
  console.log(`[${id}] ${view.info.model?.providerID}: ${reply.replace(/\s+/g, " ").slice(0, 160)}`)
  return view
}

await turn("msg_1", "Remember the code word: zebra. Reply only: ok")
await client.call("session.model", { session, harness: "codex", model: "gpt-5-codex", variant: "low" })
let view = await turn("msg_2", "What is the code word? Reply with just the word.")
console.log("notice:", JSON.stringify(view.messages.find((message) => message.type === "system")))
await turn("msg_3", "Use apply_patch to append a line 'two' to notes.txt. Then reply: done")
console.log("file after codex edit:", JSON.stringify(readFileSync(path.join(project, "notes.txt"), "utf8")))
await client.call("session.revert.stage", { session, message: "msg_3", files: true })
await client.call("session.revert.commit", { session })
console.log("file after undo:", JSON.stringify(readFileSync(path.join(project, "notes.txt"), "utf8")))
await turn("msg_4", "Did you change notes.txt in this conversation? Answer yes or no, one word.")
await client.call("session.model", { session, harness: "claude", model: "haiku" })
view = await turn("msg_5", "What is the code word, and what did I ask the other agent? One short line.")
console.log("messages:", view.messages.map((message) => message.type).join(","))
client.close()
process.exit(0)
