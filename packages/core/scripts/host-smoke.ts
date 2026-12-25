// Live: launches a host under a temporary MI_HOME, runs a Claude turn in a temp project, then undoes it.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { HostClient } from "../src/client"
import { miDirs } from "../src/dirs"

process.env.MI_HOME = mkdtempSync(path.join(os.tmpdir(), "mi-home-"))
const project = mkdtempSync(path.join(os.tmpdir(), "mi-project-"))
writeFileSync(path.join(project, "notes.txt"), "one\n")
const client = new HostClient({
  dirs: miDirs(),
  build: "smoke",
  command: { command: process.execPath, args: [path.join(import.meta.dir, "../src/host.ts")] },
  log: console.log,
})
const done = Promise.withResolvers<void>()
client.onEvents((events) => {
  for (const event of events) {
    if (!/delta/.test(event.type)) console.log("event", event.type, JSON.stringify(event.data).slice(0, 160))
    if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") done.resolve()
  }
})
const t0 = performance.now()
await client.connect()
console.log("connected ms", Math.round(performance.now() - t0))
const session = await client.call("session.create", { directory: project, harness: "claude", model: "haiku", mode: "full-access" })
await client.call("session.prompt", {
  session: session.id,
  id: "msg_smoke_1",
  text: "Append a line 'two' to notes.txt using the Edit tool, then say done.",
  files: [],
  delivery: "steer",
})
await done.promise
console.log("file after turn:", JSON.stringify(readFileSync(path.join(project, "notes.txt"), "utf8")))
console.log("diff:\n" + (await client.call("session.diff", { session: session.id })))
await client.call("session.revert.stage", { session: session.id, message: "msg_smoke_1", files: true })
await client.call("session.revert.commit", { session: session.id })
console.log("file after undo:", JSON.stringify(readFileSync(path.join(project, "notes.txt"), "utf8")))
const view = await client.call("session.view", { id: session.id })
console.log("messages after undo:", view.messages.length, "title:", view.info.title)
client.close()
console.log("MI_HOME", process.env.MI_HOME, existsSync(path.join(process.env.MI_HOME, "data/mi.db")))
process.exit(0)
