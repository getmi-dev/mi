// Shared test fixtures for core, bridge, and cli: temp directories, fast git repo setup,
// deadline-based async waiting, and isolated subprocess environments.
import fs from "node:fs"
import fsPromises from "node:fs/promises"
import os from "node:os"
import path from "node:path"

// Shared across isolated subprocesses so spawned Bun CLIs/hosts reuse compiled bytecode instead of re-transpiling.
export const transpilerCache = path.join(os.tmpdir(), "mi-test-transpiler-cache")

/** Removes a directory recursively, retrying on Windows EBUSY after forcing GC. */
export async function removeDir(dir: string, retries = 30): Promise<void> {
  try {
    await fsPromises.rm(dir, { recursive: true, force: true })
  } catch (error) {
    if (retries === 0 || !error || typeof error !== "object" || !("code" in error) || error.code !== "EBUSY") throw error
    Bun.gc(true)
    await Bun.sleep(100)
    return removeDir(dir, retries - 1)
  }
}

/** Creates a canonical temporary directory usable with `using` or `await using`. */
export function tmpdir(prefix = "mi-test-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  return {
    path: dir,
    [Symbol.dispose]() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
    },
    [Symbol.asyncDispose]() {
      return removeDir(dir)
    },
  }
}

/** Runs `git` in `cwd` and returns trimmed stdout, throwing with stderr on failure. */
export function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${proc.exitCode}): ${proc.stderr.toString().trim()}`)
  }
  return proc.stdout.toString().trim()
}

// Appended directly to `.git/config` instead of spawning one `git config` process per key.
const REPO_CONFIG = `[core]
\tfsmonitor = false
[commit]
\tgpgsign = false
[user]
\temail = test@mi.test
\tname = Test
`

/** Initializes a git repository with repo-local test identity and signing/fsmonitor disabled in one spawn. */
export function initGit(directory: string, branch = "main") {
  git(directory, "init", "-q", "-b", branch)
  fs.appendFileSync(path.join(directory, ".git", "config"), REPO_CONFIG)
}

/** Initializes a git repository with optional files and an initial commit. */
export function initRepo(directory: string, files?: Record<string, string>, message = "initial", branch = "main") {
  initGit(directory, branch)
  if (files && Object.keys(files).length > 0) {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(directory, rel)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content)
    }
    git(directory, "add", "-A")
    git(directory, "commit", "-q", "-m", message)
  } else {
    git(directory, "commit", "-q", "--allow-empty", "-m", message)
  }
}

/** Yields through pending microtasks and macrotasks without sleeping an arbitrary fixed duration. */
export async function flush(turns = 2): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
}

/**
 * Polls `read` until `predicate` matches (or truthy when omitted), bounded by elapsed wall-clock time
 * rather than attempt counts. Returns immediately once satisfied.
 */
export async function eventually<T>(
  read: () => T | Promise<T>,
  options: {
    readonly predicate?: (value: T) => boolean
    readonly timeoutMs?: number
    readonly intervalMs?: number
    readonly label?: string
  } = {},
): Promise<T> {
  const predicate = options.predicate ?? ((value: T) => Boolean(value))
  const timeoutMs = options.timeoutMs ?? 5_000
  const intervalMs = options.intervalMs ?? 2
  const deadline = performance.now() + timeoutMs
  let last: T
  for (;;) {
    last = await read()
    if (predicate(last)) return last
    if (performance.now() >= deadline) {
      const detail = options.label ? `: ${options.label}` : ""
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition${detail}`)
    }
    await Bun.sleep(intervalMs)
  }
}

/** Waits until `condition()` returns true, bounded by wall-clock time. */
export async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  options: { readonly timeoutMs?: number; readonly intervalMs?: number; readonly label?: string } = {},
): Promise<void> {
  await eventually(condition, { ...options, predicate: (ready) => ready })
}

/**
 * Builds an environment for a spawned `mi` CLI or host subprocess: isolates `MI_HOME`, clears in-process
 * `MI_DB=":memory:"` so the subprocess uses its own disk database, and shares Bun's transpiler cache.
 */
export function isolatedSubprocessEnv(miHome: string, overrides: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  return {
    ...env,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
    MI_HOME: miHome,
    MI_DB: "",
    ...overrides,
  }
}
