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
  BUILTIN_SKILLS,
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
  test("parses source, builtins boolean/map, and harness overrides while counting invalid entries", () => {
    const parsed = parseSkillsConfig({
      source: "~/dotfiles/skills",
      builtins: { "mi-pr": false, "mi-commit": true, bad: "nope" },
      harnesses: { claude: true, kiro: false, custom: "~/.custom/skills", empty: "   " },
    })
    expect(parsed.config).toEqual({
      source: "~/dotfiles/skills",
      builtins: { "mi-pr": false, "mi-commit": true },
      harnesses: { claude: true, kiro: false, custom: "~/.custom/skills" },
    })
    expect(parsed.invalid).toBe(2)
  })
})

describe("built-in skills & deduplicated cross-harness sync", () => {
  test("never mutates disk on startup refresh before first explicit sync", () => {
    const { home, base } = setupSandbox(["claude", "codex"])
    const result = refreshManagedSkills(base)
    expect(result.actions).toEqual([])
    expect(existsSync(path.join(home, ".agents", "skills", "mi-commit"))).toBe(false)
    expect(existsSync(path.join(home, ".claude", "skills", "mi-commit"))).toBe(false)
  })

  test("links built-ins into ~/.agents/skills, mirrors to isolated harnesses, and avoids duplicates on native/via-claude harnesses", () => {
    const { home, dataDir, base } = setupSandbox(["claude", "codex", "agy", "opencode", "copilot", "cursor-agent", "kiro-cli"])
    const sharedDir = path.join(home, ".agents", "skills")
    createSkill(sharedDir, "deploy-app", "Deploy the app")

    const synced = syncSkills(base)
    const builtinDir = path.join(dataDir, "skills", "builtin")

    // Built-ins materialized and symlinked into ~/.agents/skills
    for (const builtin of BUILTIN_SKILLS) {
      const link = path.join(sharedDir, builtin.name)
      expect(lstatSync(link).isSymbolicLink()).toBe(true)
      expect(readlinkSync(link)).toBe(path.join(builtinDir, builtin.name))
      expect(classifySkillPath(link, { home })).toBe("builtin")
    }

    // discoverSkillOrigins recognizes Mi built-ins even through ~/.agents/skills symlinks
    const origins = discoverSkillOrigins([{ dir: sharedDir, origin: "shared" }])
    expect(origins.get("mi-commit")).toBe("builtin")
    expect(origins.get("mi-improve")).toBe("builtin")
    expect(origins.get("deploy-app")).toBe("shared")

    // Isolated harnesses (claude, kiro) receive per-skill symlinks for built-ins + user skills
    for (const dir of [path.join(home, ".claude", "skills"), path.join(home, ".kiro", "skills")]) {
      expect(lstatSync(path.join(dir, "deploy-app")).isSymbolicLink()).toBe(true)
      expect(lstatSync(path.join(dir, "mi-commit")).isSymbolicLink()).toBe(true)
      expect(lstatSync(path.join(dir, "mi-pr")).isSymbolicLink()).toBe(true)
      expect(lstatSync(path.join(dir, "mi-pr-review")).isSymbolicLink()).toBe(true)
      expect(lstatSync(path.join(dir, "mi-1password")).isSymbolicLink()).toBe(true)
      expect(lstatSync(path.join(dir, "mi-improve")).isSymbolicLink()).toBe(true)
    }

    // Native ~/.agents/skills readers (codex, antigravity, opencode) do NOT get duplicate symlinks
    expect(existsSync(path.join(home, ".codex", "skills"))).toBe(false)
    expect(existsSync(path.join(home, ".gemini", "config", "skills"))).toBe(false)
    expect(existsSync(path.join(home, ".config", "opencode", "skills"))).toBe(false)

    // Inheriting readers (copilot, cursor) inherit ~/.claude/skills when claude is enabled
    expect(existsSync(path.join(home, ".copilot", "skills"))).toBe(false)
    expect(existsSync(path.join(home, ".cursor", "skills"))).toBe(false)

    const byId = new Map(synced.status.harnesses.map((h) => [h.id, h]))
    expect(byId.get("claude")?.state).toBe("synced")
    expect(byId.get("kiro")?.state).toBe("synced")
    expect(byId.get("codex")?.state).toBe("native")
    expect(byId.get("copilot")?.state).toBe("via-claude")
    expect(byId.get("cursor")?.state).toBe("via-claude")

    // Second sync is idempotent
    const second = syncSkills(base)
    expect(second.actions.every((a) => a.action === "unchanged")).toBe(true)
  })

  test("falls back to direct symlinks for copilot/cursor when claude is not installed, and for codex when skills.source is custom", () => {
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

describe("easy toggling for built-in and user skills", () => {
  test("toggling a built-in skill persists to config.json and adds/removes symlinks immediately", () => {
    const { home, configFile, base } = setupSandbox(["claude"])
    syncSkills(base)
    expect(existsSync(path.join(home, ".agents", "skills", "mi-pr"))).toBe(true)
    expect(existsSync(path.join(home, ".claude", "skills", "mi-pr"))).toBe(true)

    // Disable mi-pr
    const off = toggleSkill("mi-pr", false, { ...base, configFile })
    expect(off.enabled).toBe(false)
    expect(existsSync(path.join(home, ".agents", "skills", "mi-pr"))).toBe(false)
    expect(existsSync(path.join(home, ".claude", "skills", "mi-pr"))).toBe(false)
    const saved = JSON.parse(readFileSync(configFile, "utf8"))
    expect(saved.skills.builtins["mi-pr"]).toBe(false)

    // Re-enable mi-pr
    const on = toggleSkill("mi-pr", true, { ...base, configFile, config: saved.skills })
    expect(on.enabled).toBe(true)
    expect(existsSync(path.join(home, ".agents", "skills", "mi-pr"))).toBe(true)
    expect(existsSync(path.join(home, ".claude", "skills", "mi-pr"))).toBe(true)
  })

  test("toggling a user skill parks it in .disabled/ and removes/restores harness symlinks cleanly", () => {
    const { home, configFile, base } = setupSandbox(["claude"])
    const sharedDir = path.join(home, ".agents", "skills")
    createSkill(sharedDir, "my-workflow", "Custom workflow")
    syncSkills(base)
    expect(lstatSync(path.join(home, ".claude", "skills", "my-workflow")).isSymbolicLink()).toBe(true)

    // Toggle off
    const off = toggleSkill("my-workflow", undefined, { ...base, configFile })
    expect(off.enabled).toBe(false)
    expect(existsSync(path.join(sharedDir, "my-workflow"))).toBe(false)
    expect(existsSync(path.join(sharedDir, ".disabled", "my-workflow", "SKILL.md"))).toBe(true)
    expect(existsSync(path.join(home, ".claude", "skills", "my-workflow"))).toBe(false)

    // Toggle back on
    const on = toggleSkill("my-workflow", undefined, { ...base, configFile })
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

    // Sync with backup replaces claude-only with managed symlink, plus built-ins
    syncSkills({ ...base, backup: true })
    expect(lstatSync(path.join(claudeDir, "mi-commit")).isSymbolicLink()).toBe(true)

    // Add an unmanaged local skill in claude; unlink must preserve it
    createSkill(claudeDir, "untouched-local")
    const unlinked = unlinkSkills(base)
    expect(unlinked.actions.some((a) => a.target === "claude" && a.skill === "mi-commit" && a.action === "unlinked")).toBe(true)
    expect(unlinked.actions.some((a) => a.target === "shared" && a.skill === "mi-commit" && a.action === "unlinked")).toBe(true)
    expect(existsSync(path.join(claudeDir, "mi-commit"))).toBe(false)
    expect(existsSync(path.join(home, ".agents", "skills", "mi-commit"))).toBe(false)
    expect(existsSync(path.join(claudeDir, "untouched-local", "SKILL.md"))).toBe(true)
    expect(existsSync(path.join(home, ".agents", "skills", "claude-only", "SKILL.md"))).toBe(true)

    const formatted = formatSkillsStatus(inspectSkills(base), home)
    expect(formatted).toContain("Source: ~/.agents/skills")
    expect(formatted).toContain("mi-commit")
    expect(formatted).toContain("Harnesses:")
  })
})
