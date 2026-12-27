import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Core } from "../src/core"
import { execSudo, nativeSudoAvailability, sudoCommandResources, sudoSubject } from "../src/sudo"
import { FakeDriver } from "./fake-driver"
import { waitUntil } from "./fixture"

let root: string
let project: string
let core: Core
let fake: FakeDriver

async function rpc(token: string, method: string, params?: Record<string, unknown>) {
  const res = await core.serveMcp(
    new Request(`http://127.0.0.1:1/mcp/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    token,
  )
  return res?.json() as Promise<{
    result?: { instructions?: string; tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean }
    error?: { message: string }
  }>
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mi-sudo-test-"))
  project = path.join(root, "project")
  mkdirSync(project, { recursive: true })
  fake = new FakeDriver("fake", "Fake")
  core = new Core({
    dataDir: path.join(root, "data"),
    configFile: path.join(root, "config.json"),
    log: () => {},
    drivers: [fake],
    flushMs: 0,
    sudoAvailable: () => true,
  })
  core.mcpEndpoint = "http://127.0.0.1:1/mcp"
})

afterEach(async () => {
  await core.close()
  rmSync(root, { recursive: true, force: true })
})

describe("execSudo (Linux pkexec)", () => {
  test("runs via pkexec --disable-internal-agent --keep-cwd, preserves cwd/output, and scrubs secrets", async () => {
    const fakePkexec = path.join(root, "fake-pkexec")
    writeFileSync(
      fakePkexec,
      `#!/bin/sh
if [ "$1" = "--help" ]; then
  echo "pkexec --disable-internal-agent [--keep-cwd] [PROGRAM] [ARGUMENTS...]"
  exit 0
fi
if [ "$1" != "--disable-internal-agent" ] || [ "$2" != "--keep-cwd" ]; then
  echo "unexpected pkexec flags: $*" >&2
  exit 2
fi
shift 2
exec "$@"
`,
      { mode: 0o700 },
    )
    chmodSync(fakePkexec, 0o700)

    const output = await execSudo(
      { command: "pwd && echo native-linux-ok && echo leaked-token" },
      {
        directory: project,
        harness: "claude",
        platform: "linux",
        env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-1" },
        pkexecBin: fakePkexec,
        shell: "/bin/sh",
        scrub: (text) => text.replaceAll("leaked-token", "[REDACTED:TOKEN]"),
      },
      new AbortController().signal,
    )

    expect(output).toContain("exit_code: 0")
    expect(output).toContain(project)
    expect(output).toContain("native-linux-ok")
    expect(output).toContain("[REDACTED:TOKEN]")
    expect(output).not.toContain("leaked-token")
  })

  test("falls back to cd inside shell command when pkexec lacks --keep-cwd", async () => {
    const subDir = path.join(project, "sub")
    mkdirSync(subDir, { recursive: true })
    const fakePkexec = path.join(root, "fake-pkexec-no-keepcwd")
    writeFileSync(
      fakePkexec,
      `#!/bin/sh
if [ "$1" = "--help" ]; then
  echo "pkexec --disable-internal-agent [PROGRAM] [ARGUMENTS...]"
  exit 0
fi
if [ "$1" != "--disable-internal-agent" ]; then
  echo "unexpected pkexec flags: $*" >&2
  exit 2
fi
shift 1
cd /
exec "$@"
`,
      { mode: 0o700 },
    )
    chmodSync(fakePkexec, 0o700)

    const output = await execSudo(
      { command: "pwd", cwd: "sub" },
      {
        directory: project,
        platform: "linux",
        env: { PATH: process.env.PATH, DISPLAY: ":0" },
        pkexecBin: fakePkexec,
        shell: "/bin/sh",
      },
      new AbortController().signal,
    )

    expect(output).toContain("exit_code: 0")
    expect(output).toContain(subDir)
  })

  test("treats pkexec dismissal (126) as user cancellation", async () => {
    const fakePkexec = path.join(root, "fake-pkexec-cancel")
    writeFileSync(
      fakePkexec,
      `#!/bin/sh
if [ "$1" = "--help" ]; then echo "--keep-cwd"; exit 0; fi
echo "Error executing command as another user: Request dismissed" >&2
exit 126
`,
      { mode: 0o700 },
    )
    chmodSync(fakePkexec, 0o700)

    await expect(
      execSudo(
        { command: "whoami" },
        {
          directory: project,
          platform: "linux",
          env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-1" },
          pkexecBin: fakePkexec,
          shell: "/bin/sh",
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("User cancelled sudo request")
  })

  test("preserves elevated child exit_code 127 instead of misclassifying as polkit failure", async () => {
    const fakePkexec = path.join(root, "fake-pkexec-child127")
    writeFileSync(
      fakePkexec,
      `#!/bin/sh
if [ "$1" = "--help" ]; then echo "--keep-cwd"; exit 0; fi
shift 2
exec "$@"
`,
      { mode: 0o700 },
    )
    chmodSync(fakePkexec, 0o700)

    const output = await execSudo(
      { command: "echo '/bin/sh: nope: not found' >&2; exit 127" },
      {
        directory: project,
        platform: "linux",
        env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-1" },
        pkexecBin: fakePkexec,
        shell: "/bin/sh",
      },
      new AbortController().signal,
    )

    expect(output).toContain("exit_code: 127")
    expect(output).toContain("nope: not found")
  })

  test("fails cleanly when no polkit agent, headless, over SSH, or not authorized", async () => {
    const fakeNoAgent = path.join(root, "fake-pkexec-noagent")
    writeFileSync(
      fakeNoAgent,
      `#!/bin/sh
if [ "$1" = "--help" ]; then echo "--keep-cwd"; exit 0; fi
echo "Error executing command as another user: No authentication agent found." >&2
exit 127
`,
      { mode: 0o700 },
    )
    chmodSync(fakeNoAgent, 0o700)

    await expect(
      execSudo(
        { command: "echo nope" },
        {
          directory: project,
          platform: "linux",
          env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-1" },
          pkexecBin: fakeNoAgent,
          shell: "/bin/sh",
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Native OS sudo prompt is unavailable")

    await expect(
      execSudo(
        { command: "echo nope" },
        {
          directory: project,
          platform: "linux",
          env: { PATH: process.env.PATH },
          pkexecBin: fakeNoAgent,
          shell: "/bin/sh",
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("no graphical display")

    await expect(
      execSudo(
        { command: "echo nope" },
        {
          directory: project,
          platform: "linux",
          env: { PATH: process.env.PATH, DISPLAY: ":0", SSH_CONNECTION: "1.2.3.4 5555 5.6.7.8 22" },
          pkexecBin: fakeNoAgent,
          shell: "/bin/sh",
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("SSH session detected")

    const fakeNotAuth = path.join(root, "fake-pkexec-notauth")
    writeFileSync(
      fakeNotAuth,
      `#!/bin/sh
if [ "$1" = "--help" ]; then echo "--keep-cwd"; exit 0; fi
echo "Error executing command as another user: Not authorized" >&2
exit 127
`,
      { mode: 0o700 },
    )
    chmodSync(fakeNotAuth, 0o700)

    await expect(
      execSudo(
        { command: "echo nope" },
        {
          directory: project,
          platform: "linux",
          env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-1" },
          pkexecBin: fakeNotAuth,
          shell: "/bin/sh",
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Sudo authentication failed: not authorized")
  })
})

describe("execSudo (macOS osascript)", () => {
  test("runs via osascript SecurityAgent, preserves cwd/stdout/stderr/exit_code, and handles cancel/headless", async () => {
    const subDir = path.join(project, "sub")
    mkdirSync(subDir, { recursive: true })
    const promptLog = path.join(root, "osa-prompt.log")
    const fakeOsascript = path.join(root, "fake-osascript")
    writeFileSync(
      fakeOsascript,
      `#!/bin/sh
# Args: -e <script> <innerCmd> <promptText>
printf '%s' "$4" > ${JSON.stringify(promptLog)}
/bin/sh -c "$3"
`,
      { mode: 0o700 },
    )
    chmodSync(fakeOsascript, 0o700)

    const output = await execSudo(
      { command: "pwd; echo out-line; echo err-line >&2; exit 3", reason: "Inspect system service", cwd: "sub" },
      {
        directory: project,
        harness: "claude",
        platform: "darwin",
        env: { PATH: process.env.PATH },
        osascriptBin: fakeOsascript,
        shell: "/bin/sh",
      },
      new AbortController().signal,
    )

    expect(output).toContain("exit_code: 3")
    expect(output).toContain(path.join(project, "sub"))
    expect(output).toContain("out-line")
    expect(output).toContain("err-line")
    const shownPrompt = await Bun.file(promptLog).text()
    expect(shownPrompt).toContain("Mi (claude): Inspect system service")
    expect(shownPrompt).toContain(`Directory: ${path.join(project, "sub")}`)
    expect(shownPrompt).toContain("$ sudo pwd; echo out-line")

    const fakeCancelOsa = path.join(root, "fake-osascript-cancel")
    writeFileSync(
      fakeCancelOsa,
      `#!/bin/sh
echo "execution error: User canceled. (-128)" >&2
exit 1
`,
      { mode: 0o700 },
    )
    chmodSync(fakeCancelOsa, 0o700)

    await expect(
      execSudo(
        { command: "whoami" },
        {
          directory: project,
          platform: "darwin",
          env: { PATH: process.env.PATH },
          osascriptBin: fakeCancelOsa,
          shell: "/bin/sh",
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("User cancelled sudo request")

    const fakeHeadlessOsa = path.join(root, "fake-osascript-headless")
    writeFileSync(
      fakeHeadlessOsa,
      `#!/bin/sh
echo "execution error: No user interaction allowed. (-1713)" >&2
exit 1
`,
      { mode: 0o700 },
    )
    chmodSync(fakeHeadlessOsa, 0o700)

    await expect(
      execSudo(
        { command: "whoami" },
        {
          directory: project,
          platform: "darwin",
          env: { PATH: process.env.PATH },
          osascriptBin: fakeHeadlessOsa,
          shell: "/bin/sh",
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Native OS sudo prompt is unavailable")
  })
})

describe("Core MCP sudo tool & permissions", () => {
  test("exposes `sudo` on Mi MCP server without injecting SUDO_ASKPASS or PATH shims", async () => {
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
    await core.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })

    const mi = fake.last.input.mcpServers?.find((s) => s.name === "mi")
    const mcpToken = mi?.type === "remote" ? mi.url.split("/").pop()! : ""
    const list = await rpc(mcpToken, "tools/list")
    expect(list?.result?.tools?.some((t) => t.name === "sudo")).toBe(true)

    expect(fake.last.input.env?.SUDO_ASKPASS).toBeUndefined()
    expect(fake.last.input.env?.MI_SUDO_URL).toBeUndefined()
  })

  test("rejects unsupported platforms and empty commands", async () => {
    await expect(
      execSudo({ command: "whoami" }, { directory: project, platform: "win32" }, new AbortController().signal),
    ).rejects.toThrow("not supported on Windows")

    await expect(
      execSudo({ command: "   " }, { directory: project, platform: "linux" }, new AbortController().signal),
    ).rejects.toThrow("`command` is required")
  })

  test("sudo deny rules catch compound commands, absolute paths, and prefix runners and log permission decisions", async () => {
    expect(sudoCommandResources("true && rm /tmp/x")).toEqual(["true", "rm /tmp/x"])
    expect(sudoCommandResources("/bin/rm /tmp/x")).toEqual(["rm /tmp/x"])
    expect(sudoCommandResources("echo $(rm /tmp/x)")).toEqual(["echo $(rm /tmp/x)"])

    const configFile = path.join(root, "deny-config.json")
    writeFileSync(configFile, JSON.stringify({ permissions: { sudo: { "rm *": "deny" } } }))
    const logged: Array<{ message: string; extra?: unknown }> = []
    const denyFake = new FakeDriver("fake", "Fake")
    const denyCore = new Core({
      dataDir: path.join(root, "deny-data"),
      configFile,
      log: (message, extra) => logged.push({ message, extra }),
      drivers: [denyFake],
      flushMs: 0,
      sudoAvailable: () => true,
    })
    denyCore.mcpEndpoint = "http://127.0.0.1:1/mcp"
    try {
      const { id } = denyCore.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      await denyCore.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })
      const mi = denyFake.last.input.mcpServers?.find((s) => s.name === "mi")
      const mcpToken = mi?.type === "remote" ? mi.url.split("/").pop()! : ""

      for (const cmd of ["true && rm /tmp/x", "/bin/rm /tmp/x", "env FOO=1 rm /tmp/x"]) {
        const res = await denyCore.serveMcp(
          new Request(`http://127.0.0.1:1/mcp/${mcpToken}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sudo", arguments: { command: cmd } } }),
          }),
          mcpToken,
        )
        const json = (await res!.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
        expect(json.result?.isError).toBe(true)
        expect(json.result?.content?.[0]?.text).toContain('Blocked by Mi permission rule sudo "rm *"')
      }

      const permLogs = logged.filter((entry) => entry.message === "permission")
      expect(permLogs).toHaveLength(3)
      expect(permLogs[0]?.extra).toMatchObject({
        session: id,
        action: "sudo",
        resources: ["true", "rm /tmp/x"],
        effect: "deny",
        rule: 'sudo "rm *"',
      })
      expect(permLogs[1]?.extra).toMatchObject({
        session: id,
        action: "sudo",
        resources: ["rm /tmp/x"],
        effect: "deny",
        rule: 'sudo "rm *"',
      })
    } finally {
      await denyCore.close()
    }
  })

  test("plan mode hides sudo in tools/list and instructions and denies stale sudo calls", async () => {
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access", agent: "plan" })
    await core.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })
    const mi = fake.last.input.mcpServers?.find((s) => s.name === "mi")
    const mcpToken = mi?.type === "remote" ? mi.url.split("/").pop()! : ""
    const init = await rpc(mcpToken, "initialize", { protocolVersion: "2025-06-18" })
    expect(init?.result?.instructions).toBeUndefined()
    const list = await rpc(mcpToken, "tools/list")
    expect(list?.result?.tools?.some((t) => t.name === "sudo")).toBe(false)
    const res = await rpc(mcpToken, "tools/call", { name: "sudo", arguments: { command: "id" } })
    expect(res?.result?.isError).toBe(true)
    expect(res?.result?.content?.[0]?.text).toContain("Blocked by Mi permission rule")
  })

  test("nativeSudoAvailability detects desktop, headless, SSH, Windows, and missing binaries", () => {
    const fakeBin = path.join(root, "fake-bin")
    writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o700 })
    chmodSync(fakeBin, 0o700)

    expect(nativeSudoAvailability({ platform: "win32", env: {} })).toMatchObject({ available: false })
    expect(nativeSudoAvailability({ platform: "linux", env: { DISPLAY: ":0", SSH_CONNECTION: "1 2 3 4" }, pkexecBin: fakeBin })).toMatchObject({
      available: false,
    })
    expect(nativeSudoAvailability({ platform: "linux", env: {}, pkexecBin: fakeBin })).toMatchObject({ available: false })
    expect(nativeSudoAvailability({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-1" }, pkexecBin: fakeBin })).toEqual({
      available: true,
    })
    expect(nativeSudoAvailability({ platform: "darwin", env: {}, osascriptBin: fakeBin })).toEqual({ available: true })
    expect(nativeSudoAvailability({ platform: "darwin", env: { SSH_TTY: "/dev/ttys0" }, osascriptBin: fakeBin })).toMatchObject({
      available: false,
    })
  })

  test("sudoSubject resolves cwd, external directories, opaque warnings, and always forces one-shot confirmation", () => {
    const sub = sudoSubject(
      { command: "cat passwd", reason: "Check users", cwd: "/etc" },
      project,
    )
    expect(sub.cwd).toBe("/etc")
    expect(sub.subject.action).toBe("sudo")
    expect(sub.subject.resources).toEqual(["cat passwd"])
    expect(sub.subject.external).toContain("/etc/*")
    expect(sub.subject.reads).toEqual({ resources: ["/etc/passwd"], external: ["/etc/*"] })
    expect(sub.subject.save).toEqual([])
    expect(sub.subject.askReason).toBe("Runs as root via native OS authentication")
    expect(sub.subject.metadata).toMatchObject({
      command: "cat passwd",
      reason: "Check users",
      cwd: "/etc",
      warning: "Runs as root via native OS authentication",
      required: true,
    })

    const opaque = sudoSubject({ command: "$(printf rm) -rf /tmp/x" }, project)
    expect(opaque.subject.resources).toEqual(["$(printf rm) -rf /tmp/x"])
    expect(opaque.subject.unverifiable).toContain("command substitution")
    expect(opaque.subject.askReason).toContain("command substitution")
    expect(opaque.subject.save).toEqual([])
  })

  test("execSudo refuses execution whenever an active sandbox is provided", async () => {
    const fakePkexec = path.join(root, "fake-pkexec-sandbox")
    writeFileSync(fakePkexec, "#!/bin/sh\necho SHOULD_NOT_RUN\n", { mode: 0o700 })
    chmodSync(fakePkexec, 0o700)

    for (const mode of ["workspace-write", "read-only"] as const) {
      await expect(
        execSudo(
          { command: "id" },
          {
            directory: project,
            platform: "linux",
            env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-1" },
            pkexecBin: fakePkexec,
            shell: "/bin/sh",
            sandbox: { mode, network: false, writable: [] },
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow(`\`sudo\` is disabled while the ${mode} sandbox is active`)
    }
  })

  test("sudo always requires Mi TUI one-shot confirmation when unsandboxed (full-access or explicit sandbox: off) and rejects on decline", async () => {
    // 1. full-access with default sandbox: "auto" (resolves to "off")
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
    await core.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })
    const mi = fake.last.input.mcpServers?.find((s) => s.name === "mi")
    const mcpToken = mi?.type === "remote" ? mi.url.split("/").pop()! : ""
    expect((await rpc(mcpToken, "tools/list"))?.result?.tools?.some((t) => t.name === "sudo")).toBe(true)

    const pending = rpc(mcpToken, "tools/call", {
      name: "sudo",
      arguments: { command: "systemctl restart nginx", reason: "Reload config", cwd: "/etc" },
    })
    await waitUntil(() => core.view(id).permissions.length === 1)
    const req = core.view(id).permissions[0]!
    expect(req.action).toBe("sudo")
    expect(req.save).toBeUndefined()
    expect(req.metadata).toMatchObject({
      command: "systemctl restart nginx",
      reason: "Reload config",
      cwd: "/etc",
      required: true,
      warning: "Runs as root via native OS authentication",
    })

    core.session(id).reply(req.id, { decision: "reject", message: "Not now" })
    const res = await pending
    expect(res?.result?.isError).toBe(true)
    expect(res?.result?.content?.[0]?.text).toContain("Not now")

    // 2. ask mode with explicit sandbox: "off" exposes sudo and confirms in TUI
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ sandbox: "off" }))
    const askSession = core.create({ directory: project, harness: "fake", model: "m1", mode: "ask" })
    await core.prompt(askSession.id, { id: "msg_2", text: "go", files: [], delivery: "steer" })
    const askMi = fake.last.input.mcpServers?.find((s) => s.name === "mi")
    const askToken = askMi?.type === "remote" ? askMi.url.split("/").pop()! : ""
    expect((await rpc(askToken, "tools/list"))?.result?.tools?.some((t) => t.name === "sudo")).toBe(true)

    const askPending = rpc(askToken, "tools/call", { name: "sudo", arguments: { command: "id" } })
    await waitUntil(() => core.view(askSession.id).permissions.length === 1)
    const askReq = core.view(askSession.id).permissions[0]!
    expect(askReq.action).toBe("sudo")
    expect(askReq.save).toBeUndefined()
    core.session(askSession.id).reply(askReq.id, { decision: "reject", message: "Declined" })
    const askRes = await askPending
    expect(askRes?.result?.isError).toBe(true)
    expect(askRes?.result?.content?.[0]?.text).toContain("Declined")
  })

  test("sudo is hidden and refused at runtime whenever workspace-write sandbox is active (explicit or via sandbox: auto in ask/accept-edits)", async () => {
    const logged: Array<{ message: string; extra?: unknown }> = []
    const sbFake = new FakeDriver("fake", "Fake")
    const sbConfig = path.join(root, "sandbox-config.json")
    const sbCore = new Core({
      dataDir: path.join(root, "sandbox-data"),
      configFile: sbConfig,
      log: (message, extra) => logged.push({ message, extra }),
      drivers: [sbFake],
      flushMs: 0,
      sudoAvailable: () => true,
    })
    sbCore.mcpEndpoint = "http://127.0.0.1:1/mcp"
    const sbRpc = async (token: string, method: string, params?: Record<string, unknown>) => {
      const res = await sbCore.serveMcp(
        new Request(`http://127.0.0.1:1/mcp/${token}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        token,
      )
      return res?.json() as Promise<{
        result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean }
      }>
    }

    try {
      // 1. Explicit workspace-write sandbox in full-access mode
      writeFileSync(sbConfig, JSON.stringify({ sandbox: { mode: "workspace-write", network: false } }))
      const full = sbCore.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      await sbCore.prompt(full.id, { id: "msg_ww", text: "go", files: [], delivery: "steer" })
      const fullMi = sbFake.last.input.mcpServers?.find((s) => s.name === "mi")
      const fullToken = fullMi?.type === "remote" ? fullMi.url.split("/").pop()! : ""

      expect((await sbRpc(fullToken, "tools/list"))?.result?.tools?.some((t) => t.name === "sudo")).toBe(false)
      const fullStale = await sbRpc(fullToken, "tools/call", {
        name: "sudo",
        arguments: { command: "systemctl restart nginx", reason: "Reload config" },
      })
      expect(fullStale?.result?.isError).toBe(true)
      expect(fullStale?.result?.content?.[0]?.text).toContain("`sudo` is disabled while the workspace-write sandbox is active")
      expect(sbCore.view(full.id).permissions).toHaveLength(0)
      expect(logged.findLast((entry) => entry.message === "permission")?.extra).toMatchObject({
        session: full.id,
        action: "sudo",
        resources: ["systemctl restart nginx"],
        effect: "deny",
        rule: 'sandbox "workspace-write"',
      })

      // 2. sandbox: "auto" in ask and accept-edits modes (resolves to workspace-write)
      writeFileSync(sbConfig, JSON.stringify({ sandbox: "auto" }))
      for (const mode of ["ask", "accept-edits"] as const) {
        const session = sbCore.create({ directory: project, harness: "fake", model: "m1", mode })
        await sbCore.prompt(session.id, { id: `msg_${mode}`, text: "go", files: [], delivery: "steer" })
        const mi = sbFake.last.input.mcpServers?.find((s) => s.name === "mi")
        const token = mi?.type === "remote" ? mi.url.split("/").pop()! : ""
        expect((await sbRpc(token, "tools/list"))?.result?.tools?.some((t) => t.name === "sudo")).toBe(false)
        const stale = await sbRpc(token, "tools/call", { name: "sudo", arguments: { command: "id" } })
        expect(stale?.result?.isError).toBe(true)
        expect(stale?.result?.content?.[0]?.text).toContain("`sudo` is disabled while the workspace-write sandbox is active")
        expect(sbCore.view(session.id).permissions).toHaveLength(0)
      }
    } finally {
      await sbCore.close()
    }
  })

  test("sudo enforces shell, read, edit, and external_directory deny rules before prompting", async () => {
    writeFileSync(
      path.join(root, "config.json"),
      JSON.stringify({
        permissions: {
          shell: { "rm *": "deny" },
          read: { "*.env": "deny" },
          edit: { "*.secret": "deny" },
          external_directory: { "/etc/*": "deny" },
        },
      }),
    )
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
    await core.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })
    const mi = fake.last.input.mcpServers?.find((s) => s.name === "mi")
    const mcpToken = mi?.type === "remote" ? mi.url.split("/").pop()! : ""

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ command: "rm -rf /tmp/x" }, 'shell "rm *"'],
      [{ command: "cat .env" }, 'read "*.env"'],
      [{ command: "tee app.secret" }, 'edit "*.secret"'],
      [{ command: "ls", cwd: "/etc" }, 'external_directory "/etc/*"'],
    ]
    for (const [args, rule] of cases) {
      const res = await rpc(mcpToken, "tools/call", { name: "sudo", arguments: args })
      expect(res?.result?.isError).toBe(true)
      expect(res?.result?.content?.[0]?.text).toContain(`Blocked by Mi permission rule ${rule}`)
      expect(core.view(id).permissions).toHaveLength(0)
    }
  })

  test("sudo is hidden in read-only sandbox, blanket deny, unavailable host env, and subagents (but stays exposed with narrower exceptions)", async () => {
    // 1. read-only sandbox
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ sandbox: "read-only" }))
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
    await core.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })
    const mi = fake.last.input.mcpServers?.find((s) => s.name === "mi")
    const mcpToken = mi?.type === "remote" ? mi.url.split("/").pop()! : ""
    expect((await rpc(mcpToken, "tools/list"))?.result?.tools?.some((t) => t.name === "sudo")).toBe(false)
    expect((await rpc(mcpToken, "initialize", { protocolVersion: "2025-06-18" }))?.result?.instructions).toBeUndefined()
    const stale = await rpc(mcpToken, "tools/call", { name: "sudo", arguments: { command: "id" } })
    expect(stale?.result?.isError).toBe(true)
    expect(stale?.result?.content?.[0]?.text).toContain("`sudo` is disabled while the read-only sandbox is active")

    // 2. blanket deny
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ permissions: { sudo: "deny" } }))
    expect((await rpc(mcpToken, "tools/list"))?.result?.tools?.some((t) => t.name === "sudo")).toBe(false)

    // 3. deny-by-default with narrower allow exception keeps sudo exposed
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ permissions: { sudo: { "*": "deny", "apt *": "allow" } } }))
    expect((await rpc(mcpToken, "tools/list"))?.result?.tools?.some((t) => t.name === "sudo")).toBe(true)

    // 4. subagent sessions never expose or accept sudo even when Mi's MCP server is mounted
    const child = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access", parent: id })
    writeFileSync(path.join(root, "config.json"), JSON.stringify({}))
    const childToken = (core as unknown as { mcpToken(session: string): string }).mcpToken(child.id)
    expect((await rpc(childToken, "tools/list"))?.result?.tools?.some((t) => t.name === "sudo")).toBe(false)
    expect((await rpc(childToken, "initialize", { protocolVersion: "2025-06-18" }))?.result?.instructions).toBeUndefined()
    const childCall = await rpc(childToken, "tools/call", { name: "sudo", arguments: { command: "id" } })
    expect(childCall?.result?.isError).toBe(true)
    expect(childCall?.result?.content?.[0]?.text).toContain("Unknown tool sudo")

    // 5. unavailable host environment (headless / SSH / Windows)
    const headlessFake = new FakeDriver("fake", "Fake")
    const headlessCore = new Core({
      dataDir: path.join(root, "headless-data"),
      configFile: path.join(root, "headless-config.json"),
      log: () => {},
      drivers: [headlessFake],
      flushMs: 0,
      sudoAvailable: () => false,
    })
    headlessCore.mcpEndpoint = "http://127.0.0.1:1/mcp"
    try {
      const { id: hid } = headlessCore.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      await headlessCore.prompt(hid, { id: "msg_h", text: "go", files: [], delivery: "steer" })
      const hmi = headlessFake.last.input.mcpServers?.find((s) => s.name === "mi")
      const hToken = hmi?.type === "remote" ? hmi.url.split("/").pop()! : ""
      const listRes = await headlessCore.serveMcp(
        new Request(`http://127.0.0.1:1/mcp/${hToken}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        hToken,
      )
      const listJson = (await listRes!.json()) as { result?: { tools?: Array<{ name: string }> } }
      expect(listJson.result?.tools?.some((t) => t.name === "sudo")).toBe(false)
    } finally {
      await headlessCore.close()
    }
  })
})
