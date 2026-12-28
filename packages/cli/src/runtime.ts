import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { Global } from "@mi-code/tui/global"
import { MODES, modeOf, type Mode, type miDirs } from "@mi-code/core"
import type { Config } from "@mi-code/tui/config"
import { extractEmbedded } from "./embedded"

export const MAX_LOG_BYTES = 5 * 1024 * 1024

export const errorDetail = (error: unknown) => (error instanceof Error ? (error.stack ?? error.message) : String(error))

export function parseCliArgs(argv: string[]) {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      session: { type: "string", short: "s" },
      prompt: { type: "string", short: "p" },
      agent: { type: "string", short: "a" },
      continue: { type: "boolean", short: "c" },
      fork: { type: "boolean" },
      mode: { type: "string", short: "m" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (!parsed.values.help && !parsed.values.version) {
    if (parsed.positionals.length > 1) {
      throw new Error(`unexpected argument: ${parsed.positionals[1]}`)
    }
    if (parsed.values.fork && !parsed.values.session && !parsed.values.continue) {
      throw new Error("--fork requires --session or --continue")
    }
  }
  return parsed
}

export function buildTuiArgs(values: ReturnType<typeof parseCliArgs>["values"], permissionMode: Mode) {
  return {
    sessionID: values.session,
    agent: values.agent,
    prompt: values.prompt,
    continue: values.continue,
    fork: values.fork,
    permissionMode,
  }
}

export function resolveDirectory(input: string | undefined, cwd = process.cwd()): string {
  const directory = path.resolve(cwd, input ?? ".")
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(directory)
  } catch {
    throw new Error(`directory does not exist: ${directory}`)
  }
  if (!stat.isDirectory()) throw new Error(`not a directory: ${directory}`)
  return directory
}

/**
 * Prefers the invoked symlink path (e.g. `<prefix>/bin/mi`) over `process.execPath` (which Linux resolves via
 * `/proc/self/exe` to a versioned release directory), as long as the symlink currently points to this binary.
 * Must be called at startup before `process.chdir` or any on-disk upgrade swaps the link.
 */
export function resolveSelfBinary(
  argv0: string | undefined,
  execPath: string,
  which: (cmd: string) => string | null = (cmd) => Bun.which(cmd),
): string {
  if (!argv0) return execPath
  const candidate = argv0.includes("/") || argv0.includes(path.sep) ? path.resolve(argv0) : which(argv0)
  if (!candidate || !existsSync(candidate)) return execPath
  try {
    if (realpathSync(candidate) === realpathSync(execPath)) return candidate
  } catch {}
  return execPath
}

export function rotateLog(logFile: string, maxBytes = MAX_LOG_BYTES) {
  try {
    if (statSync(logFile).size > maxBytes) renameSync(logFile, `${logFile}.old`)
  } catch {}
}

export function formatLogLine(message: string, extra?: unknown, now = new Date()): string {
  let suffix = ""
  if (extra !== undefined) {
    try {
      suffix = ` ${JSON.stringify(extra)}`
    } catch {
      suffix = ` ${String(extra)}`
    }
  }
  return `${now.toISOString()} ${message}${suffix}\n`
}

export function createConfigStore(
  configPath: string,
  log: (message: string, extra?: unknown) => void,
): Config.Interface {
  async function readStrict(): Promise<Config.Info> {
    let text: string
    try {
      text = readFileSync(configPath, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {}
      log("config read failed", { path: configPath, error: errorDetail(error) })
      throw error
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`expected JSON object in ${configPath}`)
      }
      return parsed as Config.Info
    } catch (error) {
      log("config parse failed", { path: configPath, error: errorDetail(error) })
      throw error
    }
  }

  let loaded = false
  let pending: Promise<unknown> = Promise.resolve()

  return {
    path: configPath,
    async get(): Promise<Config.Info> {
      try {
        const info = await readStrict()
        loaded = true
        return info
      } catch (error) {
        // Startup still works with defaults on malformed config.json; later watcher reloads reject so
        // ConfigProvider keeps the last valid config instead of resetting live settings.
        if (!loaded) {
          loaded = true
          return {}
        }
        throw error
      }
    },
    update(mutate) {
      const save = pending.then(async () => {
        const next = structuredClone(await readStrict())
        mutate(next)
        const tmp = `${configPath}.${process.pid}.tmp`
        mkdirSync(path.dirname(configPath), { recursive: true })
        try {
          writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`)
          renameSync(tmp, configPath)
        } catch (error) {
          rmSync(tmp, { force: true })
          throw error
        }
        return next
      })
      pending = save.catch(() => {})
      return save
    },
  }
}

/** A host/daemon of another build is replaced when idle; from the repository, the build changes with core's sources. */
export function resolveBuildId(
  isBuilt: boolean,
  version: string,
  coreSrcDir = path.join(import.meta.dir, "../../core/src"),
): string {
  if (isBuilt) return version
  let newest = 0
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else newest = Math.max(newest, statSync(full).mtimeMs)
    }
  }
  walk(coreSrcDir)
  return `dev-${Math.floor(newest)}`
}

/** Command used to spawn `mi host` (built binary or source entrypoint). */
export function resolveHostCommand(
  isBuilt: boolean,
  runtimeBinary: string,
  hostEntry = path.join(import.meta.dir, "../../core/src/host.ts"),
): { command: string; args: string[] } {
  return isBuilt ? { command: runtimeBinary, args: ["host"] } : { command: process.execPath, args: [hostEntry] }
}

/**
 * Resolves a stable `mi` launcher fallback (`selfPath` or `PATH`) when a built daemon's versioned
 * `mi-runtime` binary has been removed on disk by an in-place upgrade (e.g. `brew upgrade mi`).
 */
export function resolveFallbackHostCommand(
  isBuilt: boolean,
  runtimeBinary: string,
  launcherPath?: string,
  which: (cmd: string) => string | null = (cmd) => Bun.which(cmd),
): { command: string; args: string[] } | undefined {
  if (!isBuilt) return undefined
  for (const raw of [launcherPath, "mi"]) {
    if (!raw) continue
    const candidate = raw.includes("/") || raw.includes(path.sep) ? path.resolve(raw) : which(raw)
    if (!candidate || candidate === runtimeBinary) continue
    try {
      accessSync(candidate, constants.X_OK)
      return { command: candidate, args: ["host"] }
    } catch {}
  }
  return undefined
}

/** Validates any explicit CLI/env permission mode override (`--mode` > `MI_MODE`). */
export function parseExplicitMode(
  values: { readonly mode?: string },
  env: Readonly<Record<string, string | undefined>>,
): Mode | undefined {
  const name = values.mode ?? env.MI_MODE
  if (name === undefined) return undefined
  const resolved = modeOf(name)
  if (!resolved) throw new Error(`unknown mode: ${name} (use ${MODES.join(", ")})`)
  return resolved
}

/** Resolves effective permission mode with precedence: explicit CLI/env > config.json `mode` > `full-access`. */
export function resolveEffectiveMode(explicit: Mode | undefined, configPath: string): Mode {
  if (explicit) return explicit
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { mode?: unknown }
    const fromConfig = modeOf(parsed?.mode)
    if (fromConfig) return fromConfig
  } catch {}
  return "full-access"
}

/** Extracts the built binary's embedded syntax grammars into `<cache>/grammars/<hash>` when `MI_GRAMMARS` is unset. */
export async function ensureEmbeddedGrammars(
  isBuilt: boolean,
  cacheDir: string,
  log: (message: string, extra?: unknown) => void,
): Promise<void> {
  if (!isBuilt || process.env.MI_GRAMMARS) return
  const { grammars } = await import("mi:embedded")
  process.env.MI_GRAMMARS = await extractEmbedded(grammars, path.join(cacheDir, "grammars")).catch((error: unknown) => {
    log("grammars unavailable", { error: errorDetail(error) })
    return ""
  })
}

/** Effect `Global` layer mapping OpenCode's directory layout onto Mi's resolved `miDirs()`. */
export function createTuiGlobalLayer(dirs: ReturnType<typeof miDirs>) {
  return Global.layerWith({
    home: os.homedir(),
    data: dirs.data,
    cache: dirs.cache,
    config: dirs.config,
    state: dirs.state,
    bin: path.join(dirs.cache, "bin"),
    log: dirs.state,
    repos: path.join(dirs.data, "repos"),
    tmp: path.join(os.tmpdir(), "mi"),
  })
}

/** Removes leftover `reload-<pid>` handoff files whose supervisor process is no longer alive. */
export function sweepStaleReloadFiles(stateDir: string) {
  try {
    for (const entry of readdirSync(stateDir)) {
      const match = /^reload-(\d+)$/.exec(entry)
      if (!match) continue
      const pid = Number(match[1])
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue
      try {
        process.kill(pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ESRCH") {
          rmSync(path.join(stateDir, entry), { force: true })
        }
      }
    }
  } catch {}
}
