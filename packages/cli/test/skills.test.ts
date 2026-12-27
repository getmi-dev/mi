import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { runSkills } from "../src/skills"

const temps: string[] = []

function makeEnv(installed: ReadonlyArray<string> = ["claude", "codex"]) {
  const root = mkdtempSync(path.join(os.tmpdir(), "mi-cli-skills-"))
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
      const code = runSkills(argv, {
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

describe("mi skills CLI", () => {
  test("adopt -> sync -> toggle -> status --json -> unlink lifecycle", () => {
    const env = makeEnv(["claude", "codex"])
    const claudeSkillDir = path.join(env.home, ".claude", "skills", "local-review")
    mkdirSync(claudeSkillDir, { recursive: true })
    writeFileSync(path.join(claudeSkillDir, "SKILL.md"), "---\nname: local-review\ndescription: Local review\n---\n\n# Review\n")

    const adopted = env.run(["adopt", "claude:local-review"])
    expect(adopted.code).toBe(0)
    expect(adopted.stdout).toContain("Adopted local-review")
    expect(existsSync(path.join(env.home, ".agents", "skills", "local-review", "SKILL.md"))).toBe(true)

    const synced = env.run(["sync", "--backup"])
    expect(synced.code).toBe(0)
    expect(lstatSync(path.join(env.home, ".agents", "skills", "mi-commit")).isSymbolicLink()).toBe(true)
    expect(lstatSync(path.join(env.home, ".agents", "skills", "mi-improve")).isSymbolicLink()).toBe(true)
    expect(lstatSync(path.join(env.home, ".claude", "skills", "mi-commit")).isSymbolicLink()).toBe(true)
    expect(lstatSync(path.join(env.home, ".claude", "skills", "mi-improve")).isSymbolicLink()).toBe(true)
    expect(lstatSync(path.join(env.home, ".claude", "skills", "local-review")).isSymbolicLink()).toBe(true)

    // Disable a built-in skill
    const disabled = env.run(["disable", "mi-pr"])
    expect(disabled.code).toBe(0)
    expect(disabled.stdout).toContain("Disabled built-in skill mi-pr")
    expect(existsSync(path.join(env.home, ".agents", "skills", "mi-pr"))).toBe(false)
    expect(existsSync(path.join(env.home, ".claude", "skills", "mi-pr"))).toBe(false)

    // Toggle a user skill off and back on
    const userOff = env.run(["toggle", "local-review"])
    expect(userOff.code).toBe(0)
    expect(userOff.stdout).toContain("Disabled skill local-review")
    expect(existsSync(path.join(env.home, ".agents", "skills", "local-review"))).toBe(false)
    expect(existsSync(path.join(env.home, ".claude", "skills", "local-review"))).toBe(false)

    const userOn = env.run(["enable", "local-review"])
    expect(userOn.code).toBe(0)
    expect(existsSync(path.join(env.home, ".agents", "skills", "local-review", "SKILL.md"))).toBe(true)
    expect(lstatSync(path.join(env.home, ".claude", "skills", "local-review")).isSymbolicLink()).toBe(true)

    // Status --json reports synced claude & native codex
    const statusJson = env.run(["status", "--json"])
    expect(statusJson.code).toBe(0)
    const parsed = JSON.parse(statusJson.stdout) as { harnesses: Array<{ id: string; state: string }> }
    expect(parsed.harnesses.find((h) => h.id === "claude")?.state).toBe("synced")
    expect(parsed.harnesses.find((h) => h.id === "codex")?.state).toBe("native")

    // Unlink removes Mi-managed symlinks cleanly
    const unlinked = env.run(["unlink"])
    expect(unlinked.code).toBe(0)
    expect(existsSync(path.join(env.home, ".agents", "skills", "mi-commit"))).toBe(false)
    expect(existsSync(path.join(env.home, ".claude", "skills", "mi-commit"))).toBe(false)
  })

  test("returns exit code 2 on unknown command or missing args and 0 on --help", () => {
    const env = makeEnv(["claude"])
    expect(env.run(["bogus"]).code).toBe(2)
    expect(env.run(["toggle"]).code).toBe(2)
    expect(env.run(["adopt"]).code).toBe(2)
    expect(env.run(["--help"]).code).toBe(0)
  })
})
