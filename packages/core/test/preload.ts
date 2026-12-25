// Shared test preload for core, bridge, and cli: isolates HOME/XDG/temp roots, strips ambient credentials,
// defaults SQLite to :memory:, and blocks unintended non-loopback network requests.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

function leaksCredentials(name: string): boolean {
  if (
    /^(?:AWS|AZURE|GOOGLE|GCP|GCLOUD|VERTEX|OPENAI|ANTHROPIC|GEMINI|XAI|CLOUDFLARE|CF_AIG|SNOWFLAKE|AICORE|GITLAB|GITHUB|GH|CLAUDE|CODEX|COPILOT|CURSOR|KIRO|NPM_CONFIG)_/i.test(
      name,
    )
  ) {
    return true
  }
  return /(?:^|_)(?:API_KEY|AUTHORIZATION|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/i.test(name)
}

if (!process.env.MI_TEST_HOME) {
  // Share Bun's transpiler cache across isolated runs and spawned CLI/host children so they don't re-transpile.
  process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ??= path.join(os.tmpdir(), "mi-test-transpiler-cache")

  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mi-test-home-")))
  const temporary = path.join(home, "tmp")
  fs.mkdirSync(temporary)

  process.env.HOME = home
  process.env.MI_TEST_HOME = home
  process.env.XDG_CONFIG_HOME = path.join(home, ".config")
  process.env.XDG_DATA_HOME = path.join(home, ".local", "share")
  process.env.XDG_CACHE_HOME = path.join(home, ".cache")
  process.env.XDG_STATE_HOME = path.join(home, ".local", "state")
  delete process.env.MI_HOME
  for (const name of Object.keys(process.env).filter(leaksCredentials)) delete process.env[name]
  process.env.TMPDIR = temporary
  // Bun caches HOME at startup, so os.homedir() would otherwise return the developer's real home.
  os.homedir = () => home
  if (process.platform === "win32") {
    process.env.USERPROFILE = home
    process.env.TMP = temporary
    process.env.TEMP = temporary
    delete process.env.SHELL
  }

  process.once("exit", () => {
    try {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 })
    } catch {}
  })
}

process.env.MI_DB ??= ":memory:"

const loopback = new Set(["127.0.0.1", "localhost", "[::1]"])
const realFetch = globalThis.fetch
const guardedFetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const parsed = new URL(raw)
    if (loopback.has(parsed.hostname)) return realFetch(input, init)
    const method = init?.method ?? (input instanceof Request ? input.method : "GET")
    return Promise.reject(new Error(`test attempted external network request: ${method} ${raw} — use a loopback server or injected fetch`))
  },
  { preconnect: realFetch.preconnect },
)
globalThis.fetch = guardedFetch
