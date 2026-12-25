// Live smoke runner for all 10 built-in harnesses (uses your local CLI sign-ins).
// Usage:
//   bun packages/core/scripts/harness-smoke.ts list
//   bun packages/core/scripts/harness-smoke.ts <harness|all> [--model <id>] [--timeout <sec>] [prompt]
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Driver } from "../src/driver"
import { AntigravityDriver } from "../src/drivers/antigravity"
import { ClaudeDriver } from "../src/drivers/claude"
import { CodexDriver } from "../src/drivers/codex"
import { CopilotDriver } from "../src/drivers/copilot"
import { CursorDriver } from "../src/drivers/cursor"
import { FxDriver } from "../src/drivers/fx"
import { KiroDriver } from "../src/drivers/kiro"
import { MuseDriver } from "../src/drivers/muse"
import { OpenCodeDriver } from "../src/drivers/opencode"
import { PiDriver } from "../src/drivers/pi"

const DEFAULT_PROMPT = "Run `cat hello.txt`, then append a line 'world' to hello.txt. Be brief."
const DEFAULT_TIMEOUT_SEC = 120

export const HARNESS_FACTORIES: Record<string, () => Driver> = {
  claude: () => new ClaudeDriver(),
  codex: () => new CodexDriver(),
  antigravity: () => new AntigravityDriver(),
  copilot: () => new CopilotDriver(),
  cursor: () => new CursorDriver(),
  fx: () => new FxDriver(),
  kiro: () => new KiroDriver(),
  muse: () => new MuseDriver(),
  opencode: () => new OpenCodeDriver(),
  pi: () => new PiDriver(),
}

const HELP = `Usage: bun packages/core/scripts/harness-smoke.ts <list|all|harness> [options] [prompt]

Harnesses: ${Object.keys(HARNESS_FACTORIES).join(", ")}

Options:
  --model <id>       Override the harness's default model (or set MODEL=...)
  --timeout <sec>    Per-turn timeout in seconds (default: ${DEFAULT_TIMEOUT_SEC})
  -h, --help         Show this help
`

export interface SmokeOptions {
  readonly target: string
  readonly model?: string
  readonly timeoutSec: number
  readonly prompt: string
  readonly help: boolean
}

export function parseSmokeArgs(argv: ReadonlyArray<string>): SmokeOptions {
  let target: string | undefined
  let model = process.env.MODEL || undefined
  let timeoutSec = DEFAULT_TIMEOUT_SEC
  const promptParts: string[] = []
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "-h" || arg === "--help") {
      help = true
      continue
    }
    if (arg === "--model") {
      const value = argv[++i]
      if (!value) throw new Error("harness-smoke: --model requires a value")
      model = value
      continue
    }
    if (arg === "--timeout") {
      const value = argv[++i]
      const parsed = Number(value)
      if (!value || !Number.isFinite(parsed) || parsed <= 0) throw new Error("harness-smoke: --timeout requires a positive number")
      timeoutSec = parsed
      continue
    }
    if (arg.startsWith("-")) throw new Error(`harness-smoke: unknown option ${arg}`)
    if (!target) target = arg
    else promptParts.push(arg)
  }

  if (help) return { target: "help", model, timeoutSec, prompt: DEFAULT_PROMPT, help: true }
  if (!target) throw new Error("harness-smoke: specify `list`, `all`, or a harness id (use --help for usage)")
  if (target !== "list" && target !== "all" && !(target in HARNESS_FACTORIES)) {
    throw new Error(`harness-smoke: unknown harness "${target}" (valid: ${Object.keys(HARNESS_FACTORIES).join(", ")})`)
  }
  return {
    target,
    ...(model ? { model } : {}),
    timeoutSec,
    prompt: promptParts.length ? promptParts.join(" ") : DEFAULT_PROMPT,
    help: false,
  }
}

async function runOne(id: string, driver: Driver, options: SmokeOptions): Promise<"pass" | "skip" | "fail"> {
  const status = await driver.status()
  if (!status.installed || status.problem) {
    console.log(`[skip] ${id}: ${status.problem ?? "not installed"}`)
    return "skip"
  }
  const model = options.model ?? status.defaultModel ?? status.models[0]?.id ?? "default"
  const directory = mkdtempSync(path.join(os.tmpdir(), `mi-smoke-${id}-`))
  writeFileSync(path.join(directory, "hello.txt"), "hello\n")

  const done = Promise.withResolvers<{ outcome: string; error?: string }>()
  let text = ""
  const session = driver.start(
    { directory, model, agent: "build", access: "project" },
    {
      emit: (event) => {
        if (event.type === "text.delta") text += event.delta
        else if (event.type === "text.done" && !text) text = event.text
        else if (event.type !== "reasoning.delta") console.log(`[${id}] ${JSON.stringify(event).slice(0, 260)}`)
        if (event.type === "turn.completed") {
          done.resolve({ outcome: event.outcome, ...(event.error ? { error: event.error.message } : {}) })
        }
      },
      permission: async (call) => {
        console.log(`[${id}] PERMISSION ${call.name} ${JSON.stringify(call.input).slice(0, 180)}`)
        return { allow: true }
      },
      question: async () => undefined,
      log: (message, extra) => console.log(`[${id}] LOG ${message} ${JSON.stringify(extra ?? "").slice(0, 200)}`),
    },
  )

  const started = performance.now()
  const timer = setTimeout(() => done.reject(new Error(`timed out after ${options.timeoutSec}s`)), options.timeoutSec * 1_000)
  try {
    await session.prompt({ id: "msg_smoke_1", text: options.prompt, files: [] })
    const result = await done.promise
    const ms = Math.round(performance.now() - started)
    if (result.outcome !== "succeeded") {
      console.error(`[fail] ${id} (${model}) ${ms}ms: ${result.outcome}${result.error ? ` — ${result.error}` : ""}`)
      return "fail"
    }
    console.log(`[pass] ${id} (${model}) ${ms}ms native=${session.nativeId ?? "-"} reply=${JSON.stringify(text.trim().slice(0, 120))}`)
    return "pass"
  } catch (error) {
    const ms = Math.round(performance.now() - started)
    console.error(`[fail] ${id} (${model}) ${ms}ms: ${error instanceof Error ? error.message : String(error)}`)
    return "fail"
  } finally {
    clearTimeout(timer)
    await session.close().catch(() => {})
    rmSync(directory, { recursive: true, force: true })
  }
}

async function main() {
  let options: SmokeOptions
  try {
    options = parseSmokeArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  }
  if (options.help) {
    process.stdout.write(HELP)
    return
  }

  if (options.target === "list") {
    const entries = await Promise.all(
      Object.entries(HARNESS_FACTORIES).map(async ([id, factory]) => {
        const status = await factory().status()
        return { id, status }
      }),
    )
    for (const { id, status } of entries) {
      const state = !status.installed ? "missing" : status.problem ? `not-ready (${status.problem})` : `ready (${status.models.length} models, default=${status.defaultModel ?? "-"})`
      console.log(`${id.padEnd(13)} ${state}`)
    }
    return
  }

  const targets = options.target === "all" ? Object.keys(HARNESS_FACTORIES) : [options.target]
  const counts = { pass: 0, skip: 0, fail: 0 }
  for (const id of targets) {
    const outcome = await runOne(id, HARNESS_FACTORIES[id]!(), options)
    counts[outcome]++
  }
  console.log(`\nSummary: ${counts.pass} passed, ${counts.skip} skipped, ${counts.fail} failed`)
  if (counts.fail > 0 || (options.target !== "all" && counts.pass === 0)) process.exit(1)
}

if (import.meta.main) {
  await main()
}
