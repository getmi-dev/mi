import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Core, type HostEvent } from "../src/core"
import {
  buildSudoEnv,
  ensureSudoShim,
  execSudo,
  parseSudoPromptMode,
  stripSudoPrefix,
  sudoCommandResources,
  writeAskpassScript,
  type SudoReply,
  type SudoRequestPayload,
} from "../src/sudo"
import { FakeDriver, settle } from "./fake-driver"

let root: string
let project: string
let core: Core
let fake: FakeDriver

/** Creates a fake `sudo` executable supporting `-n true`, `-S -v -p ""`, `-n -- ...`, `-S -p "" -- ...`, and `-A ...`. */
function createFakeSudo(
  dir: string,
  options: { password: string; cacheTickets?: boolean; sudoersDenied?: boolean; scopeTicketToSession?: boolean; rejectNonInteractiveCmd?: boolean },
): { bin: string; ticketFile: string } {
  const bin = path.join(dir, "fake-sudo")
  const ticketFile = path.join(dir, "ticket")
  const cacheTickets = options.cacheTickets ?? true
  const scopeToSid = options.scopeTicketToSession ?? true
  const rejectNonInteractiveCmd = options.rejectNonInteractiveCmd ?? false
  const script = `#!/bin/sh
EXPECTED=${JSON.stringify(options.password)}
TICKET=${JSON.stringify(ticketFile)}
CACHE_TICKETS=${cacheTickets ? "1" : "0"}
SUDOERS_DENIED=${options.sudoersDenied ? "1" : "0"}
SCOPE_SID=${scopeToSid ? "1" : "0"}
REJECT_NI_CMD=${rejectNonInteractiveCmd ? "1" : "0"}

current_sid() {
  ps -o sid= -p $$ 2>/dev/null | tr -d ' '
}

ticket_valid() {
  [ -f "$TICKET" ] || return 1
  if [ "$SCOPE_SID" = "1" ]; then
    saved=$(cat "$TICKET" 2>/dev/null | tr -d '[:space:]')
    if [ -n "$saved" ]; then
      cur=$(current_sid)
      [ "$saved" = "$cur" ] || return 1
    fi
  fi
  return 0
}

write_ticket() {
  if [ "$SCOPE_SID" = "1" ]; then
    current_sid > "$TICKET"
  else
    : > "$TICKET"
  fi
}

if [ "$1" = "-n" ] && [ "$2" = "true" ]; then
  if ticket_valid; then exit 0; fi
  exit 1
fi

if [ "$1" = "-S" ] && [ "$2" = "-v" ]; then
  IFS= read -r pwd
  if [ "$SUDOERS_DENIED" = "1" ]; then
    echo "user is not in the sudoers file. This incident will be reported." >&2
    exit 1
  fi
  if [ "$pwd" = "$EXPECTED" ]; then
    if [ "$CACHE_TICKETS" = "1" ]; then write_ticket; fi
    exit 0
  fi
  echo "Sorry, try again." >&2
  exit 1
fi

if [ "$1" = "-n" ] && [ "$2" = "--" ]; then
  shift 2
  if [ "$REJECT_NI_CMD" = "1" ] || ! ticket_valid; then
    echo "sudo: a password is required" >&2
    exit 1
  fi
  exec "$@"
fi

if [ "$1" = "-S" ] && [ "$2" = "-p" ]; then
  shift 3
  if [ "$1" = "--" ]; then shift; fi
  IFS= read -r pwd
  if [ "$pwd" != "$EXPECTED" ]; then
    echo "Sorry, try again." >&2
    exit 1
  fi
  exec "$@"
fi

if [ "$1" = "-A" ]; then
  shift
  if ! ticket_valid; then
    if [ -z "\${SUDO_ASKPASS:-}" ] || [ ! -x "\${SUDO_ASKPASS}" ]; then
      echo "sudo: no askpass program specified" >&2
      exit 1
    fi
    attempt=0
    while [ "$attempt" -lt 3 ]; do
      attempt=$((attempt + 1))
      pwd=$("$SUDO_ASKPASS" "[sudo] password for testuser: ") || exit 1
      if [ "$pwd" = "$EXPECTED" ]; then
        if [ "$CACHE_TICKETS" = "1" ]; then write_ticket; fi
        break
      fi
      if [ "$attempt" -ge 3 ]; then
        echo "sudo: 3 incorrect password attempts" >&2
        exit 1
      fi
    done
  fi
  exec "$@"
fi

echo "unexpected fake-sudo args: $*" >&2
exit 2
`
  writeFileSync(bin, script, { mode: 0o700 })
  chmodSync(bin, 0o700)
  return { bin, ticketFile }
}

const rpc = async (token: string, method: string, params: Record<string, unknown> = {}) => {
  const response = await core.serveMcp(
    new Request(`http://127.0.0.1:1/mcp/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    token,
  )
  return response ? ((await response.json()) as { result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean } }) : undefined
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mi-sudo-"))
  project = path.join(root, "project")
  mkdirSync(project, { recursive: true })
  fake = new FakeDriver("fake", "Fake")
  core = new Core({ dataDir: path.join(root, "data"), configFile: path.join(root, "config.json"), log: () => {}, drivers: [fake], flushMs: 0 })
  core.mcpEndpoint = "http://127.0.0.1:1/mcp"
})

afterEach(async () => {
  await core.close()
  rmSync(root, { recursive: true, force: true })
})

describe("execSudo (TUI mode)", () => {
  test("prompts for password, validates via sudo -S -v, preserves session ticket, runs command, and scrubs password from output", async () => {
    const { bin } = createFakeSudo(root, { password: "TopSecretSudoPassword!42", scopeTicketToSession: true })
    const prompts: Array<Omit<SudoRequestPayload, "id" | "sessionID" | "harness">> = []

    const output = await execSudo(
      { command: 'printf "ok %s\\n" "TopSecretSudoPassword!42"; printf "err %s\\n" "TopSecretSudoPassword!42" >&2', reason: "Test elevated echo" },
      {
        sessionId: "ses_1",
        directory: project,
        promptMode: "tui",
        sudoBin: bin,
        shell: "/bin/sh",
        promptSudo: async (req) => {
          prompts.push(req)
          return { action: "approve", password: "TopSecretSudoPassword!42" }
        },
        scrub: (t) => t,
      },
      new AbortController().signal,
    )

    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.authenticated).toBe(false)
    expect(prompts[0]?.reason).toBe("Test elevated echo")
    expect(output).toContain("exit_code: 0")
    expect(output).not.toContain("TopSecretSudoPassword!42")
    expect(output).toContain("ok [REDACTED:SUDO_PASSWORD]")
    expect(output).toContain("err [REDACTED:SUDO_PASSWORD]")
  })

  test("retries once with sudo -S if sudo -n still reports a password is required after validation", async () => {
    const { bin } = createFakeSudo(root, { password: "PerCmdPassword!7", rejectNonInteractiveCmd: true })
    const output = await execSudo(
      { command: "echo recovered-ok" },
      {
        sessionId: "ses_1",
        directory: project,
        promptMode: "tui",
        sudoBin: bin,
        shell: "/bin/sh",
        promptSudo: async () => ({ action: "approve", password: "PerCmdPassword!7" }),
      },
      new AbortController().signal,
    )

    expect(output).toContain("exit_code: 0")
    expect(output).toContain("recovered-ok")
  })

  test("scrubs password when sudoers disables ticket caching and falls back to sudo -S", async () => {
    const { bin } = createFakeSudo(root, { password: "NoCachePassword#99", cacheTickets: false })
    const output = await execSudo(
      { command: 'printf "leak=%s\\n" "NoCachePassword#99"; printf "err=%s\\n" "NoCachePassword#99" >&2' },
      {
        sessionId: "ses_1",
        directory: project,
        promptMode: "tui",
        sudoBin: bin,
        shell: "/bin/sh",
        promptSudo: async () => ({ action: "approve", password: "NoCachePassword#99" }),
      },
      new AbortController().signal,
    )

    expect(output).toContain("exit_code: 0")
    expect(output).not.toContain("NoCachePassword#99")
    expect(output).toContain("[REDACTED:SUDO_PASSWORD]")
  })

  test("re-prompts on wrong password with inline attempt feedback and succeeds on retry", async () => {
    const { bin } = createFakeSudo(root, { password: "correct-horse" })
    const seen: Array<{ attempt?: number; error?: string }> = []
    const replies: SudoReply[] = [
      { action: "approve", password: "wrong-1" },
      { action: "approve", password: "correct-horse" },
    ]

    const output = await execSudo(
      { command: "echo elevated-ok" },
      {
        sessionId: "ses_1",
        directory: project,
        promptMode: "tui",
        sudoBin: bin,
        shell: "/bin/sh",
        promptSudo: async (req) => {
          seen.push({ attempt: req.attempt, error: req.error })
          return replies.shift()
        },
      },
      new AbortController().signal,
    )

    expect(seen).toEqual([
      { attempt: 1, error: undefined },
      { attempt: 2, error: "Incorrect password — try again (2/3)" },
    ])
    expect(output).toContain("exit_code: 0")
    expect(output).toContain("elevated-ok")
  })

  test("fails immediately without retrying when user is not in sudoers", async () => {
    const { bin } = createFakeSudo(root, { password: "any", sudoersDenied: true })
    let calls = 0

    await expect(
      execSudo(
        { command: "echo nope" },
        {
          sessionId: "ses_1",
          directory: project,
          promptMode: "tui",
          sudoBin: bin,
          shell: "/bin/sh",
          promptSudo: async () => {
            calls++
            return { action: "approve", password: "any" }
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("not in the sudoers file")
    expect(calls).toBe(1)
  })

  test("uses existing sudo ticket for confirmation-only popup, and re-prompts if ticket expires mid-prompt", async () => {
    const { bin, ticketFile } = createFakeSudo(root, { password: "fresh-password" })
    writeFileSync(ticketFile, "")

    // 1. Ticket stays valid -> confirmation only, no password required.
    const prompts1: Array<boolean | undefined> = []
    const res1 = await execSudo(
      { command: "echo ticket-ok" },
      {
        sessionId: "ses_1",
        directory: project,
        promptMode: "tui",
        sudoBin: bin,
        shell: "/bin/sh",
        promptSudo: async (req) => {
          prompts1.push(req.authenticated)
          return { action: "approve" }
        },
      },
      new AbortController().signal,
    )
    expect(prompts1).toEqual([true])
    expect(res1).toContain("ticket-ok")

    // 2. Ticket expires while popup is open -> smoothly re-prompts for password.
    const prompts2: Array<{ authenticated?: boolean; error?: string }> = []
    let step = 0
    const res2 = await execSudo(
      { command: "echo refreshed-ok" },
      {
        sessionId: "ses_1",
        directory: project,
        promptMode: "tui",
        sudoBin: bin,
        shell: "/bin/sh",
        promptSudo: async (req) => {
          prompts2.push({ authenticated: req.authenticated, error: req.error })
          if (step++ === 0) {
            rmSync(ticketFile, { force: true })
            return { action: "approve" }
          }
          return { action: "approve", password: "fresh-password" }
        },
      },
      new AbortController().signal,
    )
    expect(prompts2).toEqual([
      { authenticated: true, error: undefined },
      { authenticated: false, error: "Sudo ticket expired — enter your password" },
    ])
    expect(res2).toContain("refreshed-ok")
  })

  test("respects Mi permission deny rules without opening the sudo popup", async () => {
    const { bin } = createFakeSudo(root, { password: "pw" })
    let prompted = false

    await expect(
      execSudo(
        { command: "rm -rf /" },
        {
          sessionId: "ses_1",
          directory: project,
          promptMode: "tui",
          sudoBin: bin,
          checkDeny: async () => 'Blocked by Mi permission rule sudo "rm -rf *"',
          promptSudo: async () => {
            prompted = true
            return { action: "approve", password: "pw" }
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Blocked by Mi permission rule")
    expect(prompted).toBe(false)
  })

  test("throws on user cancellation", async () => {
    const { bin } = createFakeSudo(root, { password: "pw" })
    await expect(
      execSudo(
        { command: "echo hi" },
        {
          sessionId: "ses_1",
          directory: project,
          promptMode: "tui",
          sudoBin: bin,
          promptSudo: async () => ({ action: "cancel" }),
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("User cancelled sudo request")
  })
})

describe("execSudo (native OS prompts & config)", () => {
  test("parseSudoPromptMode accepts auto, native, tui and defaults to auto", () => {
    expect(parseSudoPromptMode(undefined)).toBe("auto")
    expect(parseSudoPromptMode("auto")).toBe("auto")
    expect(parseSudoPromptMode("native")).toBe("native")
    expect(parseSudoPromptMode("tui")).toBe("tui")
    expect(parseSudoPromptMode("invalid")).toBe("auto")
    expect(parseSudoPromptMode({ prompt: "native" })).toBe("auto")
  })

  test("Linux native: uses pkexec --disable-internal-agent --keep-cwd and notifies omarchy-shell polkit expect", async () => {
    const expectLog = path.join(root, "omarchy-expect.log")
    const fakeOmarchy = path.join(root, "fake-omarchy-shell")
    writeFileSync(
      fakeOmarchy,
      `#!/bin/sh
printf '%s\\n' "$@" > ${JSON.stringify(expectLog)}
`,
      { mode: 0o700 },
    )
    chmodSync(fakeOmarchy, 0o700)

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

    let tuiPrompted = false
    const output = await execSudo(
      { command: "pwd && echo native-linux-ok", reason: "Check system directory" },
      {
        sessionId: "ses_1",
        directory: project,
        harness: "antigravity",
        platform: "linux",
        env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-1" },
        pkexecBin: fakePkexec,
        omarchyShellBin: fakeOmarchy,
        shell: "/bin/sh",
        promptSudo: async () => {
          tuiPrompted = true
          return { action: "cancel" }
        },
      },
      new AbortController().signal,
    )

    expect(tuiPrompted).toBe(false)
    expect(output).toContain("exit_code: 0")
    expect(output).toContain(project)
    expect(output).toContain("native-linux-ok")

    const recorded = await Bun.file(expectLog).text()
    expect(recorded.trim().split("\n")).toEqual([
      "-q",
      "omarchy.polkit",
      "expect",
      "/bin/sh -c pwd && echo native-linux-ok",
      "Mi (antigravity): Check system directory",
    ])
  })

  test("Linux native: treats pkexec dismissal (126) as cancellation without falling back to TUI", async () => {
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

    let tuiPrompted = false
    await expect(
      execSudo(
        { command: "whoami" },
        {
          sessionId: "ses_1",
          directory: project,
          platform: "linux",
          env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-1" },
          pkexecBin: fakePkexec,
          omarchyShellBin: null,
          shell: "/bin/sh",
          promptSudo: async () => {
            tuiPrompted = true
            return { action: "cancel" }
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("User cancelled sudo request")
    expect(tuiPrompted).toBe(false)
  })

  test("Linux native: preserves elevated child exit_code 127 (e.g. command not found) instead of misclassifying as polkit failure", async () => {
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

    let tuiPrompted = false
    const output = await execSudo(
      { command: "echo '/bin/sh: nope: not found' >&2; exit 127" },
      {
        sessionId: "ses_1",
        directory: project,
        platform: "linux",
        env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-1" },
        pkexecBin: fakePkexec,
        omarchyShellBin: null,
        shell: "/bin/sh",
        promptSudo: async () => {
          tuiPrompted = true
          return { action: "cancel" }
        },
      },
      new AbortController().signal,
    )

    expect(tuiPrompted).toBe(false)
    expect(output).toContain("exit_code: 127")
    expect(output).toContain("nope: not found")
  })

  test("Linux native: falls back to TUI in auto mode when no polkit agent is running or over SSH, and errors in native mode", async () => {
    const fakePkexec = path.join(root, "fake-pkexec-noagent")
    writeFileSync(
      fakePkexec,
      `#!/bin/sh
if [ "$1" = "--help" ]; then echo "--keep-cwd"; exit 0; fi
echo "Error executing command as another user: No authentication agent found." >&2
exit 127
`,
      { mode: 0o700 },
    )
    chmodSync(fakePkexec, 0o700)

    const { bin: fakeSudo } = createFakeSudo(root, { password: "fallback-pw" })
    let tuiCalls = 0
    const output = await execSudo(
      { command: "echo tui-fallback-ok" },
      {
        sessionId: "ses_1",
        directory: project,
        promptMode: "auto",
        platform: "linux",
        env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-1" },
        pkexecBin: fakePkexec,
        omarchyShellBin: null,
        sudoBin: fakeSudo,
        shell: "/bin/sh",
        promptSudo: async () => {
          tuiCalls++
          return { action: "approve", password: "fallback-pw" }
        },
      },
      new AbortController().signal,
    )
    expect(tuiCalls).toBe(1)
    expect(output).toContain("tui-fallback-ok")

    // In `native` mode, missing polkit agent fails with a clear error instead of opening TUI.
    await expect(
      execSudo(
        { command: "echo nope" },
        {
          sessionId: "ses_1",
          directory: project,
          promptMode: "native",
          platform: "linux",
          env: { PATH: process.env.PATH, WAYLAND_DISPLAY: "wayland-1" },
          pkexecBin: fakePkexec,
          omarchyShellBin: null,
          sudoBin: fakeSudo,
          shell: "/bin/sh",
          promptSudo: async () => {
            throw new Error("TUI should not be called in native mode")
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Native OS sudo prompt is unavailable")

    // Over SSH in `auto` mode, skips pkexec and uses TUI directly.
    let sshTuiCalls = 0
    const sshOutput = await execSudo(
      { command: "echo ssh-tui-ok" },
      {
        sessionId: "ses_1",
        directory: project,
        promptMode: "auto",
        platform: "linux",
        env: { PATH: process.env.PATH, DISPLAY: ":0", SSH_CONNECTION: "1.2.3.4 5555 5.6.7.8 22" },
        pkexecBin: fakePkexec,
        omarchyShellBin: null,
        sudoBin: fakeSudo,
        shell: "/bin/sh",
        promptSudo: async () => {
          sshTuiCalls++
          return { action: "approve" }
        },
      },
      new AbortController().signal,
    )
    expect(sshTuiCalls).toBe(1)
    expect(sshOutput).toContain("ssh-tui-ok")
  })

  test("macOS native: runs via osascript SecurityAgent, preserves cwd/stdout/stderr/exit_code, and handles cancel/fallback", async () => {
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
      { command: 'pwd; echo out-line; echo err-line >&2; exit 3', reason: "Inspect system service" },
      {
        sessionId: "ses_1",
        directory: project,
        harness: "claude",
        platform: "darwin",
        env: { PATH: process.env.PATH },
        osascriptBin: fakeOsascript,
        shell: "/bin/sh",
        promptSudo: async () => {
          throw new Error("TUI should not be called when macOS native succeeds")
        },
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

    // User canceled (-128) throws without TUI fallback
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
          sessionId: "ses_1",
          directory: project,
          platform: "darwin",
          env: { PATH: process.env.PATH },
          osascriptBin: fakeCancelOsa,
          shell: "/bin/sh",
          promptSudo: async () => {
            throw new Error("TUI should not be called on macOS cancel")
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow("User cancelled sudo request")

    // Headless macOS (-1713) falls back cleanly to TUI in auto mode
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

    const { bin: fakeSudo } = createFakeSudo(root, { password: "mac-fallback-pw" })
    const fallbackOut = await execSudo(
      { command: "echo mac-tui-fallback" },
      {
        sessionId: "ses_1",
        directory: project,
        promptMode: "auto",
        platform: "darwin",
        env: { PATH: process.env.PATH },
        osascriptBin: fakeHeadlessOsa,
        sudoBin: fakeSudo,
        shell: "/bin/sh",
        promptSudo: async () => ({ action: "approve", password: "mac-fallback-pw" }),
      },
      new AbortController().signal,
    )
    expect(fallbackOut).toContain("mac-tui-fallback")
  })
})

describe("sudo PATH shim", () => {
  test("injects -A for non-TTY calls with SUDO_ASKPASS, skips -A for -S/-n/-A/-V/-K, and ignores flags after the command", async () => {
    const argRecorder = path.join(root, "record-sudo")
    writeFileSync(
      argRecorder,
      `#!/bin/sh
printf "CMD=%s|ARGS=%s\\n" "\${MI_SUDO_CMD:-}" "$*"
`,
      { mode: 0o700 },
    )
    chmodSync(argRecorder, 0o700)

    const fakeAskpass = path.join(root, "dummy-askpass")
    writeFileSync(fakeAskpass, "#!/bin/sh\necho pw\n", { mode: 0o700 })
    chmodSync(fakeAskpass, 0o700)

    const shimDir = ensureSudoShim(path.join(root, "data"), argRecorder)!
    const shimBin = path.join(shimDir, "sudo")
    const runShim = async (args: string[]) => {
      const proc = Bun.spawn([shimBin, ...args], {
        cwd: project,
        env: { ...process.env, SUDO_ASKPASS: fakeAskpass },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const out = await new Response(proc.stdout).text()
      await proc.exited
      return out.trim()
    }

    // Normal command -> injects -A and exports MI_SUDO_CMD
    expect(await runShim(["systemctl", "restart", "nginx"])).toBe("CMD=sudo systemctl restart nginx|ARGS=-A systemctl restart nginx")
    // Flag `-n` AFTER the command belongs to `ls`, NOT `sudo` -> still injects -A!
    expect(await runShim(["ls", "-n", "/root"])).toBe("CMD=sudo ls -n /root|ARGS=-A ls -n /root")
    // Option value containing `A` (`-u Admin`) -> still injects -A!
    expect(await runShim(["-u", "Admin", "whoami"])).toBe("CMD=sudo -u Admin whoami|ARGS=-A -u Admin whoami")
    // Explicit -n / -S / -A / -V / -K / -nE -> does NOT inject -A
    expect(await runShim(["-n", "true"])).toBe("CMD=sudo -n true|ARGS=-n true")
    expect(await runShim(["-S", "id"])).toBe("CMD=sudo -S id|ARGS=-S id")
    expect(await runShim(["-A", "id"])).toBe("CMD=sudo -A id|ARGS=-A id")
    expect(await runShim(["-V"])).toBe("CMD=sudo -V|ARGS=-V")
    expect(await runShim(["-K"])).toBe("CMD=sudo -K|ARGS=-K")
    expect(await runShim(["-nE", "id"])).toBe("CMD=sudo -nE id|ARGS=-nE id")
  })
})

describe("Core MCP sudo tool & loopback SUDO_ASKPASS", () => {
  test("exposes `sudo` on Mi MCP server, injects SUDO_ASKPASS env into drivers, and completes real loopback askpass round-trip", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        const askpass = /^\/sudo\/askpass\/([\w-]+)$/.exec(url.pathname)
        if (askpass) return core.serveSudoAskpass(request, askpass[1]!) ?? new Response("Not found", { status: 404 })
        return new Response("Not found", { status: 404 })
      },
    })

    try {
      core.sudoEndpoint = `http://127.0.0.1:${server.port}/sudo/askpass`
      core.askpassCommand = [process.execPath, path.join(import.meta.dir, "../src/askpass.ts")]

      const events: HostEvent[] = []
      core.subscribe((batch) => events.push(...batch))

      const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      await core.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })

      // 1. MCP `sudo` tool is listed
      const mi = fake.last.input.mcpServers?.find((s) => s.name === "mi")
      const mcpToken = mi?.type === "remote" ? mi.url.split("/").pop()! : ""
      const list = await rpc(mcpToken, "tools/list")
      expect(list?.result?.tools?.some((t) => t.name === "sudo")).toBe(true)

      // 2. Driver received SUDO_ASKPASS + shim on PATH
      const driverEnv = fake.last.input.env
      expect(driverEnv?.SUDO_ASKPASS).toBeTruthy()
      expect(existsSync(driverEnv!.SUDO_ASKPASS!)).toBe(true)
      expect(driverEnv?.PATH?.startsWith(path.join(root, "data", "sudo", "bin"))).toBe(true)

      // 3. End-to-end askpass execution through fake-sudo -> SUDO_ASKPASS -> loopback HTTP -> mi.sudo.requested -> replySudo
      const { bin } = createFakeSudo(root, { password: "loopback-secret-pw" })
      const askpassScript = driverEnv!.SUDO_ASKPASS!
      const child = Bun.spawn([bin, "-A", "echo", "hello-from-askpass"], {
        cwd: project,
        env: { ...process.env, SUDO_ASKPASS: askpassScript, MI_SUDO_CMD: "sudo echo hello-from-askpass", MI_SUDO_CWD: project },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })

      // Wait for mi.sudo.requested event
      for (let i = 0; i < 40 && !events.some((e) => e.type === "mi.sudo.requested"); i++) {
        await new Promise((r) => setTimeout(r, 25))
      }
      const req = events.find((e) => e.type === "mi.sudo.requested")?.data as SudoRequestPayload | undefined
      expect(req?.source).toBe("askpass")
      expect(req?.command).toBe("sudo echo hello-from-askpass")
      expect(core.pendingSudoRequests(id)).toHaveLength(1)
      expect(core.pendingSudoRequests(undefined, project)).toHaveLength(1)
      expect(core.pendingSudoRequests(undefined, "/some/other/project")).toHaveLength(0)

      expect(core.replySudo(req!.id, { action: "approve", password: "loopback-secret-pw" })).toBe(true)
      const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
      expect(exitCode).toBe(0)
      expect(stdout.trim()).toBe("hello-from-askpass")
      expect(events.some((e) => e.type === "mi.sudo.resolved")).toBe(true)

      // 4. Deleting the session removes its temporary askpass script
      await core.delete(id)
      expect(existsSync(askpassScript)).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  test("askpass helper exits non-zero when user cancels the sudo popup", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        const askpass = /^\/sudo\/askpass\/([\w-]+)$/.exec(url.pathname)
        if (askpass) return core.serveSudoAskpass(request, askpass[1]!) ?? new Response("Not found", { status: 404 })
        return new Response("Not found", { status: 404 })
      },
    })

    try {
      core.sudoEndpoint = `http://127.0.0.1:${server.port}/sudo/askpass`
      core.askpassCommand = [process.execPath, path.join(import.meta.dir, "../src/askpass.ts")]

      const events: HostEvent[] = []
      core.subscribe((batch) => events.push(...batch))

      const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      await core.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })
      const askpassScript = fake.last.input.env!.SUDO_ASKPASS!

      const child = Bun.spawn([askpassScript, "[sudo] password: "], {
        cwd: project,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      for (let i = 0; i < 40 && !events.some((e) => e.type === "mi.sudo.requested"); i++) {
        await new Promise((r) => setTimeout(r, 25))
      }
      const req = events.find((e) => e.type === "mi.sudo.requested")?.data as SudoRequestPayload | undefined
      expect(core.replySudo(req!.id, { action: "cancel" })).toBe(true)

      const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
      expect(exitCode).toBe(1)
      expect(stdout).toBe("")
    } finally {
      server.stop(true)
    }
  })

  test("buildSudoEnv prepends shim directory without duplicating it in PATH", () => {
    const script = writeAskpassScript({
      dataDir: path.join(root, "data"),
      token: "tok_123",
      url: "http://127.0.0.1:9999/sudo/askpass/tok_123",
      askpassCommand: [process.execPath, "askpass"],
    })
    const shimDir = path.join(root, "data", "sudo", "bin")
    const env = buildSudoEnv({
      shimDir,
      askpassPath: script,
      url: "http://127.0.0.1:9999/sudo/askpass/tok_123",
      basePath: `${shimDir}:/usr/bin:/bin`,
    })
    expect(env.PATH).toBe(`${shimDir}:/usr/bin:/bin`)
    expect(env.SUDO_ASKPASS).toBe(script)
  })

  test("sudo deny rules catch compound commands, absolute paths, and prefix runners and log permission decisions", async () => {
    expect(sudoCommandResources("true && rm /tmp/x")).toEqual(["true", "rm /tmp/x"])
    expect(sudoCommandResources("/bin/rm /tmp/x")).toEqual(["rm /tmp/x"])
    expect(sudoCommandResources("echo $(rm /tmp/x)")).toEqual(["echo $(rm /tmp/x)"])
    expect(stripSudoPrefix("sudo -u root /bin/rm /tmp/x")).toBe("/bin/rm /tmp/x")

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
})
