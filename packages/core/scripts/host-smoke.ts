// Live: launches a host under a temporary MI_HOME, runs a turn on a ready harness in a temp project, then undoes it.
// Set HARNESS=<id> (and optionally MODEL=<id>) to target a specific harness.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { HostClient } from "../src/client"
import { miDirs } from "../src/dirs"

const miHome = mkdtempSync(path.join(os.tmpdir(), "mi-home-"))
const project = mkdtempSync(path.join(os.tmpdir(), "mi-project-"))
process.env.MI_HOME = miHome
writeFileSync(path.join(project, "notes.txt"), "one\n")

const client = new HostClient({
  dirs: miDirs(),
  build: "smoke",
  command: { command: process.execPath, args: [path.join(import.meta.dir, "../src/host.ts")] },
  log: console.log,
})

let done = Promise.withResolvers<{ ok: boolean; error?: string }>()
client.onEvents((events) => {
  for (const event of events) {
    if (!/delta/.test(event.type)) console.log("event", event.type, JSON.stringify(event.data).slice(0, 160))
    if (event.type === "session.execution.succeeded") done.resolve({ ok: true })
    if (event.type === "session.execution.failed")
      done.resolve({ ok: false, error: (event.data as { error?: { message?: string } })?.error?.message ?? "failed" })
  }
})

let failed = false
try {
  const t0 = performance.now()
  await client.connect()
  console.log("connected ms", Math.round(performance.now() - t0))

  const harnesses = await client.call("harness.list")
  const checked = await Promise.all(
    harnesses.filter((h) => h.status.installed).map((h) => client.call("harness.check", { id: h.id }).catch(() => h)),
  )
  const preferred = process.env.HARNESS
  const chosen = preferred
    ? checked.find((h) => h.id === preferred && h.status.installed && h.status.signedIn !== false && !h.status.problem)
    : checked.find((h) => h.status.installed && h.status.signedIn !== false && !h.status.problem)
  if (!chosen) {
    throw new Error(preferred ? `Harness "${preferred}" is not ready` : "No signed-in harness is ready")
  }
  const model = process.env.MODEL || chosen.status.defaultModel || chosen.status.models[0]?.id || "default"
  console.log(`using harness=${chosen.id} model=${model}`)

  const session = await client.call("session.create", { directory: project, harness: chosen.id, model, mode: "full-access" })
  done = Promise.withResolvers()
  await client.call("session.prompt", {
    session: session.id,
    id: "msg_smoke_1",
    text: "Append a line 'two' to notes.txt, then reply with only: done.",
    files: [],
    delivery: "steer",
  })
  const outcome = await done.promise
  if (!outcome.ok) throw new Error(`turn failed: ${outcome.error}`)

  const afterEdit = readFileSync(path.join(project, "notes.txt"), "utf8")
  console.log("file after turn:", JSON.stringify(afterEdit))
  if (!afterEdit.includes("two")) throw new Error(`expected notes.txt to contain 'two', got ${JSON.stringify(afterEdit)}`)

  const diff = await client.call("session.diff", { session: session.id })
  console.log("diff:\n" + diff)
  if (!diff.includes("two")) throw new Error("expected session.diff to include added line 'two'")

  await client.call("session.revert.stage", { session: session.id, message: "msg_smoke_1", files: true })
  await client.call("session.revert.commit", { session: session.id })
  const afterUndo = readFileSync(path.join(project, "notes.txt"), "utf8")
  console.log("file after undo:", JSON.stringify(afterUndo))
  if (afterUndo !== "one\n") throw new Error(`expected undo to restore notes.txt to "one\\n", got ${JSON.stringify(afterUndo)}`)

  const view = await client.call("session.view", { id: session.id })
  console.log("messages after undo:", view.messages.length, "title:", view.info.title)
  if (view.messages.length !== 0) throw new Error(`expected 0 messages after undo, got ${view.messages.length}`)
  console.log("MI_HOME", miHome, existsSync(path.join(miHome, "data/mi.db")))
} catch (error) {
  failed = true
  console.error("host-smoke failed:", error instanceof Error ? error.message : String(error))
} finally {
  await client.call("host.restart").catch(() => {})
  client.close()
  rmSync(miHome, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
