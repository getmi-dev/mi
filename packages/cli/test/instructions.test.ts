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

  test("returns exit code 2 on unknown command, invalid options/arguments, and 1 when source is missing", () => {
    const env = makeEnv(["codex"])
    expect(env.run(["bogus"]).code).toBe(2)
    expect(env.run(["adopt"]).code).toBe(2)
    expect(env.run(["adopt", "nonexistent-harness"]).code).toBe(2)
    expect(env.run(["adopt", path.join(env.home, "missing-agents.md")]).code).toBe(2)
    expect(env.run(["sync", "--harness", "bogus"]).code).toBe(2)
    expect(env.run(["unlink", "--harness", "bogus"]).code).toBe(2)
    expect(env.run(["status", "--harness", "bogus"]).code).toBe(2)
    expect(env.run(["sync", "--harness", ""]).code).toBe(2)
    expect(env.run(["sync"]).code).toBe(1)
    expect(env.run(["--help"]).code).toBe(0)
  })

  test("displays resolved MI_HOME/config path instead of hardcoded ~/.config/mi when MI_HOME points outside HOME", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mi-cli-instructions-mihome-"))
    temps.push(root)
    const home = path.join(root, "home")
    const miHome = path.join(root, "isolated-mi")
    mkdirSync(home, { recursive: true })
    mkdirSync(miHome, { recursive: true })

    const runWithMiHome = (argv: string[]) => {
      const out: string[] = []
      const err: string[] = []
      const code = runInstructions(argv, {
        home,
        env: { HOME: home, MI_HOME: miHome },
        which: () => null,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      })
      return { code, stdout: out.join("\n"), stderr: err.join("\n") }
    }

    const expectedConfigDir = path.join(miHome, "config")
    const status = runWithMiHome(["status"])
    expect(status.code).toBe(0)
    expect(status.stdout).toContain(`Source: ${path.join(expectedConfigDir, "AGENTS.md")} (missing)`)
    expect(status.stdout).toContain(`optional ${expectedConfigDir}/AGENTS.<harness>.md`)
    expect(status.stdout).toContain(`Create ${path.join(expectedConfigDir, "AGENTS.md")}`)
    expect(status.stdout).not.toContain("~/.config/mi")

    const help = runWithMiHome(["--help"])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain(`${expectedConfigDir}/AGENTS.md`)
    expect(help.stdout).not.toContain("~/.config/mi")
  })
})
