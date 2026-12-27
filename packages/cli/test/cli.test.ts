import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { HostClient, resolveConfigFile } from "@mi-code/core"
import { readRuntime } from "@mi-code/core/host"
import {
  createConfigStore,
  formatLogLine,
  parseCliArgs,
  parseExplicitMode,
  resolveBuildId,
  resolveDirectory,
  resolveEffectiveMode,
  resolveHostCommand,
  resolveSelfBinary,
  rotateLog,
  sweepStaleReloadFiles,
} from "../src/runtime"
import { parseGitHubUrl } from "../../../scripts/grammars"
import { isolatedSubprocessEnv } from "../../core/test/fixture"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempDir(prefix = "mi-cli-test-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}

const repoRoot = path.resolve(import.meta.dir, "../../..")
const cliEntry = path.join(repoRoot, "packages/cli/src/main.ts")

describe("resolveSelfBinary", () => {
  test("prefers invoked symlink path when it points to execPath, including via PATH lookup", () => {
    const dir = tempDir()
    const v1 = path.join(dir, "lib/mi-code/0.1.0/mi")
    const v2 = path.join(dir, "lib/mi-code/0.2.0/mi")
    const link = path.join(dir, "bin/mi")
    mkdirSync(path.dirname(v1), { recursive: true })
    mkdirSync(path.dirname(v2), { recursive: true })
    mkdirSync(path.dirname(link), { recursive: true })
    writeFileSync(v1, "v1")
    writeFileSync(v2, "v2")
    symlinkSync(v1, link)

    expect(resolveSelfBinary(link, v1)).toBe(link)
    expect(resolveSelfBinary("mi", v1, (cmd) => (cmd === "mi" ? link : null))).toBe(link)

    // Once retargeted to v2, resolving against v1 falls back to v1.
    unlinkSync(link)
    symlinkSync(v2, link)
    expect(resolveSelfBinary(link, v1)).toBe(v1)
    expect(resolveSelfBinary("bun", v1, () => v2)).toBe(v1)
    expect(resolveSelfBinary(undefined, v1)).toBe(v1)
  })
})

describe("parseCliArgs", () => {
  test("parses --agent / -a alongside prompt and mode flags", () => {
    expect(parseCliArgs(["-a", "reviewer", "-p", "check diff"]).values).toMatchObject({
      agent: "reviewer",
      prompt: "check diff",
    })
    expect(parseCliArgs(["--agent", "plan", "--mode", "ask"]).values).toMatchObject({
      agent: "plan",
      mode: "ask",
    })
  })
})

describe("createConfigStore", () => {
  test("returns {} on ENOENT, protects malformed JSON from update(), and serializes atomic writes", async () => {
    const dir = tempDir()
    const configPath = path.join(dir, "config.json")
    const logs: string[] = []
    const store = createConfigStore(configPath, (msg) => logs.push(msg))

    expect(await store.get()).toEqual({})

    // Malformed JSON: startup get() returns {}, later get() and update() reject without overwriting.
    const broken = "{ invalid json"
    writeFileSync(configPath, broken)
    const freshStore = createConfigStore(configPath, (msg) => logs.push(msg))
    expect(await freshStore.get()).toEqual({})
    await expect(freshStore.get()).rejects.toThrow()
    await expect(freshStore.update((draft) => (draft.mouse = false))).rejects.toThrow()
    expect(readFileSync(configPath, "utf8")).toBe(broken)
    expect(logs.some((line) => line.includes("config parse failed"))).toBe(true)

    // Valid file: concurrent updates serialize cleanly and leave no .tmp files.
    writeFileSync(configPath, JSON.stringify({ mouse: true }))
    await Promise.all([
      store.update((draft) => {
        draft.mouse = false
      }),
      store.update((draft) => {
        draft.animations = false
      }),
    ])
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ mouse: false, animations: false })
    expect(readdirSync(dir)).toEqual(["config.json"])
  })

  test("resolveConfigFile returns config.json in configDir", () => {
    const fresh = tempDir()
    expect(resolveConfigFile(fresh)).toBe(path.join(fresh, "config.json"))
  })
})

describe("logging and reload cleanup helpers", () => {
  test("formatLogLine handles circular objects and BigInt without throwing", () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const now = new Date("2026-01-01T00:00:00.000Z")
    expect(formatLogLine("circ", circular, now)).toBe("2026-01-01T00:00:00.000Z circ [object Object]\n")
    expect(formatLogLine("big", 42n, now)).toBe("2026-01-01T00:00:00.000Z big 42\n")
    expect(formatLogLine("ok", { a: 1 }, now)).toBe('2026-01-01T00:00:00.000Z ok {"a":1}\n')
  })

  test("rotateLog rotates oversized logs to .old", () => {
    const dir = tempDir()
    const logFile = path.join(dir, "mi.log")
    writeFileSync(logFile, "small")
    rotateLog(logFile, 100)
    expect(existsSync(logFile)).toBe(true)
    expect(existsSync(`${logFile}.old`)).toBe(false)

    writeFileSync(logFile, "x".repeat(200))
    rotateLog(logFile, 100)
    expect(existsSync(logFile)).toBe(false)
    expect(readFileSync(`${logFile}.old`, "utf8")).toHaveLength(200)
  })

  test("sweepStaleReloadFiles removes dead PID reload files and keeps live/unrelated ones", () => {
    const dir = tempDir()
    const dead = path.join(dir, "reload-999999999")
    const live = path.join(dir, `reload-${process.pid}`)
    const other = path.join(dir, "mi.log")
    writeFileSync(dead, "")
    writeFileSync(live, "")
    writeFileSync(other, "")

    sweepStaleReloadFiles(dir)
    expect(existsSync(dead)).toBe(false)
    expect(existsSync(live)).toBe(true)
    expect(existsSync(other)).toBe(true)
  })

  test.skipIf(process.platform === "win32")("execReplace replaces the process image in-place with the same PID", () => {
    const execModule = path.resolve(import.meta.dir, "../src/exec.ts")
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { execReplace } from ${JSON.stringify(execModule)};
         const orig = process.pid;
         execReplace(process.execPath, [process.execPath, "-e", "console.log(JSON.stringify({ orig: " + orig + ", next: process.pid }))"]);
         console.log("fallback");`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    expect(proc.exitCode).toBe(0)
    const parsed = JSON.parse(proc.stdout.toString().trim()) as { orig: number; next: number }
    expect(parsed.next).toBe(parsed.orig)
  })

  test("execReplace returns false when MI_RELOAD_SPAWN=1", async () => {
    const { execReplace } = await import("../src/exec")
    const prev = process.env.MI_RELOAD_SPAWN
    process.env.MI_RELOAD_SPAWN = "1"
    try {
      expect(execReplace(process.execPath, [process.execPath, "--version"])).toBe(false)
    } finally {
      if (prev === undefined) delete process.env.MI_RELOAD_SPAWN
      else process.env.MI_RELOAD_SPAWN = prev
    }
  })
})

describe("CLI argument parsing and validation", () => {
  test("parses --fork and validates directory", () => {
    const dir = tempDir()
    const file = path.join(dir, "file.txt")
    writeFileSync(file, "hi")

    const { values } = parseCliArgs(["--session", "s1", "--fork"])
    expect(values.session).toBe("s1")
    expect(values.fork).toBe(true)

    expect(resolveDirectory(dir)).toBe(dir)
    expect(() => resolveDirectory(path.join(dir, "missing"))).toThrow("directory does not exist")
    expect(() => resolveDirectory(file)).toThrow("not a directory")
  })

  test("exits with status 2 and concise errors on unknown flags or invalid directory", () => {
    const badFlag = Bun.spawnSync([process.execPath, cliEntry, "--definitely-not-a-flag"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(badFlag.exitCode).toBe(2)
    expect(badFlag.stderr.toString()).toContain("mi:")
    expect(badFlag.stderr.toString()).not.toContain("node:util")

    const missingDir = path.join(tempDir(), "does-not-exist")
    const badDir = Bun.spawnSync([process.execPath, cliEntry, missingDir], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(badDir.exitCode).toBe(2)
    expect(badDir.stderr.toString()).toContain("directory does not exist")

    // Extra positional argument exits 2.
    const dirA = tempDir()
    const dirB = tempDir()
    const extraPos = Bun.spawnSync([process.execPath, cliEntry, dirA, dirB], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(extraPos.exitCode).toBe(2)
    expect(extraPos.stderr.toString()).toContain("unexpected argument")

    // --fork without --session or --continue exits 2; --fork --help still shows help.
    const badFork = Bun.spawnSync([process.execPath, cliEntry, "--fork"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(badFork.exitCode).toBe(2)
    expect(badFork.stderr.toString()).toContain("--fork requires --session or --continue")

    const forkHelp = Bun.spawnSync([process.execPath, cliEntry, "--fork", "--help"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(forkHelp.exitCode).toBe(0)
    expect(forkHelp.stdout.toString()).toContain("mi [directory] [options]")
  })

  test("host, ui, and askpass subcommands support --help and reject unknown flags or stray args without starting daemons", () => {
    const root = tempDir("mi-daemon-help-")
    const env = isolatedSubprocessEnv(root)

    for (const sub of ["host", "ui"] as const) {
      const help = Bun.spawnSync([process.execPath, cliEntry, sub, "--help"], { stdout: "pipe", stderr: "pipe", env })
      expect(help.exitCode).toBe(0)
      expect(help.stdout.toString()).toContain(`mi ${sub}`)
      expect(help.stdout.toString()).toContain("-h, --help")

      const shortHelp = Bun.spawnSync([process.execPath, cliEntry, sub, "-h"], { stdout: "pipe", stderr: "pipe", env })
      expect(shortHelp.exitCode).toBe(0)

      const bogus = Bun.spawnSync([process.execPath, cliEntry, sub, "--bogus"], { stdout: "pipe", stderr: "pipe", env })
      expect(bogus.exitCode).toBe(2)
      expect(bogus.stderr.toString()).toContain(`mi ${sub}:`)

      const extra = Bun.spawnSync([process.execPath, cliEntry, sub, "stray"], { stdout: "pipe", stderr: "pipe", env })
      expect(extra.exitCode).toBe(2)
      expect(extra.stderr.toString()).toContain("unexpected argument")
    }

    // Neither host nor ui daemon should have been started or written runtime files.
    expect(existsSync(path.join(root, "data", "host.json"))).toBe(false)
    expect(existsSync(path.join(root, "data", "ui.sock"))).toBe(false)

    const askHelp = Bun.spawnSync([process.execPath, cliEntry, "askpass", "--help"], { stdout: "pipe", stderr: "pipe", env })
    expect(askHelp.exitCode).toBe(0)
    expect(askHelp.stdout.toString()).toContain("mi askpass")

    const askBogus = Bun.spawnSync([process.execPath, cliEntry, "askpass", "--bogus"], { stdout: "pipe", stderr: "pipe", env })
    expect(askBogus.exitCode).toBe(2)
    expect(askBogus.stderr.toString()).toContain("unknown option")

    const askMissingVal = Bun.spawnSync([process.execPath, cliEntry, "askpass", "--url"], { stdout: "pipe", stderr: "pipe", env })
    expect(askMissingVal.exitCode).toBe(2)
    expect(askMissingVal.stderr.toString()).toContain("--url requires a value")
  })

  test("mi trust validates flags, extra args, and nonexistent directories with exit code 2", () => {
    const root = tempDir("mi-trust-cli-")
    const env = isolatedSubprocessEnv(root)
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, cliEntry, "trust", ...args], { stdout: "pipe", stderr: "pipe", env })

    const help = run("--help")
    expect(help.exitCode).toBe(0)
    expect(help.stdout.toString()).toContain("-h, --help")
    expect(run("-h").exitCode).toBe(0)

    const bogusFlag = run("--bogus")
    expect(bogusFlag.exitCode).toBe(2)
    expect(bogusFlag.stderr.toString()).toContain("mi trust:")

    const extraList = run("list", "extra")
    expect(extraList.exitCode).toBe(2)
    expect(extraList.stderr.toString()).toContain("unexpected argument")

    const dir = tempDir("mi-trust-dir-")
    const extraStatus = run("status", dir, "extra")
    expect(extraStatus.exitCode).toBe(2)
    expect(extraStatus.stderr.toString()).toContain("unexpected argument")

    const missing = path.join(root, "does-not-exist")
    for (const cmd of ["status", "approve", "revoke"] as const) {
      const res = run(cmd, missing)
      expect(res.exitCode).toBe(2)
      expect(res.stderr.toString()).toContain("directory does not exist")
    }
  })

  test("non-TTY interactive launch fails fast cleanly without emitting ANSI or creating host.launching", () => {
    const root = tempDir("mi-nontty-")
    const project = tempDir("mi-nontty-proj-")
    const res = Bun.spawnSync([process.execPath, cliEntry, project], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: isolatedSubprocessEnv(root),
    })
    expect(res.exitCode).toBe(1)
    expect(res.stderr.toString()).toContain("mi: interactive terminal (TTY) required")
    expect(res.stdout.toString()).toBe("")
    expect(existsSync(path.join(root, "data", "host.launching"))).toBe(false)
    expect(existsSync(path.join(root, "data", "host.json"))).toBe(false)
  })

  test("dispatches `mi host` to the shared host and treats `__host` as a directory path", async () => {
    const root = tempDir("mi-cli-host-")
    const dirs = {
      data: path.join(root, "data"),
      config: path.join(root, "config"),
      state: path.join(root, "state"),
      cache: path.join(root, "cache"),
    }
    const client = new HostClient({
      dirs,
      build: "cli-test",
      command: { command: process.execPath, args: [cliEntry, "host"], env: isolatedSubprocessEnv(root) },
    })
    let hostPid: number | undefined
    try {
      const info = await client.call("host.info")
      hostPid = info.pid
      expect(info.pid).toBeGreaterThan(0)
      expect(info.build).toBe("cli-test")
      expect(readRuntime(dirs.data)?.pid).toBe(info.pid)
    } finally {
      client.close()
      const pid = hostPid ?? readRuntime(dirs.data)?.pid
      if (pid) {
        try {
          process.kill(pid, "SIGTERM")
        } catch {}
      }
    }

    const legacy = Bun.spawnSync([process.execPath, cliEntry, "__host"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(legacy.exitCode).toBe(2)
    expect(legacy.stderr.toString()).toContain("directory does not exist")
  }, 30_000)
})

describe("scripts", () => {
  test("parseGitHubUrl rejects raw URLs without a file path", () => {
    expect(() => parseGitHubUrl("https://raw.githubusercontent.com/owner/repo/main")).toThrow("missing file path")
    expect(parseGitHubUrl("https://raw.githubusercontent.com/owner/repo/main/queries/highlights.scm")).toEqual({
      repo: "owner/repo",
      ref: "main",
      file: "queries/highlights.scm",
    })
    expect(parseGitHubUrl("https://github.com/owner/repo/releases/download/v1.0.0/grammar.wasm")).toEqual({
      repo: "owner/repo",
      ref: "v1.0.0",
    })
  })

  test("install.ts --uninstall only removes bin/mi when it symlinks into lib/mi-code", () => {
    const prefix = tempDir()
    const releases = path.join(prefix, "lib/mi-code")
    const binDir = path.join(prefix, "bin")
    const link = path.join(binDir, "mi")
    const outside = path.join(prefix, "other-mi")
    mkdirSync(path.join(releases, "0.1.0"), { recursive: true })
    mkdirSync(binDir, { recursive: true })
    writeFileSync(outside, "#!/bin/sh\n")
    symlinkSync(outside, link)

    const foreign = Bun.spawnSync([process.execPath, path.join(repoRoot, "scripts/install.ts"), "--uninstall", "--prefix", prefix], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(foreign.exitCode).toBe(0)
    expect(existsSync(link)).toBe(true)
    expect(existsSync(releases)).toBe(false)
    expect(foreign.stderr.toString()).toContain("leaving")

    // Now symlink pointing inside lib/mi-code gets removed.
    unlinkSync(link)
    mkdirSync(path.join(releases, "0.1.0"), { recursive: true })
    writeFileSync(path.join(releases, "0.1.0/mi"), "#!/bin/sh\n")
    symlinkSync(path.join(releases, "0.1.0/mi"), link)
    const owned = Bun.spawnSync([process.execPath, path.join(repoRoot, "scripts/install.ts"), "--uninstall", "--prefix", prefix], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(owned.exitCode).toBe(0)
    expect(existsSync(link)).toBe(false)
    expect(existsSync(releases)).toBe(false)
  })

  test("build.ts and grammars.ts reject missing flag values cleanly with exit 2", () => {
    const build = Bun.spawnSync([process.execPath, path.join(repoRoot, "scripts/build.ts"), "--target"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(build.exitCode).toBe(2)
    expect(build.stderr.toString()).toContain("build:")

    const grammars = Bun.spawnSync([process.execPath, path.join(repoRoot, "scripts/grammars.ts"), "--out"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(grammars.exitCode).toBe(2)
    expect(grammars.stderr.toString()).toContain("grammars:")

    const smokeHelp = Bun.spawnSync([process.execPath, path.join(repoRoot, "packages/core/scripts/harness-smoke.ts"), "--help"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(smokeHelp.exitCode).toBe(0)
    expect(smokeHelp.stdout.toString()).toContain("opencode, pi")

    const smokeBad = Bun.spawnSync([process.execPath, path.join(repoRoot, "packages/core/scripts/harness-smoke.ts"), "nonexistent"], {
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(smokeBad.exitCode).toBe(2)
    expect(smokeBad.stderr.toString()).toContain("unknown harness")
  })

  test("shared window startup helpers resolve mode precedence, host command, and build id", () => {
    const dir = tempDir("mi-mode-")
    const configPath = path.join(dir, "config.json")
    writeFileSync(configPath, JSON.stringify({ mode: "accept-edits" }))

    expect(parseExplicitMode({}, {})).toBeUndefined()
    expect(parseExplicitMode({ mode: "ask" }, { MI_MODE: "full-access" })).toBe("ask")
    expect(parseExplicitMode({}, { MI_MODE: "accept-edits" })).toBe("accept-edits")
    expect(() => parseExplicitMode({ mode: "bogus" }, {})).toThrow("unknown mode: bogus")
    expect(() => parseExplicitMode({ mode: "approval-required" }, {})).toThrow("unknown mode: approval-required")

    expect(resolveEffectiveMode(undefined, configPath)).toBe("accept-edits")
    expect(resolveEffectiveMode("ask", configPath)).toBe("ask")
    expect(resolveEffectiveMode(undefined, path.join(dir, "missing.json"))).toBe("full-access")

    expect(resolveHostCommand(true, "/opt/mi-runtime")).toEqual({ command: "/opt/mi-runtime", args: ["host"] })
    expect(resolveHostCommand(false, "/opt/mi-runtime", "/repo/host.ts")).toEqual({
      command: process.execPath,
      args: ["/repo/host.ts"],
    })

    expect(resolveBuildId(true, "0.1.0")).toBe("0.1.0")
    expect(resolveBuildId(false, "0.1.0", dir)).toMatch(/^dev-\d+$/)
  })
})
