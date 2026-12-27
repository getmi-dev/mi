// Native-OS sudo support for Mi's `sudo` MCP tool (runs in `mi host`, only when no OS sandbox is active):
// - Linux: `pkexec --disable-internal-agent` (system Polkit authentication dialog).
// - macOS: `osascript ... with administrator privileges` (SecurityAgent / Touch ID).
// Mi never receives, handles, or caches sudo passwords; cancelling the OS dialog aborts execution.
import { spawn, spawnSync } from "node:child_process"
import { accessSync, chmodSync, closeSync, constants, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ResolvedSandbox } from "./permissions"
import { parseShell, subjectFor, type Subject } from "./subject"

export interface SudoExecInput {
  readonly command: string
  readonly reason?: string
  readonly cwd?: string
  readonly timeoutMs?: number
}

export interface SudoOpContext {
  readonly directory: string
  readonly harness?: string
  /** Active OS sandbox for this session; `sudo` is refused whenever `sandbox.mode !== "off"`. */
  readonly sandbox?: ResolvedSandbox
  /** Evaluates Mi's permission rules and confirms the command in Mi's TUI before invoking native OS auth. */
  authorize?: (input: SudoExecInput, cwd: string, signal: AbortSignal) => Promise<void>
  /** Returns a block message if Mi's permission rules deny this sudo command (legacy fallback when `authorize` is unset). */
  checkDeny?: (action: string, resources: ReadonlyArray<string>) => Promise<string | undefined>
  /** Optional output scrubber. */
  scrub?: (text: string) => string
  /** Override pkexec executable path (tests). */
  readonly pkexecBin?: string
  /** Override osascript executable path (tests). */
  readonly osascriptBin?: string
  /** Override shell path used under sudo (tests). */
  readonly shell?: string
  /** Override platform detection (tests). */
  readonly platform?: NodeJS.Platform
  /** Override environment used for detection and execution (tests). */
  readonly env?: Record<string, string | undefined>
}

const DEFAULT_TIMEOUT_MS = 2 * 60_000
const MAX_TIMEOUT_MS = 10 * 60_000
const MAX_OUTPUT_CHARS = 64 * 1024

const FALLBACK_PKEXEC_PATHS = ["/usr/bin/pkexec", "/usr/sbin/pkexec"]
const FALLBACK_OSASCRIPT_PATHS = ["/usr/bin/osascript"]

const pkexecKeepCwdCache = new Map<string, boolean>()

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function isExecutableFile(filePath: string): boolean {
  try {
    const info = statSync(filePath)
    if (!info.isFile()) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findExecutable(name: string, fallbacks: ReadonlyArray<string>, envPath = process.env.PATH ?? ""): string | undefined {
  for (const rawDir of envPath.split(path.delimiter)) {
    const dir = rawDir.trim()
    if (!dir) continue
    const candidate = path.join(dir, name)
    if (isExecutableFile(candidate)) return candidate
  }
  for (const candidate of fallbacks) {
    if (isExecutableFile(candidate)) return candidate
  }
  return undefined
}

function formatCommandOutput(
  exitCode: number | null,
  stdout: string,
  stderr: string,
  timedOut: boolean,
  timeoutMs: number,
  scrub: (text: string) => string,
): string {
  const cleanOut = scrub(stdout)
  const cleanErr = scrub(stderr)
  const parts: string[] = [`exit_code: ${exitCode ?? (timedOut ? 124 : 1)}`]
  if (timedOut) parts.push(`note: command timed out after ${timeoutMs}ms`)
  if (cleanOut) parts.push(`stdout:\n${cleanOut}`)
  if (cleanErr) parts.push(`stderr:\n${cleanErr}`)
  return parts.join("\n\n")
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function supportsPkexecKeepCwd(pkexecBin: string): boolean {
  const cached = pkexecKeepCwdCache.get(pkexecBin)
  if (cached !== undefined) return cached
  let supported = false
  try {
    const res = spawnSync(pkexecBin, ["--help"], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "pipe"],
    })
    supported = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.includes("--keep-cwd")
  } catch {
    supported = false
  }
  pkexecKeepCwdCache.set(pkexecBin, supported)
  return supported
}

function unavailableError(reason: string): Error {
  return new Error(`Native OS sudo prompt is unavailable: ${reason}`)
}

export type NativeSudoAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly reason: string }

/** Checks whether the current host environment can display a native OS sudo authentication dialog. */
export function nativeSudoAvailability(options?: {
  readonly platform?: NodeJS.Platform
  readonly env?: Record<string, string | undefined>
  readonly pkexecBin?: string
  readonly osascriptBin?: string
}): NativeSudoAvailability {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  if (platform === "win32") return { available: false, reason: "`sudo` is not supported on Windows" }
  if (env.SSH_CONNECTION || env.SSH_TTY) return { available: false, reason: "SSH session detected" }
  if (platform === "linux") {
    if (!env.WAYLAND_DISPLAY && !env.DISPLAY) {
      return { available: false, reason: "no graphical display (WAYLAND_DISPLAY/DISPLAY unset)" }
    }
    const pkexecBin = options?.pkexecBin ?? findExecutable("pkexec", FALLBACK_PKEXEC_PATHS, env.PATH ?? "")
    if (!pkexecBin) return { available: false, reason: "`pkexec` was not found on PATH" }
    return { available: true }
  }
  if (platform === "darwin") {
    const osascriptBin = options?.osascriptBin ?? findExecutable("osascript", FALLBACK_OSASCRIPT_PATHS, env.PATH ?? "")
    if (!osascriptBin) return { available: false, reason: "`osascript` was not found on PATH" }
    return { available: true }
  }
  return { available: false, reason: `no native sudo prompt for platform ${platform}` }
}

/** Runs an elevated command via Linux Polkit (`pkexec --disable-internal-agent`). */
async function execSudoLinux(options: {
  readonly command: string
  readonly cwd: string
  readonly shell: string
  readonly timeoutMs: number
  readonly env: Record<string, string | undefined>
  readonly ctx: SudoOpContext
  readonly scrub: (text: string) => string
  readonly signal: AbortSignal
}): Promise<string> {
  const { command, cwd, shell, timeoutMs, env, ctx, scrub, signal } = options
  if (env.SSH_CONNECTION || env.SSH_TTY) {
    throw unavailableError("SSH session detected")
  }
  if (!env.WAYLAND_DISPLAY && !env.DISPLAY) {
    throw unavailableError("no graphical display (WAYLAND_DISPLAY/DISPLAY unset)")
  }
  const pkexecBin = ctx.pkexecBin ?? findExecutable("pkexec", FALLBACK_PKEXEC_PATHS, env.PATH ?? "")
  if (!pkexecBin) {
    throw unavailableError("`pkexec` was not found on PATH")
  }

  const keepCwd = supportsPkexecKeepCwd(pkexecBin)
  const shellCommand = keepCwd ? command : `cd ${shellQuote(cwd)} && ${command}`
  const pkexecArgs = [
    "--disable-internal-agent",
    ...(keepCwd ? ["--keep-cwd"] : []),
    shell,
    "-c",
    shellCommand,
  ]

  return new Promise<string>((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(pkexecBin, pkexecArgs, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      reject(unavailableError(error instanceof Error ? error.message : String(error)))
      return
    }

    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false

    const killChild = () => {
      try {
        child.kill("SIGTERM")
      } catch {}
    }

    const finish = (output?: string, err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      if (err) {
        reject(new Error(scrub(err.message)))
        return
      }
      resolve(output!)
    }

    const onAbort = () => {
      killChild()
      finish(undefined, new Error("Sudo command was interrupted"))
    }
    if (signal.aborted) return onAbort()
    signal.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      killChild()
    }, timeoutMs)

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stdout.length)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stderr.length)
    })
    child.on("error", (err) => finish(undefined, unavailableError(err.message)))
    child.on("close", (code) => {
      if (timedOut) {
        return finish(formatCommandOutput(code, stdout, stderr, true, timeoutMs, scrub))
      }
      const trimmedErr = stderr.trim()
      // Only interpret 126/127 as Polkit errors when pkexec itself produced the diagnostic,
      // never when the elevated child command happened to exit with 126/127 (e.g. command not found).
      const isPkexecError =
        /Error executing command as another user:/i.test(trimmedErr) ||
        /pkexec must be setuid root/i.test(trimmedErr) ||
        /Refusing to render service/i.test(trimmedErr)

      if (code === 126 && isPkexecError && /Request dismissed/i.test(trimmedErr)) {
        return finish(undefined, new Error("User cancelled sudo request"))
      }
      if (
        code === 127 &&
        isPkexecError &&
        /No authentication agent found|No polkit authentication agent|Cannot open display|pkexec must be setuid root/i.test(trimmedErr)
      ) {
        return finish(undefined, unavailableError(trimmedErr || "No Polkit authentication agent found"))
      }
      if (code === 127 && isPkexecError && /Not authorized/i.test(trimmedErr)) {
        return finish(undefined, new Error("Sudo authentication failed: not authorized"))
      }
      return finish(formatCommandOutput(code, stdout, stderr, false, timeoutMs, scrub))
    })
  })
}

const MACOS_SUDO_APPLESCRIPT = `on run argv
  do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges
end run`

/** Runs an elevated command via macOS native SecurityAgent dialog (`osascript ... with administrator privileges`). */
async function execSudoDarwin(options: {
  readonly command: string
  readonly reason?: string
  readonly cwd: string
  readonly shell: string
  readonly timeoutMs: number
  readonly env: Record<string, string | undefined>
  readonly ctx: SudoOpContext
  readonly scrub: (text: string) => string
  readonly signal: AbortSignal
}): Promise<string> {
  const { command, reason, cwd, shell, timeoutMs, env, ctx, scrub, signal } = options
  if (env.SSH_CONNECTION || env.SSH_TTY) {
    throw unavailableError("SSH session detected")
  }
  const osascriptBin = ctx.osascriptBin ?? findExecutable("osascript", FALLBACK_OSASCRIPT_PATHS, env.PATH ?? "")
  if (!osascriptBin) {
    throw unavailableError("`osascript` was not found on PATH")
  }

  // Capture exact stdout, stderr, and exit code in user-owned 0600 temp files so AppleScript's
  // CR-mangling and merged-error behavior never corrupt command output or lose non-zero exit codes.
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mi-sudo-"))
  try {
    chmodSync(tmpDir, 0o700)
  } catch {}
  const outFile = path.join(tmpDir, "stdout")
  const errFile = path.join(tmpDir, "stderr")
  const codeFile = path.join(tmpDir, "exitcode")
  for (const file of [outFile, errFile, codeFile]) {
    const fd = openSync(file, "w", 0o600)
    closeSync(fd)
  }

  const actor = ctx.harness ? `Mi (${ctx.harness})` : "Mi"
  const sessionDir = path.resolve(ctx.directory)
  const promptText = [
    reason ? `${actor}: ${singleLine(reason)}` : `${actor} wants to run a command with administrator privileges.`,
    ...(cwd !== sessionDir ? [`Directory: ${cwd}`] : []),
    "",
    `$ sudo ${command}`,
  ].join("\n")
  const innerCmd = `(cd ${shellQuote(cwd)} && ${shellQuote(shell)} -c ${shellQuote(command)}) > ${shellQuote(outFile)} 2> ${shellQuote(errFile)}; printf '%s' "$?" > ${shellQuote(codeFile)}`

  try {
    return await new Promise<string>((resolve, reject) => {
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(osascriptBin, ["-e", MACOS_SUDO_APPLESCRIPT, innerCmd, promptText], {
          cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        })
      } catch (error) {
        reject(unavailableError(error instanceof Error ? error.message : String(error)))
        return
      }

      let osaStderr = ""
      let timedOut = false
      let settled = false

      const killChild = () => {
        try {
          child.kill("SIGTERM")
        } catch {}
      }

      const finish = (output?: string, err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
        if (err) {
          reject(new Error(scrub(err.message)))
          return
        }
        resolve(output!)
      }

      const onAbort = () => {
        killChild()
        finish(undefined, new Error("Sudo command was interrupted"))
      }
      if (signal.aborted) return onAbort()
      signal.addEventListener("abort", onAbort, { once: true })

      const timer = setTimeout(() => {
        timedOut = true
        killChild()
      }, timeoutMs)

      child.stderr?.on("data", (chunk: Buffer) => {
        if (osaStderr.length < 4096) osaStderr += chunk.toString("utf8")
      })
      child.on("error", (err) => finish(undefined, unavailableError(err.message)))
      child.on("close", (code) => {
        if (timedOut) {
          let stdout = ""
          let stderr = ""
          try {
            stdout = readFileSync(outFile, "utf8").slice(0, MAX_OUTPUT_CHARS)
            stderr = readFileSync(errFile, "utf8").slice(0, MAX_OUTPUT_CHARS)
          } catch {}
          return finish(formatCommandOutput(null, stdout, stderr, true, timeoutMs, scrub))
        }
        if (code !== 0) {
          const trimmedErr = osaStderr.trim()
          if (/User canceled|\(-128\)/i.test(trimmedErr)) {
            return finish(undefined, new Error("User cancelled sudo request"))
          }
          if (/No user interaction allowed|\(-1713\)|WindowServer|cannot open display/i.test(trimmedErr)) {
            return finish(undefined, unavailableError(trimmedErr || "No graphical macOS session available"))
          }
          return finish(undefined, new Error(trimmedErr || `macOS authorization failed (exit ${code ?? 1})`))
        }

        let stdout = ""
        let stderr = ""
        let rawExit = ""
        try {
          stdout = readFileSync(outFile, "utf8").slice(0, MAX_OUTPUT_CHARS)
          stderr = readFileSync(errFile, "utf8").slice(0, MAX_OUTPUT_CHARS)
          rawExit = readFileSync(codeFile, "utf8").trim()
        } catch (error) {
          return finish(undefined, error instanceof Error ? error : new Error(String(error)))
        }
        const parsedCode = /^\d+$/.test(rawExit) ? Number.parseInt(rawExit, 10) : 0
        return finish(formatCommandOutput(parsedCode, stdout, stderr, false, timeoutMs, scrub))
      })
    })
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  }
}

const expandHome = (file: string) =>
  file === "~" ? os.homedir() : file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file

function externalDirPattern(dir: string): string {
  const normalized = dir.replaceAll("\\", "/").replace(/\/+$/, "")
  return normalized ? `${normalized}/*` : "/*"
}

export function resolveSudoCwd(directory: string, rawCwd?: string): string {
  const trimmed = rawCwd?.trim()
  return trimmed ? path.resolve(directory, expandHome(trimmed)) : path.resolve(directory)
}

/** Extracts every normalized simple command resource from a sudo command string (with opaque fallback). */
export function sudoCommandResources(command: string): string[] {
  const trimmed = command.trim()
  if (!trimmed) return []
  const parsed = parseShell(trimmed)
  if (parsed.opaque || parsed.commands.length === 0) return [trimmed]
  return parsed.commands.map((item) => item.resource)
}

/** Error thrown when `sudo` is invoked while any OS sandbox (`workspace-write` or `read-only`) is active. */
export function sudoSandboxDisabledError(sandbox: Pick<ResolvedSandbox, "mode">): Error {
  return new Error(`\`sudo\` is disabled while the ${sandbox.mode} sandbox is active`)
}

/**
 * Builds the permission `Subject` for a `sudo` tool call:
 * - Unwraps simple commands, reads, writes, and external directories (relative to `cwd`).
 * - Always requires one-shot Mi TUI confirmation (`save: []`, `askReason`, `metadata.required = true`)
 *   before triggering native OS auth, even in `full-access` or TUI `autoaccept` mode.
 */
export function sudoSubject(
  input: SudoExecInput,
  directory: string,
): { readonly subject: Subject; readonly cwd: string } {
  const command = input.command.trim()
  const reason = input.reason?.trim() || undefined
  const baseDir = path.resolve(directory)
  const cwd = resolveSudoCwd(baseDir, input.cwd)
  const cwdDiffers = cwd !== baseDir
  const relCwd = path.relative(baseDir, cwd)
  const cwdOutside = relCwd.startsWith("..") || path.isAbsolute(relCwd)
  const cwdExternal = cwdOutside ? [externalDirPattern(cwd)] : []

  const parsedRaw = parseShell(command)
  let resources: ReadonlyArray<string>
  let external: ReadonlyArray<string>
  let reads: Subject["reads"]
  let writes: Subject["writes"]
  let unverifiable: string | undefined

  if (parsedRaw.opaque) {
    resources = [command]
    external = cwdExternal
    unverifiable = `Mi can't split this command (${parsedRaw.opaque})`
  } else {
    const effective = cwdDiffers ? `cd ${shellQuote(cwd)} && ${command}` : command
    const shellSubj = subjectFor("shell", { command: effective }, baseDir)
    resources = shellSubj.resources.length ? shellSubj.resources : [command]
    external = [...new Set([...cwdExternal, ...shellSubj.external])]
    reads = shellSubj.reads
    writes = shellSubj.writes
    unverifiable = shellSubj.unverifiable
  }

  const baseWarning = "Runs as root via native OS authentication"
  const askReason = unverifiable ? `${baseWarning} — ${unverifiable}` : baseWarning

  return {
    cwd,
    subject: {
      action: "sudo",
      resources,
      external,
      save: [],
      ...(reads ? { reads } : {}),
      ...(writes ? { writes } : {}),
      ...(unverifiable ? { unverifiable } : {}),
      askReason,
      metadata: {
        command,
        ...(reason ? { reason } : {}),
        ...(cwdDiffers ? { cwd } : {}),
        ...(unverifiable ? { unverifiable } : {}),
        warning: askReason,
        required: true,
      },
    },
  }
}

/** Runs an elevated command through Mi's TUI confirmation and native OS authentication prompt (`sudo` MCP tool). */
export async function execSudo(input: SudoExecInput, ctx: SudoOpContext, signal: AbortSignal): Promise<string> {
  const platform = ctx.platform ?? process.platform
  if (platform === "win32") throw new Error("`sudo` is not supported on Windows")
  const command = input.command.trim()
  if (!command) throw new Error("`command` is required")
  const reason = input.reason?.trim() || undefined
  const cwd = resolveSudoCwd(ctx.directory, input.cwd)

  if (ctx.authorize) {
    await ctx.authorize({ ...input, command, ...(reason ? { reason } : {}) }, cwd, signal)
  } else {
    if (ctx.sandbox && ctx.sandbox.mode !== "off") {
      throw sudoSandboxDisabledError(ctx.sandbox)
    }
    const denied = await ctx.checkDeny?.("sudo", sudoCommandResources(command))
    if (denied) throw new Error(denied)
  }
  if (ctx.sandbox && ctx.sandbox.mode !== "off") {
    throw sudoSandboxDisabledError(ctx.sandbox)
  }

  const env: Record<string, string | undefined> = { ...(ctx.env ?? process.env) }
  const shell = ctx.shell ?? env.SHELL ?? "/bin/sh"
  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS)
  const scrub = (text: string) => (ctx.scrub ? ctx.scrub(text) : text)

  if (platform === "linux") {
    return execSudoLinux({ command, cwd, shell, timeoutMs, env, ctx, scrub, signal })
  }
  if (platform === "darwin") {
    return execSudoDarwin({ command, reason, cwd, shell, timeoutMs, env, ctx, scrub, signal })
  }
  throw unavailableError(`no native sudo prompt for platform ${platform}`)
}
