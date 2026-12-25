#!/usr/bin/env bun
// bun run setup
// Installs Mi's dependencies and fetches the TUI's syntax grammars into .cache/grammars (scripts/grammars.ts).
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")

function run(cmd: string[]) {
  console.log(`$ ${cmd.join(" ")}`)
  const result = Bun.spawnSync(cmd, { cwd: root, stdio: ["inherit", "inherit", "inherit"] })
  if (result.exitCode !== 0) {
    const status = result.signalCode ?? result.exitCode
    console.error(`setup: \`${cmd.join(" ")}\` failed (${status})`)
    process.exit(1)
  }
}

run(["bun", "install"])
run(["bun", "scripts/grammars.ts"])
