#!/usr/bin/env bun
// mi [directory] [--session <id>] [--prompt <text>]
// Runs the TUI at once; the bridge serves it the OpenCode API from Mi's host, which runs every session and which
// this window attaches to (or launches) in the background.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
// Registers the Solid JSX transform before the TUI loads, so mi runs from any directory.
// The compiled binary is transformed at build time and replaces this import with an empty module.
import "@mi-code/tui/preload"
import { Cause, Effect } from "effect"
import { Bridge } from "@mi-code/bridge"
import { HostClient, miDirs, resolveConfigFile, type Mode } from "@mi-code/core"
import pkg from "../package.json"
import { execReplace } from "./exec"
import {
  createConfigStore,
  createTuiGlobalLayer,
  ensureEmbeddedGrammars,
  errorDetail,
  formatLogLine,
  parseCliArgs,
  parseExplicitMode,
  resolveBuildId,
  resolveDirectory,
  resolveEffectiveMode,
  resolveHostCommand,
  resolveSelfBinary,
  rotateLog,
  sweepStaleReloadFiles,
} from "./runtime"

// Capture and strip the reload handoff path so it never leaks into `mi host`, shell commands, or subagents.
const reloadFile = process.env.MI_RELOAD_FILE
delete process.env.MI_RELOAD_FILE

const debug = Boolean(process.env.MI_DEBUG)
const isBuilt = import.meta.url.includes("/$bunfs/") || import.meta.url.includes("/~BUN/")
// Resolved before chdir or any upgrade swaps `<prefix>/bin/mi` to a new release.
const selfBinary = isBuilt ? resolveSelfBinary(process.argv0, process.execPath) : process.execPath

let parsed: ReturnType<typeof parseCliArgs>
try {
  parsed = parseCliArgs(Bun.argv.slice(2))
} catch (error) {
  console.error(`mi: ${error instanceof Error ? error.message : String(error)}`)
  console.error("Run `mi --help` for usage.")
  process.exit(2)
}
const { values, positionals } = parsed

if (values.help) {
  console.log(`mi [directory] [options]
mi stats [options]   Where your agent hours and money go (mi stats --help). A directory named stats: mi ./stats
mi improve [options] Mine local sessions & PR reviews for AGENTS.md, skills, agents, and rules (mi improve --help)
mi trust [cmd] [dir] Inspect or approve project-local .mi/plugins and .mi/tools (mi trust --help)
mi instructions [cmd] Sync global AGENTS.md across installed harnesses (mi instructions --help)
mi skills [cmd]      Manage Mi built-in skills and sync ~/.agents/skills across harnesses (mi skills --help)
mi host              Run the shared background host (normally started automatically). A directory named host: mi ./host

One terminal UI for Claude Code, Codex and other coding agent harnesses.

Options:
  -s, --session <id>      Open a session
  -c, --continue          Continue the most recent session
      --fork              Fork the session opened with --session or --continue
  -a, --agent <name>      Start a session with an agent preset or mode (plan | build | <preset>)
  -p, --prompt <text>     Send a prompt on start
  -m, --mode <mode>       Permission mode of new sessions: ask | accept-edits | full-access (default: full-access)
  -v, --version           Print the version
  -h, --help              Show this help

Environment:
  MI_MODE            Permission mode of new sessions (like --mode)
  MI_HOME            Keep all data, config, state and cache under this directory
  MI_DEBUG           Print stack traces on errors
  MI_OMARCHY_THEME_DIR  Omarchy theme directory to follow (default ~/.local/state/omarchy/current/theme)

Style: ~/.config/mi/style.toml (written on first run, reloads on save), presets in ~/.config/mi/presets/, themes in ~/.config/mi/themes/
Permissions: "permissions" in ~/.config/mi/config.json, then .mi/permissions.json and .mi/permissions.local.json
MCP servers: "mcp" in ~/.config/mi/config.json (OpenCode's format), added to every harness's own
Subagents: Mi's subagent tool & presets (~/.config/mi/agents/); "subagents": false or { "worker": false } in config.json`)
  process.exit(0)
}
if (values.version) {
  console.log(pkg.version)
  process.exit(0)
}

// Mi: startup mode precedence: --mode > MI_MODE > config.json `mode` > full-access.
let explicitMode: Mode | undefined
try {
  explicitMode = parseExplicitMode(values, process.env)
} catch (error) {
  console.error(`mi: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

let directory: string
try {
  directory = resolveDirectory(positionals[0])
} catch (error) {
  console.error(`mi: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("mi: interactive terminal (TTY) required")
  process.exit(1)
}

// MI_HOME puts every directory under one root, for isolated runs; absolute, for the host.
const home = process.env.MI_HOME
if (home) process.env.MI_HOME = path.resolve(home)
const dirs = miDirs()
for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
const logFile = path.join(dirs.state, "mi.log")
rotateLog(logFile)
sweepStaleReloadFiles(dirs.state)
const log = (message: string, extra?: unknown) => {
  try {
    appendFileSync(logFile, formatLogLine(message, extra))
  } catch {}
}

const configPath = resolveConfigFile(dirs.config)
const mode = resolveEffectiveMode(explicitMode, configPath)

const hostCommand = resolveHostCommand(isBuilt, selfBinary)

// ── Lifecycle ────────────────────────────────────────────────────────────────────────────────

const windowEnv = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
)

const host = new HostClient({ dirs, build: resolveBuildId(isBuilt, pkg.version), command: hostCommand, log })
const bridge = new Bridge({ host, directory, env: windowEnv, mode, version: pkg.version, dataDir: dirs.data, log })

let reported = false
const reportOnExit = (error: unknown) => {
  if (reported) return
  reported = true
  const message = error instanceof Error ? error.message : String(error)
  process.once("exit", () => {
    process.stderr.write(`\x1b[2Kmi: ${debug ? errorDetail(error) : message}\n`)
    if (!debug) process.stderr.write(`See ${logFile}\n`)
  })
}

const shutdown = () => {
  bridge.close()
  host.close()
}

const fail = (error: unknown, context = "error"): never => {
  log(`fatal ${context}`, { error: errorDetail(error) })
  reportOnExit(error)
  shutdown()
  process.exit(1)
}

let signalExit: number | undefined
let forceExitTimer: ReturnType<typeof setTimeout> | undefined

process.on("uncaughtException", (error) => fail(error, "uncaughtException"))
process.on("unhandledRejection", (reason) => fail(reason, "unhandledRejection"))
for (const [signal, number] of [
  ["SIGINT", 2],
  ["SIGHUP", 1],
  ["SIGTERM", 15],
] as const)
  process.on(signal, () => {
    log(`received ${signal}`)
    const code = 128 + number
    // Before OpenTUI attaches its own exit listeners (or on a second signal), exit right away.
    // Otherwise let OpenTUI's renderer teardown restore the terminal, with a short forced-exit backstop.
    if (signalExit !== undefined || process.listenerCount(signal) <= 1) {
      shutdown()
      process.exit(code)
    }
    signalExit = code
    forceExitTimer = setTimeout(() => {
      shutdown()
      process.exit(code)
    }, 1500)
    forceExitTimer.unref()
  })

// ── Reload ───────────────────────────────────────────────────────────────────────────────────

/** A window started again by `/reload` hands the next reload back to the window that started it, so they don't nest. */
const RELOAD_EXIT = 75

/** `/reload`: replaces this window with the mi on disk now (via POSIX execvp when available, else spawn). */
async function relaunch(sessionID: string | undefined): Promise<never> {
  if (reloadFile) {
    writeFileSync(reloadFile, sessionID ?? "")
    process.exit(RELOAD_EXIT)
  }
  const command = isBuilt ? [selfBinary] : [process.execPath, Bun.main]
  const args = [...command, directory, "--mode", mode, ...(sessionID ? ["--session", sessionID] : [])]
  log("reloading", { session: sessionID })
  // Replace this process image in-place so the old TUI runtime and heap do not linger behind the reloaded window.
  execReplace(args[0]!, args)

  const file = path.join(dirs.state, `reload-${process.pid}`)
  let stopping = false
  let signalExitCode: number | undefined
  let child: ReturnType<typeof Bun.spawn> | undefined
  // Fallback when execvp is unavailable: this window waits and forwards signals to the child.
  for (const [signal, number] of [
    ["SIGINT", 2],
    ["SIGHUP", 1],
    ["SIGTERM", 15],
  ] as const) {
    process.removeAllListeners(signal)
    process.on(signal, () => {
      stopping = true
      signalExitCode = 128 + number
      child?.kill(signal)
    })
  }
  process.stdin.pause()
  let exitCode = 0
  try {
    for (;;) {
      if (stopping) {
        exitCode = signalExitCode ?? 130
        break
      }
      rmSync(file, { force: true })
      log("reloading", { session: sessionID })
      child = Bun.spawn([...command, directory, "--mode", mode, ...(sessionID ? ["--session", sessionID] : [])], {
        stdio: ["inherit", "inherit", "inherit"],
        env: { ...process.env, MI_RELOAD_FILE: file },
      })
      const code = await child.exited
      child = undefined
      if (stopping) {
        exitCode = code !== 0 ? code : (signalExitCode ?? 130)
        break
      }
      if (code !== RELOAD_EXIT) {
        exitCode = code
        break
      }
      if (!existsSync(file)) {
        exitCode = RELOAD_EXIT
        break
      }
      sessionID = readFileSync(file, "utf8") || undefined
    }
  } finally {
    rmSync(file, { force: true })
  }
  process.exit(exitCode)
}

// ── Main ─────────────────────────────────────────────────────────────────────────────────────

async function main() {
  process.chdir(directory)
  // In the background: requests wait for the connection, and the TUI renders meanwhile.
  const started = performance.now()
  void host.connect().then(
    () => log("host connected", { ms: Math.round(performance.now() - started) }),
    (error: unknown) => {
      log("host failed to start", { error: errorDetail(error) })
      bridge.notify({ title: "Mi", message: error instanceof Error ? error.message : String(error), variant: "error" })
    },
  )
  const config = createConfigStore(configPath, log)
  // The built mi carries the syntax grammars; unpacked into the cache on the first run (MI_GRAMMARS wins).
  await ensureEmbeddedGrammars(isBuilt, dirs.cache, log)

  let reload: { sessionID: string | undefined } | undefined
  const { run } = await import("@mi-code/tui")
  const exit = await Effect.runPromiseExit(
    run({
      app: { name: "mi", version: pkg.version, channel: "latest" },
      // Requests go through the in-process fetch; the URL only names the origin.
      server: { endpoint: { url: "http://mi.localhost" }, fetch: bridge.fetch as typeof globalThis.fetch, local: true },
      config,
      packages: { prepare: async () => ({ directory: "" }) },
      // style.toml and themes/*.toml in the config directory; the theme lives there instead of config.json.
      style: true,
      args: {
        sessionID: values.session,
        agent: values.agent,
        prompt: values.prompt,
        continue: values.continue,
        fork: values.fork,
        permissionMode: mode,
      },
      log: (level, message, tags) => log(`[tui:${level}] ${message}`, tags),
      reload: (sessionID) => (reload = { sessionID }),
    }).pipe(Effect.provide(createTuiGlobalLayer(dirs))),
  )
  if (forceExitTimer) clearTimeout(forceExitTimer)
  if (signalExit !== undefined) {
    shutdown()
    process.exit(signalExit)
  }
  if (exit._tag === "Failure") {
    log("tui failed", { cause: Cause.pretty(exit.cause) })
    fail(Cause.squash(exit.cause), "tui")
  }
  shutdown()
  if (reload) await relaunch(reload.sessionID)
  process.exit(0)
}

await main().catch((error: unknown) => fail(error, "startup"))
