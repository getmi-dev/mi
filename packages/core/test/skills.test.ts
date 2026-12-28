import { afterEach, describe, expect, test } from "bun:test"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { classifySkillPath, discoverSkillOrigins } from "../src/drivers/skill-origin"
import {
  adoptSkill,
  formatSkillsStatus,
  inspectSkills,
  parseSkillsConfig,
  refreshManagedSkills,
  syncSkills,
  toggleSkill,
  unlinkSkills,
} from "../src/skills"

const temps: string[] = []

function setupSandbox(installedBinaries: ReadonlyArray<string> = []) {
  const root = mkdtempSync(path.join(os.tmpdir(), "mi-skills-"))
  temps.push(root)
  const home = path.join(root, "home")
  const configDir = path.join(home, ".config", "mi")
  const dataDir = path.join(home, ".local", "share", "mi")
  const configFile = path.join(configDir, "config.json")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  const binSet = new Set(installedBinaries)
  const base = {
    configDir,
    dataDir,
    home,
    env: { HOME: home } as NodeJS.ProcessEnv,
    which: (bin: string) => (binSet.has(bin) ? `/usr/bin/${bin}` : null),
  }
  return { root, home, configDir, dataDir, configFile, base }
}

function createSkill(dir: string, name: string, description = `Skill ${name}`) {
  const skillDir = path.join(dir, name)
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(path.join(skillDir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`)
  return skillDir
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe("skills config parsing", () => {
  test("parses source and harness overrides, ignores legacy builtins gracefully, and counts invalid entries", () => {
    const parsed = parseSkillsConfig({
      source: "~/dotfiles/skills",
      builtins: { "mi-pr": false, "mi-commit": true },
      harnesses: { claude: true, copilot: false, custom: "~/.custom/skills", empty: "   " },
    })
    expect(parsed.config).toEqual({
      source: "~/dotfiles/skills",
      harnesses: { claude: true, copilot: false, custom: "~/.custom/skills" },
    })
    expect(parsed.invalid).toBe(1)

    const legacyBool = parseSkillsConfig({ builtins: false })
    expect(legacyBool).toEqual({ config: {}, invalid: 0 })
  })
})

describe("deduplicated cross-harness shared skills sync", () => {
  test("never mutates disk on startup refresh before first explicit sync", () => {
    const { home, base } = setupSandbox(["claude", "codex"])
    createSkill(path.join(home, ".agents", "skills"), "deploy-app", "Deploy the app")
    const result = refreshManagedSkills(base)
    expect(result.actions).toEqual([])
    expect(existsSync(path.join(home, ".claude", "skills", "deploy-app"))).toBe(false)
  })

  test("mirrors shared skills to isolated harnesses and avoids duplicates on native/via-claude harnesses", () => {
    const { home, base } = setupSandbox(["claude", "codex", "agy", "opencode", "copilot"])
    const sharedDir = path.join(home, ".agents", "skills")
    createSkill(sharedDir, "deploy-app", "Deploy the app")
    createSkill(sharedDir, "review-pr", "Review pull requests")

    const synced = syncSkills({ ...base, config: { harnesses: { custom: "~/.custom/skills" } } })

    // Shared skills classify as shared
    expect(classifySkillPath(path.join(sharedDir, "deploy-app"), { home })).toBe("shared")
    const origins = discoverSkillOrigins([{ dir: sharedDir, origin: "shared" }])
    expect(origins.get("deploy-app")).toBe("shared")
    expect(origins.get("review-pr")).toBe("shared")

    // Isolated harnesses (claude, custom) receive per-skill symlinks for shared user skills
    for (const dir of [path.join(home, ".claude", "skills"), path.join(home, ".custom", "skills")]) {
      expect(lstatSync(path.join(dir, "deploy-app")).isSymbolicLink()).toBe(true)
      expect(readlinkSync(path.join(dir, "deploy-app"))).toBe(path.join(sharedDir, "deploy-app"))
      expect(lstatSync(path.join(dir, "review-pr")).isSymbolicLink()).toBe(true)
    }

    // Native ~/.agents/skills readers (codex, antigravity, opencode) do NOT get duplicate symlinks
    expect(existsSync(path.join(home, ".codex", "skills"))).toBe(false)
    expect(existsSync(path.join(home, ".gemini", "config", "skills"))).toBe(false)
    expect(existsSync(path.join(home, ".config", "opencode", "skills"))).toBe(false)

    // Inheriting readers (copilot) inherit ~/.claude/skills when claude is enabled
    expect(existsSync(path.join(home, ".copilot", "skills"))).toBe(false)

    const byId = new Map(synced.status.harnesses.map((h) => [h.id, h]))
    expect(byId.get("claude")?.state).toBe("synced")
    expect(byId.get("custom")?.state).toBe("synced")
    expect(byId.get("codex")?.state).toBe("native")
    expect(byId.get("copilot")?.state).toBe("via-claude")

    // Second sync is idempotent
    const second = syncSkills({ ...base, config: { harnesses: { custom: "~/.custom/skills" } } })
    expect(second.actions.every((a) => a.action === "unchanged")).toBe(true)
  })

  test("prunes legacy bundled-skill symlinks on sync/refresh without touching user skills", () => {
    const { home, dataDir, base } = setupSandbox(["claude"])
    const sharedDir = path.join(home, ".agents", "skills")
    const claudeDir = path.join(home, ".claude", "skills")
    const legacyBuiltinDir = path.join(dataDir, "skills", "builtin")
    const skillsDataDir = path.join(dataDir, "skills")

    mkdirSync(sharedDir, { recursive: true })
    mkdirSync(claudeDir, { recursive: true })
    mkdirSync(skillsDataDir, { recursive: true })
    createSkill(sharedDir, "user-skill", "Keep me")

    // Simulate an upgraded user with an old symlink into data/skills/builtin and a recorded harness symlink
    const oldTarget = path.join(legacyBuiltinDir, "mi-commit")
    symlinkSync(oldTarget, path.join(sharedDir, "mi-commit"))
    symlinkSync(path.join(sharedDir, "mi-commit"), path.join(claudeDir, "mi-commit"))
    writeFileSync(
      path.join(skillsDataDir, "state.json"),
      JSON.stringify({
        version: 1,
        initialized: true,
        builtins: { "mi-commit": { targetPath: path.join(sharedDir, "mi-commit"), linkTarget: oldTarget, syncedAt: 1 } },
        harnesses: {
          claude: {
            "mi-commit": {
              targetPath: path.join(claudeDir, "mi-commit"),
              linkTarget: path.join(sharedDir, "mi-commit"),
              syncedAt: 1,
            },
          },
        },
      }),
    )

    const refreshed = refreshManagedSkills(base)
    expect(refreshed.actions.some((a) => a.target === "shared" && a.skill === "mi-commit" && a.action === "pruned")).toBe(true)
    expect(refreshed.actions.some((a) => a.target === "claude" && a.skill === "mi-commit" && a.action === "pruned")).toBe(true)
    expect(existsSync(path.join(sharedDir, "mi-commit"))).toBe(false)
    expect(existsSync(path.join(claudeDir, "mi-commit"))).toBe(false)
    expect(lstatSync(path.join(claudeDir, "user-skill")).isSymbolicLink()).toBe(true)

    const savedState = JSON.parse(readFileSync(path.join(skillsDataDir, "state.json"), "utf8"))
    expect(savedState.builtins).toBeUndefined()
  })

  test("falls back to direct symlinks for copilot when claude is not installed, and for codex when skills.source is custom", () => {
    const { root, home, base } = setupSandbox(["codex", "copilot"])
    const customSource = path.join(root, "custom-skills")
    createSkill(customSource, "custom-flow")

    const synced = syncSkills({ ...base, config: { source: customSource } })
    const byId = new Map(synced.status.harnesses.map((h) => [h.id, h]))
    expect(byId.get("codex")?.mode).toBe("symlink")
    expect(byId.get("copilot")?.mode).toBe("symlink")
    expect(lstatSync(path.join(home, ".codex", "skills", "custom-flow")).isSymbolicLink()).toBe(true)
    expect(lstatSync(path.join(home, ".copilot", "skills", "custom-flow")).isSymbolicLink()).toBe(true)
  })
})

describe("toggling shared user skills", () => {
  test("toggling a shared skill parks it in .disabled/ and removes/restores harness symlinks cleanly", () => {
    const { home, base } = setupSandbox(["claude"])
    const sharedDir = path.join(home, ".agents", "skills")
    createSkill(sharedDir, "my-workflow", "Custom workflow")
    syncSkills(base)
    expect(lstatSync(path.join(home, ".claude", "skills", "my-workflow")).isSymbolicLink()).toBe(true)

    // Toggle off
    const off = toggleSkill("my-workflow", undefined, base)
    expect(off.enabled).toBe(false)
    expect(existsSync(path.join(sharedDir, "my-workflow"))).toBe(false)
    expect(existsSync(path.join(sharedDir, ".disabled", "my-workflow", "SKILL.md"))).toBe(true)
    expect(existsSync(path.join(home, ".claude", "skills", "my-workflow"))).toBe(false)

    // Toggle back on
    const on = toggleSkill("my-workflow", undefined, base)
    expect(on.enabled).toBe(true)
    expect(existsSync(path.join(sharedDir, "my-workflow", "SKILL.md"))).toBe(true)
    expect(lstatSync(path.join(home, ".claude", "skills", "my-workflow")).isSymbolicLink()).toBe(true)
  })
})

describe("safety, adopt, unlink, and formatting", () => {
  test("never overwrites unmanaged copies or foreign symlinks without --backup or --force", () => {
    const { root, home, base } = setupSandbox(["claude"])
    const sharedDir = path.join(home, ".agents", "skills")
    createSkill(sharedDir, "ardia")

    // Existing unmanaged copy in ~/.claude/skills/ardia
    const claudeDir = path.join(home, ".claude", "skills")
    createSkill(claudeDir, "ardia", "Local copy")

    // Foreign symlink in ~/.claude/skills/foreign
    const external = createSkill(root, "external-skill")
    createSkill(sharedDir, "foreign")
    symlinkSync(external, path.join(claudeDir, "foreign"))

    const first = syncSkills(base)
    const ardiaAction = first.actions.find((a) => a.target === "claude" && a.skill === "ardia")
    const foreignAction = first.actions.find((a) => a.target === "claude" && a.skill === "foreign")
    expect(ardiaAction?.action).toBe("skipped")
    expect(foreignAction?.action).toBe("skipped")
    expect(lstatSync(path.join(claudeDir, "ardia")).isDirectory()).toBe(true)

    // With --backup, backs up unmanaged dir and links cleanly
    const backed = syncSkills({ ...base, backup: true })
    expect(backed.actions.find((a) => a.target === "claude" && a.skill === "ardia")?.backupPath).toBe(
      path.join(claudeDir, "ardia.bak"),
    )
    expect(lstatSync(path.join(claudeDir, "ardia")).isSymbolicLink()).toBe(true)
    expect(existsSync(path.join(claudeDir, "ardia.bak", "SKILL.md"))).toBe(true)
  })

  test("adopt pulls harness-local skill into ~/.agents/skills and unlink removes only Mi-managed symlinks", () => {
    const { home, base } = setupSandbox(["claude"])
    const claudeDir = path.join(home, ".claude", "skills")
    createSkill(claudeDir, "claude-only", "Only in claude")

    const adopted = adoptSkill("claude:claude-only", base)
    expect(adopted.length).toBe(1)
    expect(existsSync(path.join(home, ".agents", "skills", "claude-only", "SKILL.md"))).toBe(true)

    // Sync with backup replaces claude-only with managed symlink
    syncSkills({ ...base, backup: true })
    expect(lstatSync(path.join(claudeDir, "claude-only")).isSymbolicLink()).toBe(true)

    // Add an unmanaged local skill in claude; unlink must preserve it
    createSkill(claudeDir, "untouched-local")
    const unlinked = unlinkSkills(base)
    expect(unlinked.actions.some((a) => a.target === "claude" && a.skill === "claude-only" && a.action === "unlinked")).toBe(true)
    expect(existsSync(path.join(claudeDir, "claude-only"))).toBe(false)
    expect(existsSync(path.join(claudeDir, "untouched-local", "SKILL.md"))).toBe(true)
    expect(existsSync(path.join(home, ".agents", "skills", "claude-only", "SKILL.md"))).toBe(true)

    const formatted = formatSkillsStatus(inspectSkills(base), home)
    expect(formatted).toContain("Source: ~/.agents/skills")
    expect(formatted).toContain("claude-only")
    expect(formatted).toContain("Harnesses:")
  })

  test("parses YAML block-scalar skill descriptions and formats status without trailing spaces or nested parens", () => {
    const { home, base } = setupSandbox(["claude", "codex"])
    const foldedDir = path.join(home, ".agents", "skills", "folded-skill")
    mkdirSync(foldedDir, { recursive: true })
    writeFileSync(
      path.join(foldedDir, "SKILL.md"),
      "---\nname: folded-skill\ndescription: >\n  First line of folded\n  description text.\n---\nBody\n",
    )
    const literalDir = path.join(home, ".agents", "skills", "literal-skill")
    mkdirSync(literalDir, { recursive: true })
    writeFileSync(
      path.join(literalDir, "SKILL.md"),
      "---\nname: literal-skill\ndescription: |\n  Line one\n  Line two\n---\nBody\n",
    )
    createSkill(path.join(home, ".codex", "skills"), "folded-skill")

    const report = inspectSkills(base)
    expect(report.skills.find((s) => s.name === "folded-skill")?.description).toBe("First line of folded description text.")
    expect(report.skills.find((s) => s.name === "literal-skill")?.description).toBe("Line one\nLine two")

    const formatted = formatSkillsStatus(report, home)
    expect(formatted).not.toMatch(/enabled +$/m)
    expect(formatted).not.toContain("(Reads ~/.agents/skills natively (")
    expect(formatted).toContain("Reads ~/.agents/skills natively · 1 redundant local copy in ~/.codex/skills")
  })
})
