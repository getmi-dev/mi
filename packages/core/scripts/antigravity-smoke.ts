// Live: one Antigravity turn (needs an `agy` sign-in) through the driver, printing its events. `bun scripts/antigravity-smoke.ts [prompt]`
import { mkdtempSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { AntigravityDriver } from "../src/drivers/antigravity"

const directory = mkdtempSync(path.join(os.tmpdir(), "mi-agy-"))
writeFileSync(path.join(directory, "hello.txt"), "hello\n")
const driver = new AntigravityDriver()
const done = Promise.withResolvers<void>()
const session = driver.start(
  { directory, model: process.env.MODEL ?? "default", agent: "build", access: "project" },
  {
    emit: (event) => {
      if (event.type !== "text.delta" && event.type !== "reasoning.delta") console.log(JSON.stringify(event).slice(0, 300))
      if (event.type === "turn.completed") done.resolve()
    },
    permission: async (call) => (console.log("PERMISSION", call.name, JSON.stringify(call.native.input).slice(0, 200)), { allow: true }),
    question: async () => undefined,
    log: (message, extra) => console.log("LOG", message, JSON.stringify(extra ?? "").slice(0, 300)),
  },
)
const started = performance.now()
await session.prompt({ id: "msg_1", text: process.argv[2] ?? "Run `cat hello.txt`, then append a line 'world' to hello.txt. Be brief.", files: [] })
await done.promise
console.log("turn ms", Math.round(performance.now() - started), "native", session.nativeId)
await session.close()
