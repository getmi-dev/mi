#!/usr/bin/env bun
// mi: the TUI (index.ts). The built `mi` is also the host every window shares: `mi host` goes to the core's host
// before anything else loads. `mi stats` reads the database and exits, without the TUI or the host.
if (process.argv[2] === "host") {
  const { runHost } = await import("@mi-code/core/host")
  await runHost({ build: process.env.MI_BUILD ?? "dev" })
} else if (process.argv[2] === "ui") {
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
} else {
  await import("./index")
}
