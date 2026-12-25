// Lightweight, dependency-free SUDO_ASKPASS helper invoked by `mi askpass` (built binary) or
// `bun packages/core/src/askpass.ts` (dev). Posts the prompt context to `mi host` over loopback,
// waits for the user's built-in sudo popup in the TUI, and prints the password to stdout.

export async function runAskpass(argv: ReadonlyArray<string>): Promise<number> {
  let url = process.env.MI_SUDO_URL ?? ""
  let prompt = ""

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--url" && i + 1 < argv.length) {
      url = argv[++i]!
    } else if (arg === "--prompt" && i + 1 < argv.length) {
      prompt = argv[++i]!
    } else if (!arg.startsWith("-") && !prompt) {
      prompt = arg
    }
  }

  if (!url) return 1

  const command = process.env.MI_SUDO_CMD?.trim() || undefined
  const cwd = process.env.MI_SUDO_CWD?.trim() || process.cwd()

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...(prompt ? { prompt } : {}),
        ...(command ? { command } : {}),
        ...(cwd ? { cwd } : {}),
      }),
    })
    if (!response.ok) return 1
    const data = (await response.json()) as { password?: unknown }
    if (typeof data.password !== "string" || data.password.length === 0) return 1
    process.stdout.write(`${data.password}\n`)
    return 0
  } catch {
    return 1
  }
}

if (import.meta.main) {
  process.exit(await runAskpass(Bun.argv.slice(2)))
}
