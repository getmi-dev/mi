// Live: one Claude Code turn through the driver, printing its events. `bun scripts/claude-smoke.ts [prompt]`
import { mkdtempSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ClaudeDriver } from "../src/drivers/claude"

const directory = mkdtempSync(path.join(os.tmpdir(), "mi-claude-"))
writeFileSync(path.join(directory, "hello.txt"), "hello\n")
const driver = new ClaudeDriver()
const done = Promise.withResolvers<void>()
const session = driver.start(
  { directory, model: "haiku", agent: "build", access: "project" },
  {
    emit: (event) => {
      if (event.type !== "text.delta" && event.type !== "reasoning.delta") console.log(JSON.stringify(event).slice(0, 300))
      if (event.type === "turn.completed") done.resolve()
    },
    permission: async (call) => (console.log("PERMISSION", call.name, JSON.stringify(call.input)), { allow: true }),
    question: async () => undefined,
    log: (message, extra) => console.log("LOG", message, JSON.stringify(extra ?? "").slice(0, 200)),
  },
)
const started = performance.now()
await session.prompt({ id: "msg_1", text: process.argv[2] ?? "Run `cat hello.txt` with Bash, then append a line 'world' to hello.txt with the Edit tool. Be brief.", files: [] })
await done.promise
console.log("turn ms", Math.round(performance.now() - started), "native", session.nativeId)
await session.close()
