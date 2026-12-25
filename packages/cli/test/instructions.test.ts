import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { runInstructions } from "../src/instructions"

const temps: string[] = []

function makeEnv(installed: ReadonlyArray<string> = ["claude", "codex"]) {
  const root = mkdtempSync(path.join(os.tmpdir(), "mi-cli-instructions-"))
  temps.push(root)
  const home = path.join(root, "home")
  const configDir = path.join(home, ".config", "mi")
  const dataDir = path.join(home, ".local", "share", "mi")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  const bins = new Set(installed)
  return {
    home,
    configDir,
    dataDir,
    run(argv: string[]) {
      const out: string[] = []
      const err: string[] = []
      const code = runInstructions(argv, {
        configDir,
        dataDir,
        home,
        env: { HOME: home },
        which: (bin) => (bins.has(bin) ? `/usr/bin/${bin}` : null),
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      })
      return { code, stdout: out.join("\n"), stderr: err.join("\n") }
    },
  }
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe("mi instructions CLI", () => {
  test("adopt -> sync -> status --json -> unlink lifecycle", () => {
    const env = makeEnv(["claude", "codex"])
    mkdirSync(path.join(env.home, ".claude"), { recursive: true })
    writeFileSync(path.join(env.home, ".claude", "CLAUDE.md"), "# My global rules\n")

    // Adopt claude's file into ~/.config/mi/AGENTS.md
    const adopted = env.run(["adopt", "claude"])
    expect(adopted.code).toBe(0)
    expect(adopted.stdout).toContain("Adopted ~/.claude/CLAUDE.md -> ~/.config/mi/AGENTS.md")
    expect(readFileSync(path.join(env.configDir, "AGENTS.md"), "utf8")).toBe("# My global rules\n")

    // Sync skips unmanaged claude file and links codex cleanly.
    const synced = env.run(["sync"])
    expect(synced.code).toBe(0)
    expect(synced.stdout).toContain("skipped   claude")
    expect(synced.stdout).toContain("linked    codex")
    expect(readlinkSync(path.join(env.home, ".codex", "AGENTS.md"))).toBe(path.join(env.configDir, "AGENTS.md"))

    // Sync --backup backs up claude's existing file and links it.
    const backedUp = env.run(["sync", "--harness", "claude", "--backup"])
    expect(backedUp.code).toBe(0)
    expect(backedUp.stdout).toContain("updated   claude")
    expect(existsSync(path.join(env.home, ".claude", "CLAUDE.md.bak"))).toBe(true)

    // Status --json reports both synced.
    const statusJson = env.run(["status", "--json"])
    expect(statusJson.code).toBe(0)
    const parsed = JSON.parse(statusJson.stdout) as { sourceExists: boolean; targets: Array<{ id: string; state: string }> }
    expect(parsed.sourceExists).toBe(true)
    expect(parsed.targets.find((t) => t.id === "claude")?.state).toBe("synced")
    expect(parsed.targets.find((t) => t.id === "codex")?.state).toBe("synced")

    // Unlink removes both symlinks cleanly.
    const unlinked = env.run(["unlink"])
    expect(unlinked.code).toBe(0)
    expect(unlinked.stdout).toContain("unlinked  claude")
    expect(unlinked.stdout).toContain("unlinked  codex")
    expect(existsSync(path.join(env.home, ".claude", "CLAUDE.md"))).toBe(false)
    expect(existsSync(path.join(env.home, ".codex", "AGENTS.md"))).toBe(false)
  })

  test("returns exit code 2 on unknown command or bad flags and 1 when source is missing", () => {
    const env = makeEnv(["codex"])
    expect(env.run(["bogus"]).code).toBe(2)
    expect(env.run(["adopt"]).code).toBe(2)
    expect(env.run(["sync"]).code).toBe(1)
    expect(env.run(["--help"]).code).toBe(0)
  })
})
