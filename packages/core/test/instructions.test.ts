import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Core } from "../src/core"
import { methods } from "../src/methods"
import {
  adoptInstructions,
  formatInstructionsStatus,
  inspectInstructions,
  parseInstructionsConfig,
  refreshManagedInstructions,
  renderCombinedInstructions,
  syncInstructions,
  unlinkInstructions,
} from "../src/instructions"

const temps: string[] = []

function setupSandbox(installedBinaries: ReadonlyArray<string> = []) {
  const root = mkdtempSync(path.join(os.tmpdir(), "mi-instructions-"))
  temps.push(root)
  const home = path.join(root, "home")
  const configDir = path.join(home, ".config", "mi")
  const dataDir = path.join(home, ".local", "share", "mi")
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
  return { root, home, configDir, dataDir, base }
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe("instructions config parsing & rendering", () => {
  test("parses booleans and custom paths while counting invalid entries", () => {
    const parsed = parseInstructionsConfig({
      claude: true,
      pi: false,
      kimi: "~/.kimi/AGENTS.md",
      badEmpty: "   ",
      badType: 42,
      "bad id": true,
    })
    expect(parsed.entries).toEqual({
      claude: true,
      pi: false,
      kimi: "~/.kimi/AGENTS.md",
    })
    expect(parsed.invalid).toBe(3)
  })

  test("combines shared AGENTS.md and sidecar cleanly", () => {
    expect(renderCombinedInstructions("# Shared\n\nRule A\n", "## Claude\n\nRule B\n")).toBe(
      "# Shared\n\nRule A\n\n## Claude\n\nRule B\n",
    )
    expect(renderCombinedInstructions("# Shared", "")).toBe("# Shared\n")
  })
})

describe("direct symlink vs generated sidecar sync", () => {
  test("directly symlinks harnesses without sidecars and generates combined files for harnesses with sidecars", () => {
    const { home, configDir, dataDir, base } = setupSandbox(["claude", "codex"])
    const sourcePath = path.join(configDir, "AGENTS.md")
    const claudeSidecar = path.join(configDir, "AGENTS.claude.md")
    writeFileSync(sourcePath, "# Shared rules\n\nAlways write tests.\n")
    writeFileSync(claudeSidecar, "## Claude specifics\n\nPrefer Edit over bash sed.\n")

    const result = syncInstructions(base)
    expect(result.actions.map((a) => [a.id, a.action, a.mode])).toEqual([
      ["claude", "linked", "generated"],
      ["codex", "linked", "direct"],
    ])

    const claudeTarget = path.join(home, ".claude", "CLAUDE.md")
    const codexTarget = path.join(home, ".codex", "AGENTS.md")
    const generatedClaude = path.join(dataDir, "instructions", "claude.md")

    expect(lstatSync(codexTarget).isSymbolicLink()).toBe(true)
    expect(readlinkSync(codexTarget)).toBe(sourcePath)
    expect(readFileSync(codexTarget, "utf8")).toBe("# Shared rules\n\nAlways write tests.\n")

    expect(lstatSync(claudeTarget).isSymbolicLink()).toBe(true)
    expect(readlinkSync(claudeTarget)).toBe(generatedClaude)
    expect(readFileSync(claudeTarget, "utf8")).toBe(
      "# Shared rules\n\nAlways write tests.\n\n## Claude specifics\n\nPrefer Edit over bash sed.\n",
    )

    // Second sync is idempotent.
    const second = syncInstructions(base)
    expect(second.actions.every((a) => a.action === "unchanged")).toBe(true)
    expect(second.status.targets.find((t) => t.id === "claude")?.state).toBe("synced")
    expect(second.status.targets.find((t) => t.id === "codex")?.state).toBe("synced")
  })

  test("switches seamlessly between direct and generated modes when sidecars are added or removed", () => {
    const { home, configDir, dataDir, base } = setupSandbox(["codex"])
    const sourcePath = path.join(configDir, "AGENTS.md")
    const codexSidecar = path.join(configDir, "AGENTS.codex.md")
    const codexTarget = path.join(home, ".codex", "AGENTS.md")
    const generatedCodex = path.join(dataDir, "instructions", "codex.md")
    writeFileSync(sourcePath, "# Shared\n")

    // Initially direct symlink.
    syncInstructions(base)
    expect(readlinkSync(codexTarget)).toBe(sourcePath)

    // Add sidecar -> stale -> refreshManagedInstructions switches to generated file.
    writeFileSync(codexSidecar, "## Codex only\n")
    expect(inspectInstructions(base).targets.find((t) => t.id === "codex")?.state).toBe("stale")

    const refreshed = refreshManagedInstructions(base)
    expect(refreshed.actions.map((a) => [a.id, a.action, a.mode])).toEqual([["codex", "updated", "generated"]])
    expect(readlinkSync(codexTarget)).toBe(generatedCodex)
    expect(readFileSync(codexTarget, "utf8")).toBe("# Shared\n\n## Codex only\n")

    // Remove sidecar -> stale -> refresh switches back to direct symlink and deletes generated file.
    rmSync(codexSidecar)
    expect(inspectInstructions(base).targets.find((t) => t.id === "codex")?.state).toBe("stale")

    const reverted = refreshManagedInstructions(base)
    expect(reverted.actions.map((a) => [a.id, a.action, a.mode])).toEqual([["codex", "updated", "direct"]])
    expect(readlinkSync(codexTarget)).toBe(sourcePath)
    expect(existsSync(generatedCodex)).toBe(false)
  })

  test("respects harness env var overrides and custom ACP paths", () => {
    const { root, home, configDir, base } = setupSandbox(["claude", "codex", "copilot", "opencode", "pi", "kiro-cli", "fx", "muse", "agy"])
    writeFileSync(path.join(configDir, "AGENTS.md"), "# Shared\n")
    const customEnv: NodeJS.ProcessEnv = {
      HOME: home,
      CLAUDE_CONFIG_DIR: path.join(root, "custom-claude"),
      CODEX_HOME: path.join(root, "custom-codex"),
      COPILOT_HOME: path.join(root, "custom-copilot"),
      XDG_CONFIG_HOME: path.join(root, "xdg-config"),
      PI_CODING_AGENT_DIR: path.join(root, "custom-pi"),
      FX_HOME: path.join(root, "custom-fx"),
    }

    const report = inspectInstructions({
      ...base,
      env: customEnv,
      config: { kimi: "~/.kimi/AGENTS.md", fx: false },
      customHarnessNames: { kimi: "Kimi Code" },
    })

    const byId = new Map(report.targets.map((t) => [t.id, t]))
    expect(byId.get("claude")?.targetPath).toBe(path.join(root, "custom-claude", "CLAUDE.md"))
    expect(byId.get("codex")?.targetPath).toBe(path.join(root, "custom-codex", "AGENTS.md"))
    expect(byId.get("antigravity")?.targetPath).toBe(path.join(home, ".gemini", "config", "AGENTS.md"))
    expect(byId.get("copilot")?.targetPath).toBe(path.join(root, "custom-copilot", "copilot-instructions.md"))
    expect(byId.get("opencode")?.targetPath).toBe(path.join(root, "xdg-config", "opencode", "AGENTS.md"))
    expect(byId.get("pi")?.targetPath).toBe(path.join(root, "custom-pi", "AGENTS.md"))
    expect(byId.get("kiro")?.targetPath).toBe(path.join(home, ".kiro", "steering", "AGENTS.md"))
    expect(byId.get("muse")?.targetPath).toBe(path.join(root, "xdg-config", "muse", "AGENTS.md"))
    expect(byId.get("fx")?.enabled).toBe(false)
    expect(byId.get("fx")?.state).toBe("disabled")
    expect(byId.get("kimi")?.targetPath).toBe(path.join(home, ".kimi", "AGENTS.md"))
    expect(byId.get("kimi")?.name).toBe("Kimi Code")
    expect(byId.get("kimi")?.enabled).toBe(true)
  })
})

describe("drift detection & safety", () => {
  test("never clobbers unmanaged files or foreign symlinks without --backup or --force", () => {
    const { home, configDir, base } = setupSandbox(["claude", "pi"])
    writeFileSync(path.join(configDir, "AGENTS.md"), "# Mi Shared\n")

    // Foreign symlink for Claude (e.g., ~/.agents/AGENTS.md)
    const externalAgents = path.join(home, ".agents", "AGENTS.md")
    mkdirSync(path.dirname(externalAgents), { recursive: true })
    writeFileSync(externalAgents, "# Old External\n")
    mkdirSync(path.join(home, ".claude"), { recursive: true })
    const claudeTarget = path.join(home, ".claude", "CLAUDE.md")
    symlinkSync(externalAgents, claudeTarget)

    // Unmanaged regular file for Pi
    mkdirSync(path.join(home, ".pi", "agent"), { recursive: true })
    const piTarget = path.join(home, ".pi", "agent", "AGENTS.md")
    writeFileSync(piTarget, "# Handcrafted Pi rules\n")

    const status = inspectInstructions(base)
    expect(status.targets.find((t) => t.id === "claude")?.state).toBe("foreign-symlink")
    expect(status.targets.find((t) => t.id === "pi")?.state).toBe("unmanaged")
    // Unmanaged/foreign targets do NOT trigger managedBrokenOrDrifted startup warning.
    expect(status.managedBrokenOrDrifted).toHaveLength(0)

    // Default sync skips both safely.
    const safeSync = syncInstructions(base)
    expect(safeSync.actions.map((a) => [a.id, a.action])).toEqual([
      ["claude", "skipped"],
      ["pi", "skipped"],
    ])
    expect(readFileSync(piTarget, "utf8")).toBe("# Handcrafted Pi rules\n")
    expect(readlinkSync(claudeTarget)).toBe(externalAgents)

    // Sync with --backup moves existing targets to .bak and links cleanly.
    const backupSync = syncInstructions({ ...base, backup: true })
    expect(backupSync.actions.map((a) => [a.id, a.action])).toEqual([
      ["claude", "updated"],
      ["pi", "updated"],
    ])
    expect(readFileSync(`${piTarget}.bak`, "utf8")).toBe("# Handcrafted Pi rules\n")
    expect(lstatSync(`${claudeTarget}.bak`).isSymbolicLink()).toBe(true)
    expect(readlinkSync(piTarget)).toBe(path.join(configDir, "AGENTS.md"))
  })

  test("detects direct edits to generated files as drifted and refuses silent auto-overwrite", () => {
    const { configDir, dataDir, base } = setupSandbox(["claude"])
    writeFileSync(path.join(configDir, "AGENTS.md"), "# Shared\n")
    writeFileSync(path.join(configDir, "AGENTS.claude.md"), "## Claude\n")
    syncInstructions(base)

    // Edit generated file directly -> drifted!
    const generatedClaude = path.join(dataDir, "instructions", "claude.md")
    writeFileSync(generatedClaude, "# Manually edited generated file\n")

    const status = inspectInstructions(base)
    expect(status.targets.find((t) => t.id === "claude")?.state).toBe("drifted")
    expect(status.managedBrokenOrDrifted.map((t) => t.id)).toEqual(["claude"])

    // refreshManagedInstructions must NOT clobber drifted files.
    const refreshed = refreshManagedInstructions(base)
    expect(refreshed.actions).toHaveLength(0)
    expect(readFileSync(generatedClaude, "utf8")).toBe("# Manually edited generated file\n")

    // Explicit sync --force repairs it.
    const forced = syncInstructions({ ...base, force: true })
    expect(forced.actions[0]?.action).toBe("updated")
    expect(inspectInstructions(base).targets.find((t) => t.id === "claude")?.state).toBe("synced")
  })

  test("detects broken managed symlinks and surfaces them in managedBrokenOrDrifted", () => {
    const { configDir, base } = setupSandbox(["codex"])
    const sourcePath = path.join(configDir, "AGENTS.md")
    writeFileSync(sourcePath, "# Shared\n")
    syncInstructions(base)

    // Delete source file -> codex symlink is now broken!
    rmSync(sourcePath)
    const status = inspectInstructions(base)
    expect(status.sourceExists).toBe(false)
    expect(status.targets.find((t) => t.id === "codex")?.state).toBe("broken-symlink")
    expect(status.managedBrokenOrDrifted.map((t) => t.id)).toEqual(["codex"])
  })

  test("adopt copies an existing harness file into ~/.config/mi/AGENTS.md and unlink only removes Mi symlinks", () => {
    const { home, configDir, base } = setupSandbox(["claude", "codex"])
    mkdirSync(path.join(home, ".claude"), { recursive: true })
    writeFileSync(path.join(home, ".claude", "CLAUDE.md"), "# Existing Claude instructions\n")

    const adopted = adoptInstructions("claude", base)
    expect(adopted.sourcePath).toBe(path.join(configDir, "AGENTS.md"))
    expect(readFileSync(adopted.sourcePath, "utf8")).toBe("# Existing Claude instructions\n")

    // Sync codex (safe), leave claude unmanaged.
    syncInstructions(base)
    expect(inspectInstructions(base).targets.find((t) => t.id === "codex")?.state).toBe("synced")
    expect(inspectInstructions(base).targets.find((t) => t.id === "claude")?.state).toBe("unmanaged")

    // Unlink removes codex symlink but leaves unmanaged claude file untouched.
    const unlinked = unlinkInstructions(base)
    expect(unlinked.actions.map((a) => [a.id, a.action])).toEqual([["codex", "unlinked"]])
    expect(existsSync(path.join(home, ".codex", "AGENTS.md"))).toBe(false)
    expect(readFileSync(path.join(home, ".claude", "CLAUDE.md"), "utf8")).toBe("# Existing Claude instructions\n")
  })

  test("formats readable status output", () => {
    const { home, configDir, base } = setupSandbox(["claude", "codex"])
    writeFileSync(path.join(configDir, "AGENTS.md"), "# Shared\n")
    writeFileSync(path.join(configDir, "AGENTS.claude.md"), "## Claude\n")
    syncInstructions(base)
    const text = formatInstructionsStatus(inspectInstructions(base), home)
    expect(text).toContain("Source: ~/.config/mi/AGENTS.md (present)")
    expect(text).toContain("Sidecars: AGENTS.claude.md")
    expect(text).toContain("synced (gen)")
    expect(text).toContain("synced")

    // Custom configDir outside $HOME renders full resolved path instead of hardcoded ~/.config/mi.
    const customConfigDir = path.join(os.tmpdir(), "mi-isolated-config-dir")
    const customText = formatInstructionsStatus(
      inspectInstructions({ ...base, configDir: customConfigDir }),
      home,
    )
    expect(customText).toContain(`Source: ${path.join(customConfigDir, "AGENTS.md")} (missing)`)
    expect(customText).toContain(`optional ${customConfigDir}/AGENTS.<harness>.md`)
    expect(customText).toContain(`Create ${path.join(customConfigDir, "AGENTS.md")}`)
    expect(customText).not.toContain("~/.config/mi")
  })
})

describe("Core & RPC integration", () => {
  test("instructions.* RPC and improve.apply refresh managed generated files automatically", () => {
    const { root, home, configDir, dataDir } = setupSandbox()
    const customTarget = path.join(home, ".custom-agent", "AGENTS.md")
    const configFile = path.join(configDir, "config.json")
    writeFileSync(configFile, JSON.stringify({ instructions: { custom: customTarget } }))
    writeFileSync(path.join(configDir, "AGENTS.md"), "# Shared\n")
    writeFileSync(path.join(configDir, "AGENTS.custom.md"), "## Custom only\n")

    const core = new Core({
      dataDir,
      configFile,
      dbFile: ":memory:",
      drivers: [],
      log: () => {},
    })
    const rpc = methods(core, { stop: () => {}, pid: process.pid, build: "test", clients: () => 1 })

    try {
      const synced = rpc["instructions.sync"]({ harnesses: ["custom"] })
      expect(synced.actions[0]?.action).toBe("linked")
      expect(synced.actions[0]?.mode).toBe("generated")
      expect(readFileSync(customTarget, "utf8")).toBe("# Shared\n\n## Custom only\n")

      // Editing ~/.config/mi/AGENTS.md directly -> instructions.status refreshes generated output automatically.
      writeFileSync(path.join(configDir, "AGENTS.md"), "# Updated Shared\n")
      const status = rpc["instructions.status"]()
      expect(status.targets.find((t) => t.id === "custom")?.state).toBe("synced")
      expect(readFileSync(customTarget, "utf8")).toBe("# Updated Shared\n\n## Custom only\n")

      // Unlinking removes the symlink and generated file cleanly.
      const unlinked = rpc["instructions.unlink"]({ harnesses: ["custom"] })
      expect(unlinked.actions[0]?.action).toBe("unlinked")
      expect(existsSync(customTarget)).toBe(false)
      expect(existsSync(path.join(dataDir, "instructions", "custom.md"))).toBe(false)
    } finally {
      core.store.close()
    }
  })

  test("falls back to ~/.agents/AGENTS.md and supports explicit instructions.source override", () => {
    const { home, configDir, base } = setupSandbox(["claude", "codex"])
    const agentsFile = path.join(home, ".agents", "AGENTS.md")
    mkdirSync(path.dirname(agentsFile), { recursive: true })
    writeFileSync(agentsFile, "# Agents shared\n")

    // Auto-detects ~/.agents/AGENTS.md when ~/.config/mi/AGENTS.md doesn't exist.
    const fallbackStatus = inspectInstructions(base)
    expect(fallbackStatus.sourcePath).toBe(agentsFile)
    expect(fallbackStatus.sourceExists).toBe(true)

    const synced = syncInstructions(base)
    expect(synced.actions.map((a) => [a.id, a.action])).toEqual([
      ["claude", "linked"],
      ["codex", "linked"],
    ])
    expect(readlinkSync(path.join(home, ".claude", "CLAUDE.md"))).toBe(agentsFile)

    // Backwards compatibility: ~/.config/mi/AGENTS.md wins over ~/.agents/AGENTS.md when present.
    const miFile = path.join(configDir, "AGENTS.md")
    writeFileSync(miFile, "# Mi shared\n")
    expect(inspectInstructions(base).sourcePath).toBe(miFile)

    // Explicit instructions.source overrides both.
    const parsed = parseInstructionsConfig({ source: "~/.agents/AGENTS.md", claude: true })
    expect(parsed.source).toBe("~/.agents/AGENTS.md")
    expect(parsed.entries).toEqual({ claude: true })
    expect(parsed.invalid).toBe(0)

    const overridden = inspectInstructions({ ...base, source: parsed.source, config: parsed.entries })
    expect(overridden.sourcePath).toBe(agentsFile)
    expect(overridden.targets.find((t) => t.id === "claude")?.state).toBe("synced")
  })
})
