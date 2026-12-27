// Built-in sudo support for Mi:
// 1. `execSudo`: backs Mi's `sudo` MCP tool, running directly in `mi host` (outside harness sandboxes).
//    - In `auto` (default) or `native` mode, uses the native OS privilege prompt when a desktop session is
//      available: `pkexec --disable-internal-agent` on Linux (triggering Omarchy's Quickshell Polkit card
//      with reason via `omarchy-shell`, or the desktop's Polkit agent) and `osascript ... with administrator
//      privileges` on macOS (SecurityAgent / Touch ID).
//    - In `tui` mode or when headless/SSH/no GUI agent is available (`auto` fallback), prompts in Mi's TUI
//      modal, validates via `sudo -S -v -p ""`, runs in the same process session so sudo's credential ticket
//      remains valid, and scrubs passwords from all outputs/errors.
// 2. Transparent `SUDO_ASKPASS` + `sudo` PATH shim: lets harness bash commands (where unsandboxed) and
//    user `!sudo` commands trigger Mi's built-in sudo popup with zero stored passwords.
import { spawn, spawnSync } from "node:child_process"
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseShell } from "./subject"

function scrubPassword(text: string, password: string): string {
  if (!text || !password) return text
  const label = "[REDACTED:SUDO_PASSWORD]"
  const variants = new Set<string>([password, password.trim()])
  const candidates = new Set<string>()
  for (const base of variants) {
    if (base.length < 3) continue
    candidates.add(base)
    try {
      candidates.add(encodeURIComponent(base))
    } catch {}
    candidates.add(Buffer.from(base, "utf8").toString("base64"))
    const jsonEscaped = JSON.stringify(base).slice(1, -1)
    if (jsonEscaped && jsonEscaped !== base) candidates.add(jsonEscaped)
  }
  let out = text
  for (const needle of [...candidates].sort((a, b) => b.length - a.length)) {
    if (out.includes(needle)) out = out.replaceAll(needle, label)
  }
  return out
}

export type SudoSource = "tool" | "askpass"
export type SudoPromptMode = "auto" | "native" | "tui"

export function parseSudoPromptMode(raw: unknown): SudoPromptMode {
  if (raw === "auto" || raw === "native" || raw === "tui") return raw
  return "auto"
}

export interface SudoRequestPayload {
  readonly id: string
  readonly sessionID: string
  readonly source: SudoSource
  readonly command?: string
  readonly reason?: string
  readonly cwd?: string
  readonly harness?: string
  /** True when `sudo -n true` already succeeded, so only command confirmation is needed. */
  readonly authenticated?: boolean
  /** Inline feedback from a failed previous attempt (e.g. incorrect password). */
  readonly error?: string
  /** 1-based attempt number. */
  readonly attempt?: number
}

export interface SudoReply {
  readonly action: "approve" | "cancel"
  /** Plaintext password entered by the user; never persisted, logged, or returned to models. */
  readonly password?: string
}

export interface SudoExecInput {
  readonly command: string
  readonly reason?: string
  readonly cwd?: string
  readonly timeoutMs?: number
}

export interface SudoOpContext {
  readonly sessionId: string
  readonly directory: string
  readonly harness?: string
  /** Prompt strategy: `auto` (native OS when available, TUI fallback), `native`, or `tui`. */
  readonly promptMode?: SudoPromptMode
  /** Returns a block message if Mi's permission rules deny this sudo command. */
  checkDeny?: (action: string, resources: ReadonlyArray<string>) => Promise<string | undefined>
  /** Prompts the user in Mi's TUI sudo popup. */
  promptSudo: (request: Omit<SudoRequestPayload, "id" | "sessionID" | "harness">, signal: AbortSignal) => Promise<SudoReply | undefined>
  /** Override sudo executable path (tests). */
  readonly sudoBin?: string
  /** Override pkexec executable path (tests). */
  readonly pkexecBin?: string
  /** Override omarchy-shell executable path (tests; `null` disables lookup). */
  readonly omarchyShellBin?: string | null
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
const CHECK_TIMEOUT_MS = 5_000
const VALIDATE_TIMEOUT_MS = 15_000
const OMARCHY_EXPECT_TIMEOUT_MS = 1_500
const MAX_OUTPUT_CHARS = 64 * 1024
const MAX_AUTH_ATTEMPTS = 3

const FALLBACK_SUDO_PATHS = ["/usr/bin/sudo", "/usr/sbin/sudo", "/bin/sudo", "/sbin/sudo"]
const FALLBACK_PKEXEC_PATHS = ["/usr/bin/pkexec", "/usr/sbin/pkexec"]
const FALLBACK_OMARCHY_SHELL_PATHS = ["/usr/bin/omarchy-shell", "/usr/sbin/omarchy-shell", "/usr/share/omarchy/bin/omarchy-shell"]
const FALLBACK_OSASCRIPT_PATHS = ["/usr/bin/osascript"]

const pkexecKeepCwdCache = new Map<string, boolean>()

export function shellQuote(value: string): string {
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

function findExecutable(
  name: string,
  fallbacks: ReadonlyArray<string>,
  excludeDir?: string,
  envPath = process.env.PATH ?? "",
): string | undefined {
  const excluded = excludeDir ? path.resolve(excludeDir) : undefined
  for (const rawDir of envPath.split(path.delimiter)) {
    const dir = rawDir.trim()
    if (!dir) continue
    if (excluded && path.resolve(dir) === excluded) continue
    const candidate = path.join(dir, name)
    if (isExecutableFile(candidate)) return candidate
  }
  for (const candidate of fallbacks) {
    if (excluded && path.resolve(path.dirname(candidate)) === excluded) continue
    if (isExecutableFile(candidate)) return candidate
  }
  return undefined
}

/** Finds the real system `sudo` binary, skipping Mi's shim directory if present in PATH. */
export function findRealSudo(excludeDir?: string, envPath = process.env.PATH ?? ""): string | undefined {
  if (process.platform === "win32") return undefined
  return findExecutable("sudo", FALLBACK_SUDO_PATHS, excludeDir, envPath)
}

/** Builds an environment without Mi's internal askpass variables or shim directory. */
export function cleanSudoEnv(excludeShimDir?: string, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv }
  delete env.SUDO_ASKPASS
  delete env.MI_SUDO_URL
  delete env.MI_SUDO_CMD
  delete env.MI_SUDO_CWD
  if (excludeShimDir && env.PATH) {
    const excluded = path.resolve(excludeShimDir)
    env.PATH = env.PATH.split(path.delimiter)
      .filter((entry) => entry.trim() && path.resolve(entry) !== excluded)
      .join(path.delimiter)
  }
  return env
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

function notifyOmarchyPolkitReason(
  omarchyShellBin: string,
  expectedProgram: string,
  label: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(omarchyShellBin, ["-q", "omarchy.polkit", "expect", expectedProgram, label], {
        env,
        stdio: ["ignore", "ignore", "ignore"],
      })
    } catch {
      return finish()
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM")
      } catch {}
      finish()
    }, OMARCHY_EXPECT_TIMEOUT_MS)
    child.once("error", finish)
    child.once("close", finish)
  })
}

type NativeSudoOutcome =
  | { readonly kind: "ok"; readonly output: string }
  | { readonly kind: "unavailable"; readonly reason: string }

/** Runs an elevated command via Linux Polkit (`pkexec --disable-internal-agent`), with Omarchy Polkit reason support. */
async function execSudoNativeLinux(options: {
  readonly command: string
  readonly reason?: string
  readonly cwd: string
  readonly shell: string
  readonly timeoutMs: number
  readonly env: Record<string, string | undefined>
  readonly ctx: SudoOpContext
  readonly scrub: (text: string) => string
  readonly signal: AbortSignal
}): Promise<NativeSudoOutcome> {
  const { command, reason, cwd, shell, timeoutMs, env, ctx, scrub, signal } = options
  if (env.SSH_CONNECTION || env.SSH_TTY) {
    return { kind: "unavailable", reason: "SSH session detected" }
  }
  if (!env.WAYLAND_DISPLAY && !env.DISPLAY) {
    return { kind: "unavailable", reason: "no graphical display (WAYLAND_DISPLAY/DISPLAY unset)" }
  }
  const pkexecBin = ctx.pkexecBin ?? findExecutable("pkexec", FALLBACK_PKEXEC_PATHS, undefined, env.PATH ?? "")
  if (!pkexecBin) {
    return { kind: "unavailable", reason: "`pkexec` was not found on PATH" }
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

  // On Omarchy, register a human-readable reason for the next matching Polkit prompt.
  const omarchyShellBin =
    ctx.omarchyShellBin === null
      ? undefined
      : (ctx.omarchyShellBin ?? findExecutable("omarchy-shell", FALLBACK_OMARCHY_SHELL_PATHS, undefined, env.PATH ?? ""))
  if (omarchyShellBin) {
    const actor = ctx.harness ? `Mi (${ctx.harness})` : "Mi"
    const label = singleLine(reason ? `${actor}: ${reason}` : `${actor} wants to run a command`)
    const expectedProgram = `${shell} -c ${shellCommand}`
    await notifyOmarchyPolkitReason(omarchyShellBin, expectedProgram, label, env)
  }

  return new Promise<NativeSudoOutcome>((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(pkexecBin, pkexecArgs, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      resolve({ kind: "unavailable", reason: error instanceof Error ? error.message : String(error) })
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

    const finish = (outcome?: NativeSudoOutcome, err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      if (err) {
        reject(new Error(scrub(err.message)))
        return
      }
      resolve(outcome!)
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
    child.on("error", (err) => finish({ kind: "unavailable", reason: err.message }))
    child.on("close", (code) => {
      if (timedOut) {
        return finish({ kind: "ok", output: formatCommandOutput(code, stdout, stderr, true, timeoutMs, scrub) })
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
        return finish({ kind: "unavailable", reason: trimmedErr || "No Polkit authentication agent found" })
      }
      if (code === 127 && isPkexecError && /Not authorized/i.test(trimmedErr)) {
        return finish(undefined, new Error("Sudo authentication failed: not authorized"))
      }
      return finish({ kind: "ok", output: formatCommandOutput(code, stdout, stderr, false, timeoutMs, scrub) })
    })
  })
}

const MACOS_SUDO_APPLESCRIPT = `on run argv
  do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges
end run`

/** Runs an elevated command via macOS native SecurityAgent dialog (`osascript ... with administrator privileges`). */
async function execSudoNativeDarwin(options: {
  readonly command: string
  readonly reason?: string
  readonly cwd: string
  readonly shell: string
  readonly timeoutMs: number
  readonly env: Record<string, string | undefined>
  readonly ctx: SudoOpContext
  readonly scrub: (text: string) => string
  readonly signal: AbortSignal
}): Promise<NativeSudoOutcome> {
  const { command, reason, cwd, shell, timeoutMs, env, ctx, scrub, signal } = options
  if (env.SSH_CONNECTION || env.SSH_TTY) {
    return { kind: "unavailable", reason: "SSH session detected" }
  }
  const osascriptBin = ctx.osascriptBin ?? findExecutable("osascript", FALLBACK_OSASCRIPT_PATHS, undefined, env.PATH ?? "")
  if (!osascriptBin) {
    return { kind: "unavailable", reason: "`osascript` was not found on PATH" }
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
  const promptText = [
    reason ? `${actor}: ${singleLine(reason)}` : `${actor} wants to run a command with administrator privileges.`,
    "",
    `$ sudo ${command}`,
  ].join("\n")
  const innerCmd = `(cd ${shellQuote(cwd)} && ${shellQuote(shell)} -c ${shellQuote(command)}) > ${shellQuote(outFile)} 2> ${shellQuote(errFile)}; printf '%s' "$?" > ${shellQuote(codeFile)}`

  try {
    return await new Promise<NativeSudoOutcome>((resolve, reject) => {
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(osascriptBin, ["-e", MACOS_SUDO_APPLESCRIPT, innerCmd, promptText], {
          cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        })
      } catch (error) {
        resolve({ kind: "unavailable", reason: error instanceof Error ? error.message : String(error) })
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

      const finish = (outcome?: NativeSudoOutcome, err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
        if (err) {
          reject(new Error(scrub(err.message)))
          return
        }
        resolve(outcome!)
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
      child.on("error", (err) => finish({ kind: "unavailable", reason: err.message }))
      child.on("close", (code) => {
        if (timedOut) {
          let stdout = ""
          let stderr = ""
          try {
            stdout = readFileSync(outFile, "utf8").slice(0, MAX_OUTPUT_CHARS)
            stderr = readFileSync(errFile, "utf8").slice(0, MAX_OUTPUT_CHARS)
          } catch {}
          return finish({ kind: "ok", output: formatCommandOutput(null, stdout, stderr, true, timeoutMs, scrub) })
        }
        if (code !== 0) {
          const trimmedErr = osaStderr.trim()
          if (/User canceled|\(-128\)/i.test(trimmedErr)) {
            return finish(undefined, new Error("User cancelled sudo request"))
          }
          if (/No user interaction allowed|\(-1713\)|WindowServer|cannot open display/i.test(trimmedErr)) {
            return finish({ kind: "unavailable", reason: trimmedErr || "No graphical macOS session available" })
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
        return finish({ kind: "ok", output: formatCommandOutput(parsedCode, stdout, stderr, false, timeoutMs, scrub) })
      })
    })
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  }
}

/** Checks whether `sudo` currently holds a valid credential ticket (or NOPASSWD) without prompting. */
export function hasSudoTicket(options?: { sudoBin?: string; env?: Record<string, string | undefined>; timeoutMs?: number }): Promise<boolean> {
  if (process.platform === "win32") return Promise.resolve(false)
  const sudoBin = options?.sudoBin ?? findRealSudo()
  if (!sudoBin) return Promise.resolve(false)
  const timeoutMs = options?.timeoutMs ?? CHECK_TIMEOUT_MS
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(sudoBin, ["-n", "true"], {
        env: options?.env ?? cleanSudoEnv(),
        stdio: ["ignore", "ignore", "ignore"],
      })
    } catch {
      return finish(false)
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM")
      } catch {}
      finish(false)
    }, timeoutMs)
    child.once("error", () => finish(false))
    child.once("close", (code) => finish(code === 0))
  })
}

export type ValidatePasswordResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly fatal?: boolean; readonly message: string }

/**
 * Validates the user's password via `sudo -S -v -p ""` (piped over stdin, never via args).
 * Also refreshes sudo's own timestamp when sudoers allows timestamp caching.
 */
export function validateSudoPassword(
  password: string,
  options?: { sudoBin?: string; env?: Record<string, string | undefined>; timeoutMs?: number; signal?: AbortSignal },
): Promise<ValidatePasswordResult> {
  if (process.platform === "win32") return Promise.resolve({ ok: false, fatal: true, message: "sudo is not supported on Windows" })
  const sudoBin = options?.sudoBin ?? findRealSudo()
  if (!sudoBin) return Promise.resolve({ ok: false, fatal: true, message: "sudo executable was not found on PATH" })
  const timeoutMs = options?.timeoutMs ?? VALIDATE_TIMEOUT_MS

  return new Promise<ValidatePasswordResult>((resolve) => {
    let settled = false
    let stderr = ""
    const finish = (result: ValidatePasswordResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options?.signal?.removeEventListener("abort", onAbort)
      resolve(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(sudoBin, ["-S", "-v", "-p", ""], {
        env: options?.env ?? cleanSudoEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      })
    } catch (error) {
      return finish({ ok: false, fatal: true, message: error instanceof Error ? error.message : String(error) })
    }

    const onAbort = () => {
      try {
        child.kill("SIGTERM")
      } catch {}
      finish({ ok: false, fatal: true, message: "Sudo authentication was interrupted" })
    }
    if (options?.signal?.aborted) return onAbort()
    options?.signal?.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM")
      } catch {}
      finish({ ok: false, fatal: true, message: "Sudo authentication timed out" })
    }, timeoutMs)

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8")
    })
    child.stdin?.on("error", () => {})
    child.stdin?.end(`${password}\n`)

    child.once("error", (error) => finish({ ok: false, fatal: true, message: error.message }))
    child.once("close", (code) => {
      if (code === 0) return finish({ ok: true })
      const cleanErr = scrubPassword(stderr, password).trim()
      if (/not in the sudoers|may not run sudo|no new privileges|effective uid is not 0/i.test(cleanErr)) {
        return finish({ ok: false, fatal: true, message: cleanErr || "Current user is not allowed to run sudo" })
      }
      return finish({ ok: false, message: "Incorrect password — try again" })
    })
  })
}

interface SudoRunResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

function spawnSudoCommand(options: {
  readonly sudoBin: string
  readonly shell: string
  readonly command: string
  readonly cwd: string
  readonly env: Record<string, string | undefined>
  readonly passwordForRun?: string
  readonly timeoutMs: number
  readonly signal: AbortSignal
}): Promise<SudoRunResult> {
  const { sudoBin, shell, command, cwd, env, passwordForRun, timeoutMs, signal } = options
  const sudoArgs = passwordForRun ? ["-S", "-p", "", "--", shell, "-c", command] : ["-n", "--", shell, "-c", command]

  return new Promise<SudoRunResult>((resolve, reject) => {
    // Keep the child in the same process session (no `detached: true` / `setsid()`) so sudo recognizes
    // the session/TTY-scoped credential ticket validated by `validateSudoPassword` and `hasSudoTicket`.
    const child = spawn(sudoBin, sudoArgs, {
      cwd,
      env,
      stdio: [passwordForRun ? "pipe" : "ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false

    const killChild = () => {
      try {
        child.kill("SIGTERM")
      } catch {}
    }

    const finish = (err?: Error, exitCode?: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      if (err) {
        reject(err)
        return
      }
      resolve({ exitCode: exitCode ?? null, stdout, stderr, timedOut })
    }

    const onAbort = () => {
      killChild()
      finish(new Error("Sudo command was interrupted"))
    }
    if (signal.aborted) return onAbort()
    signal.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      killChild()
    }, timeoutMs)

    if (passwordForRun && child.stdin) {
      child.stdin.on("error", () => {})
      child.stdin.end(`${passwordForRun}\n`)
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stdout.length)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stderr.length)
    })
    child.on("error", (err) => finish(err))
    child.on("close", (code) => finish(undefined, code))
  })
}

const SUDO_VALUE_FLAGS = new Set(["-u", "-g", "-C", "-D", "-R", "-T", "-p", "-r", "-t", "-h", "-U", "--user", "--group", "--close-from", "--chdir", "--chroot", "--command-timeout", "--prompt", "--role", "--type", "--host", "--other-user"])

/** Extracts every normalized simple command resource from a sudo command string (with opaque fallback). */
export function sudoCommandResources(command: string): string[] {
  const trimmed = command.trim()
  if (!trimmed) return []
  const parsed = parseShell(trimmed)
  if (parsed.opaque || parsed.commands.length === 0) return [trimmed]
  return parsed.commands.map((item) => item.resource)
}

/** Strips a leading `sudo` executable and its flags from a recorded `MI_SUDO_CMD` string. */
export function stripSudoPrefix(command: string): string {
  const trimmed = command.trim()
  const match = /^(?:(?:\/\S+\/)?sudo)\s+([\s\S]+)$/.exec(trimmed)
  if (!match) return trimmed
  const tokens = match[1]!.trim().split(/\s+/)
  let i = 0
  while (i < tokens.length) {
    const arg = tokens[i]!
    if (arg === "--") {
      i++
      break
    }
    if (SUDO_VALUE_FLAGS.has(arg)) {
      i += i + 1 < tokens.length ? 2 : 1
      continue
    }
    if (arg.startsWith("-") && arg !== "-") {
      i++
      continue
    }
    break
  }
  return tokens.slice(i).join(" ") || match[1]!.trim()
}

/** Runs an elevated command through Mi's built-in sudo flow (used by the `sudo` MCP tool). */
export async function execSudo(input: SudoExecInput, ctx: SudoOpContext, signal: AbortSignal): Promise<string> {
  const platform = ctx.platform ?? process.platform
  if (platform === "win32") throw new Error("`sudo` is not supported on Windows")
  const command = input.command.trim()
  if (!command) throw new Error("`command` is required")
  const reason = input.reason?.trim() || undefined
  const cwd = input.cwd ? path.resolve(ctx.directory, input.cwd) : ctx.directory

  const denied = await ctx.checkDeny?.("sudo", sudoCommandResources(command))
  if (denied) throw new Error(denied)

  const env = cleanSudoEnv(undefined, ctx.env ?? process.env)
  const shell = ctx.shell ?? env.SHELL ?? "/bin/sh"
  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS)
  const baseScrub = (text: string) => text
  const promptMode = ctx.promptMode ?? "auto"

  if (promptMode !== "tui") {
    let nativeOutcome: NativeSudoOutcome = { kind: "unavailable", reason: `no native sudo prompt for platform ${platform}` }
    if (platform === "linux") {
      nativeOutcome = await execSudoNativeLinux({ command, reason, cwd, shell, timeoutMs, env, ctx, scrub: baseScrub, signal })
    } else if (platform === "darwin") {
      nativeOutcome = await execSudoNativeDarwin({ command, reason, cwd, shell, timeoutMs, env, ctx, scrub: baseScrub, signal })
    }
    if (nativeOutcome.kind === "ok") return nativeOutcome.output
    if (promptMode === "native") {
      throw new Error(`Native OS sudo prompt is unavailable: ${nativeOutcome.reason}`)
    }
  }

  const sudoBin = ctx.sudoBin ?? findRealSudo(undefined, env.PATH ?? "")
  if (!sudoBin) throw new Error("`sudo` was not found on PATH")

  let authenticated = await hasSudoTicket({ sudoBin, env })
  let submittedPassword: string | undefined
  let passwordForRun: string | undefined
  let error: string | undefined
  let attempt = 1
  let emptyRetries = 0

  while (attempt <= MAX_AUTH_ATTEMPTS) {
    if (signal.aborted) throw new Error("Sudo request was interrupted")
    const reply = await ctx.promptSudo(
      {
        source: "tool",
        command,
        ...(reason ? { reason } : {}),
        cwd,
        authenticated,
        ...(error ? { error } : {}),
        attempt,
      },
      signal,
    )
    if (!reply || reply.action !== "approve") {
      throw new Error("User cancelled sudo request")
    }

    if (authenticated && !reply.password) {
      // Re-check in case the ticket expired while the popup was open.
      if (await hasSudoTicket({ sudoBin, env })) {
        passwordForRun = undefined
        break
      }
      authenticated = false
      error = "Sudo ticket expired — enter your password"
      continue
    }

    const password = reply.password ?? ""
    if (!password) {
      emptyRetries++
      if (emptyRetries > MAX_AUTH_ATTEMPTS) throw new Error("Sudo password was empty")
      error = "Password cannot be empty"
      continue
    }

    const validation = await validateSudoPassword(password, { sudoBin, env, signal })
    if (!validation.ok) {
      if (validation.fatal) throw new Error(validation.message)
      if (attempt >= MAX_AUTH_ATTEMPTS) {
        throw new Error(`Sudo authentication failed after ${MAX_AUTH_ATTEMPTS} incorrect password attempts`)
      }
      attempt++
      error = `${validation.message} (${attempt}/${MAX_AUTH_ATTEMPTS})`
      authenticated = false
      continue
    }

    // Prefer non-interactive execution if sudo cached the ticket; fall back to piping the just-validated
    // password once when sudoers disables timestamp caching (`timestamp_timeout=0` or strict `tty_tickets`).
    submittedPassword = password
    const ticketActive = await hasSudoTicket({ sudoBin, env })
    passwordForRun = ticketActive ? undefined : password
    break
  }

  const scrub = (text: string) => (submittedPassword ? scrubPassword(text, submittedPassword) : text)

  try {
    let result = await spawnSudoCommand({ sudoBin, shell, command, cwd, env, passwordForRun, timeoutMs, signal })
    // Defensive retry: if `sudo -n` still reports a password is required (e.g. per-command sudoers rule
    // or ticket expiry race) and we already validated a password in this call, run once with `sudo -S`.
    if (
      !passwordForRun &&
      submittedPassword &&
      !result.timedOut &&
      result.exitCode === 1 &&
      !result.stdout &&
      /sudo:\s*a password is required/i.test(result.stderr)
    ) {
      result = await spawnSudoCommand({
        sudoBin,
        shell,
        command,
        cwd,
        env,
        passwordForRun: submittedPassword,
        timeoutMs,
        signal,
      })
    }
    return formatCommandOutput(result.exitCode, result.stdout, result.stderr, result.timedOut, timeoutMs, scrub)
  } catch (err) {
    throw new Error(scrub(err instanceof Error ? err.message : String(err)))
  }
}

// ── Transparent SUDO_ASKPASS & sudo PATH Shim ────────────────────────────────────────────────

export const sudoDirOf = (dataDir: string) => path.join(dataDir, "sudo")
export const sudoShimDirOf = (dataDir: string) => path.join(sudoDirOf(dataDir), "bin")

function writeExecutableAtomically(filePath: string, content: string): void {
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {}
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    writeFileSync(tmp, content, { mode: 0o700 })
    chmodSync(tmp, 0o700)
    renameSync(tmp, filePath)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

/**
 * Creates `<dataDir>/sudo/bin/sudo` (mode 0700), a tiny POSIX shim that injects `-A` when
 * `SUDO_ASKPASS` is configured and stdin is not a TTY (unless caller already passed `-A`/`-S`/`-n`/`-V`/`-K`/`--help`).
 * Also exports `MI_SUDO_CMD` and `MI_SUDO_CWD` so Mi's popup can show the exact command being elevated.
 */
export function ensureSudoShim(dataDir: string, realSudo?: string): string | undefined {
  if (process.platform === "win32") return undefined
  const shimDir = sudoShimDirOf(dataDir)
  const resolved = realSudo ?? findRealSudo(shimDir)
  if (!resolved) return undefined

  const script = `#!/bin/sh
REAL_SUDO=${shellQuote(resolved)}
if [ -t 0 ] || [ -z "\${SUDO_ASKPASS:-}" ] || [ ! -x "\${SUDO_ASKPASS}" ]; then
  exec "$REAL_SUDO" "$@"
fi
if [ "$#" -eq 1 ] && [ "$1" = "-h" ]; then
  exec "$REAL_SUDO" "$@"
fi
SKIP_A=0
EXPECT_VAL=0
for arg in "$@"; do
  if [ "$EXPECT_VAL" = "1" ]; then
    EXPECT_VAL=0
    continue
  fi
  case "$arg" in
    --) break ;;
    -A|--askpass|-S|--stdin|-n|--non-interactive|-V|--version|--help|-K|--remove-timestamp)
      SKIP_A=1
      break
      ;;
    -u|-g|-C|-D|-h|-p|-r|-t|-T|-U|-R|-d)
      EXPECT_VAL=1
      ;;
    --user|--group|--close-from|--host|--prompt|--role|--type|--command-timeout|--other-user|--chroot|--chdir)
      EXPECT_VAL=1
      ;;
    --*) ;;
    -[ugCDhprtTURd]*) ;;
    -*)
      case "$arg" in
        *[ASnVK]*)
          SKIP_A=1
          break
          ;;
      esac
      ;;
    *)
      break
      ;;
  esac
done
export MI_SUDO_CMD="sudo $*"
export MI_SUDO_CWD="$PWD"
if [ "$SKIP_A" = "1" ]; then
  exec "$REAL_SUDO" "$@"
fi
exec "$REAL_SUDO" -A "$@"
`
  writeExecutableAtomically(path.join(shimDir, "sudo"), script)
  return shimDir
}

/** Creates a session-scoped `SUDO_ASKPASS` wrapper executable (mode 0700). */
export function writeAskpassScript(options: {
  readonly dataDir: string
  readonly token: string
  readonly url: string
  readonly askpassCommand: ReadonlyArray<string>
}): string {
  const filePath = path.join(sudoDirOf(options.dataDir), `askpass-${options.token}`)
  const execLine = [...options.askpassCommand, "--url", options.url].map(shellQuote).join(" ")
  const script = `#!/bin/sh
exec ${execLine} --prompt "\${1:-}"
`
  writeExecutableAtomically(filePath, script)
  return filePath
}

/** Removes a session's temporary askpass script. */
export function removeAskpassScript(filePath: string | undefined): void {
  if (!filePath) return
  try {
    rmSync(filePath, { force: true })
  } catch {}
}

/** Builds the environment overrides that enable transparent `SUDO_ASKPASS` for a session. */
export function buildSudoEnv(options: {
  readonly shimDir?: string
  readonly askpassPath: string
  readonly url: string
  readonly basePath?: string
}): Record<string, string> {
  const env: Record<string, string> = {
    SUDO_ASKPASS: options.askpassPath,
    MI_SUDO_URL: options.url,
  }
  if (options.shimDir) {
    const base = options.basePath ?? process.env.PATH ?? ""
    const parts = base.split(path.delimiter).filter(Boolean)
    const normalizedShim = path.resolve(options.shimDir)
    const deduped = parts.filter((entry) => path.resolve(entry) !== normalizedShim)
    env.PATH = [options.shimDir, ...deduped].join(path.delimiter)
  }
  return env
}
