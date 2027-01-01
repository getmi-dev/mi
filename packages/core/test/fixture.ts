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

/** Returns true while a local child process with `pid` still exists. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Writes a reusable stateful stdio MCP server script for `mcp-client`, `mcp-pool`, and `session` tests. */
export function writeFakeMcpServer(dir: string, name = "fake-mcp.ts"): string {
  const script = path.join(dir, name)
  fs.writeFileSync(
    script,
    `
if (process.env.BOOT_NOISE === "1") console.log("server booting (non-json log)");
const state = new Map<string, string>();
const cancelled: Array<{ requestId: unknown; reason?: unknown }> = [];
let calls = 0;
const decoder = new TextDecoder();
let buf = "";
async function handle(msg: any) {
  if (msg.method === "notifications/cancelled") {
    cancelled.push({ requestId: msg.params?.requestId, reason: msg.params?.reason });
    return;
  }
  if (msg.method === "initialize") {
    const initDelay = Number(process.env.INIT_DELAY_MS ?? 0);
    if (initDelay > 0) await Bun.sleep(initDelay);
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1.0.0" } },
    }));
  } else if (msg.method === "tools/list") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [{ name: "set" }, { name: "get" }, { name: "env" }, { name: "crash" }, { name: "slow" }] },
    }));
  } else if (msg.method === "tools/call") {
    const tool = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    calls++;
    const reply = (text: string) => console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text }] },
    }));
    if (tool === "set") {
      state.set(String(args.key), String(args.value));
      reply(JSON.stringify({ pid: process.pid, calls, tag: process.env.TAG ?? "" }));
    } else if (tool === "get") {
      reply(JSON.stringify({ pid: process.pid, calls, value: state.get(String(args.key)) ?? null, tag: process.env.TAG ?? "", cancelled }));
    } else if (tool === "env") {
      reply(JSON.stringify({
        pid: process.pid,
        cwd: process.cwd(),
        pwd: process.env.PWD ?? null,
        oldpwd: process.env.OLDPWD ?? null,
        miMcpUrl: process.env.MI_MCP_URL ?? null,
        miProxyUrl: process.env.MI_MCP_PROXY_URL ?? null,
        custom: process.env.CUSTOM_VAR ?? null,
        serverEnv: process.env.SERVER_ONLY ?? null,
      }));
    } else if (tool === "crash") {
      console.error("fatal boom from child");
      process.exit(42);
    } else if (tool === "slow") {
      await Bun.sleep(Number(args.delayMs ?? 200));
      reply("slow-ok");
    }
  }
}
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) void handle(JSON.parse(line));
    nl = buf.indexOf("\\n");
  }
}
`,
  )
  return script
}
