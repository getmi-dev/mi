import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Core } from "../src/core"
import { execSudo, sudoCommandResources } from "../src/sudo"
import { FakeDriver } from "./fake-driver"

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
    result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean }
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
      { command: "pwd; echo out-line; echo err-line >&2; exit 3", reason: "Inspect system service" },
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
    expect(output).toContain(project)
    expect(output).toContain("out-line")
    expect(output).toContain("err-line")
    const shownPrompt = await Bun.file(promptLog).text()
    expect(shownPrompt).toContain("Mi (claude): Inspect system service")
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

  test("plan mode denies sudo tool calls", async () => {
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access", agent: "plan" })
    await core.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })
    const mi = fake.last.input.mcpServers?.find((s) => s.name === "mi")
    const mcpToken = mi?.type === "remote" ? mi.url.split("/").pop()! : ""
    const res = await rpc(mcpToken, "tools/call", { name: "sudo", arguments: { command: "id" } })
    expect(res?.result?.isError).toBe(true)
    expect(res?.result?.content?.[0]?.text).toContain("Blocked by Mi permission rule")
  })
})
