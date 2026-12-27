#!/usr/bin/env bun
// mi: the TUI (index.ts). The built `mi` is also the host every window shares: `mi host` goes to the core's host
// before anything else loads. `mi stats` reads the database and exits, without the TUI or the host.
import { parseArgs } from "node:util"

function validateDaemonArgs(name: "host" | "ui", description: string, args: string[]): void {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
      },
    })
  } catch (error) {
    console.error(`mi ${name}: ${error instanceof Error ? error.message : String(error)}`)
    console.error(`Run \`mi ${name} --help\` for usage.`)
    process.exit(2)
  }
  if (parsed.values.help) {
    console.log(`mi ${name}\n\n${description}\n\nOptions:\n  -h, --help    Show this help`)
    process.exit(0)
  }
  if (parsed.positionals.length > 0) {
    console.error(`mi ${name}: unexpected argument "${parsed.positionals[0]}"`)
    console.error(`Run \`mi ${name} --help\` for usage.`)
    process.exit(2)
  }
}

if (process.argv[2] === "host") {
  validateDaemonArgs("host", "Run the shared background host daemon (normally started automatically).", process.argv.slice(3))
  const { runHost } = await import("@mi-code/core/host")
  await runHost({ build: process.env.MI_BUILD ?? "dev" })
} else if (process.argv[2] === "ui") {
  validateDaemonArgs("ui", "Run the shared background UI daemon (normally started automatically).", process.argv.slice(3))
  const { runUiDaemon } = await import("./ui-daemon")
  await runUiDaemon()
} else if (process.argv[2] === "askpass") {
  const { runAskpass } = await import("@mi-code/core/askpass")
  process.exit(await runAskpass(process.argv.slice(3)))
} else if (process.argv[2] === "stats") {
  const { runStats } = await import("./stats")
  process.exit(runStats(process.argv.slice(3)))
} else if (process.argv[2] === "improve") {
  const { runImprove } = await import("./improve")
  process.exit(await runImprove(process.argv.slice(3)))
} else if (process.argv[2] === "trust") {
  const { runTrust } = await import("./trust")
  process.exit(runTrust(process.argv.slice(3)))
} else if (process.argv[2] === "instructions") {
  const { runInstructions } = await import("./instructions")
  process.exit(runInstructions(process.argv.slice(3)))
} else if (process.argv[2] === "skills") {
  const { runSkills } = await import("./skills")
  process.exit(runSkills(process.argv.slice(3)))
} else {
  await import("./index")
}
