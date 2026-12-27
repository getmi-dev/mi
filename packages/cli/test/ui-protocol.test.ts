import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  decodeResizePayload,
  encodeFrame,
  encodeJsonFrame,
  encodeResizeFrame,
  FRAME_DATA,
  FRAME_EXEC,
  FRAME_EXEC_DONE,
  FRAME_EXIT,
  FRAME_FALLBACK,
  FRAME_HELLO,
  FRAME_READY,
  FRAME_RESIZE,
  FRAME_SIGNAL,
  FrameDecoder,
  SocketFrameWriter,
  UI_PROTOCOL,
  type ExecDonePayload,
  type HelloPayload,
} from "../src/ui-protocol"

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix = "mi-ui-test-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  temps.push(dir)
  return dir
}

describe("ui-protocol framing", () => {
  test("encodes and decodes multiple frames across arbitrary chunk splits", () => {
    const f1 = encodeJsonFrame(FRAME_HELLO, { protocol: UI_PROTOCOL, cwd: "/tmp", argv: ["mi"], env: {}, cols: 100, rows: 30 })
    const f2 = encodeFrame(FRAME_DATA, "hello terminal")
    const f3 = encodeResizeFrame(142, 48)

    const combined = new Uint8Array(f1.length + f2.length + f3.length)
    combined.set(f1, 0)
    combined.set(f2, f1.length)
    combined.set(f3, f1.length + f2.length)

    const decoder = new FrameDecoder()
    const out = []
    // Feed 3 bytes at a time to exercise header/payload split boundaries.
    for (let i = 0; i < combined.length; i += 3) {
      out.push(...decoder.push(combined.subarray(i, Math.min(combined.length, i + 3))))
    }

    expect(out).toHaveLength(3)
    expect(out[0]!.type).toBe(FRAME_HELLO)
    expect(JSON.parse(Buffer.from(out[0]!.payload).toString("utf8"))).toMatchObject({ protocol: UI_PROTOCOL, cols: 100, rows: 30 })
    expect(out[1]!.type).toBe(FRAME_DATA)
    expect(Buffer.from(out[1]!.payload).toString("utf8")).toBe("hello terminal")
    expect(out[2]!.type).toBe(FRAME_RESIZE)
    expect(decodeResizePayload(out[2]!.payload)).toEqual({ cols: 142, rows: 48 })
  })

  test("rejects frames larger than MAX_FRAME_BYTES", () => {
    const bad = new Uint8Array(5)
    bad[0] = FRAME_DATA
    new DataView(bad.buffer).setUint32(1, 32 * 1024 * 1024, false)
    const decoder = new FrameDecoder()
    expect(() => decoder.push(bad)).toThrow("exceeds maximum size")
  })

  test("SocketFrameWriter preserves strict frame order across partial writes and defers end until drained", () => {
    const received: number[] = []
    let ended = false
    let budget = 7
    const writer = new SocketFrameWriter({
      write(data) {
        if (budget <= 0) return 0
        const take = Math.min(budget, data.byteLength)
        budget -= take
        for (let i = 0; i < take; i++) received.push(data[i]!)
        return take
      },
      end() {
        ended = true
      },
    })

    const flushed: string[] = []
    writer.enqueue(encodeFrame(FRAME_DATA, "alpha-payload"), () => flushed.push("f1"))
    writer.enqueue(encodeFrame(FRAME_DATA, "beta-payload"), () => flushed.push("f2"))
    writer.enqueue(encodeJsonFrame(FRAME_EXIT, { code: 0 }), () => flushed.push("f3"))
    writer.end()

    expect(ended).toBe(false)
    expect(flushed).toEqual([])
    expect(writer.pendingFrames).toBe(3)

    // Drain incrementally in tiny chunks until everything flushes.
    while (writer.pendingFrames > 0) {
      budget = 5
      writer.drain()
    }

    expect(ended).toBe(true)
    expect(flushed).toEqual(["f1", "f2", "f3"])

    const decoded = new FrameDecoder().push(new Uint8Array(received))
    expect(decoded).toHaveLength(3)
    expect(Buffer.from(decoded[0]!.payload).toString("utf8")).toBe("alpha-payload")
    expect(Buffer.from(decoded[1]!.payload).toString("utf8")).toBe("beta-payload")
    expect(decoded[2]!.type).toBe(FRAME_EXIT)
    expect(JSON.parse(Buffer.from(decoded[2]!.payload).toString("utf8"))).toEqual({ code: 0 })
  })
})

describe.skipIf(process.platform === "win32" || !Bun.which("zig"))("native mi-client.zig thin proxy", () => {
  function compileClient(dir: string) {
    const clientBin = path.join(dir, "mi")
    const clientSrc = path.resolve(import.meta.dir, "../native/mi-client.zig")
    const compile = Bun.spawnSync(
      ["zig", "build-exe", "-O", "ReleaseSmall", "-fstrip", "-lc", `-femit-bin=${clientBin}`, clientSrc],
      { stdout: "pipe", stderr: "pipe" },
    )
    if (compile.exitCode !== 0) {
      throw new Error(`zig build-exe failed:\n${compile.stderr.toString()}`)
    }
    return clientBin
  }

  test("passthrough, HELLO (runtimeStat + invalid UTF-8 env), FALLBACK, non-blocking backpressure, disconnect reset, and FRAME_EXEC argv/SIGPIPE", async () => {
    const dir = tempDir()
    const clientBin = compileClient(dir)
    const cliEntry = path.resolve(import.meta.dir, "../src/main.ts")

    // 1. Passthrough subcommand / --version skips daemon and runs runtime directly.
    const ver = Bun.spawnSync([clientBin, "--version"], {
      env: { ...process.env, MI_RUNTIME: process.execPath, MI_RUNTIME_ENTRY: cliEntry },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(ver.exitCode).toBe(0)
    expect(ver.stdout.toString().trim()).toMatch(/^\d+\.\d+\.\d+/)

    // 2. Interactive PTY attaches to mock Unix daemon, sends sanitized HELLO with runtimeStat,
    //    exchanges DATA, and prints EXIT epilogue.
    const sockPath = path.join(dir, "ui.sock")
    let receivedHello: (HelloPayload & { runtimeStat?: string }) | undefined
    let receivedData = ""
    const server = Bun.listen<FrameDecoder>({
      unix: sockPath,
      socket: {
        open(socket) {
          socket.data = new FrameDecoder()
        },
        data(socket, chunk) {
          const dec = socket.data
          for (const frame of dec.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))) {
            if (frame.type === FRAME_HELLO) {
              receivedHello = JSON.parse(Buffer.from(frame.payload).toString("utf8")) as HelloPayload & {
                runtimeStat?: string
              }
              socket.write(encodeFrame(FRAME_READY))
              socket.write(encodeFrame(FRAME_DATA, "READY_BANNER\r\n"))
            } else if (frame.type === FRAME_DATA) {
              receivedData += Buffer.from(frame.payload).toString("utf8")
              if (receivedData.includes("q")) {
                socket.write(encodeJsonFrame(FRAME_EXIT, { code: 0, stdout: "EPILOGUE_OK\n" }))
                socket.end()
              }
            }
          }
        },
      },
    })

    try {
      const ptyProc = Bun.spawn(
        [
          "python3",
          "-c",
          `import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environb)
env[b"MI_RUNTIME"] = os.fsencode(sys.argv[2])
env[b"MI_RUNTIME_ENTRY"] = os.fsencode(sys.argv[3])
env[b"MI_UI_SOCK"] = os.fsencode(sys.argv[4])
env[b"MI_BAD_UTF8"] = b"ok-\\xff\\xfe-tail"
p = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
out = bytearray()
sent = False
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if master in r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
            if not sent and b"READY_BANNER" in out:
                os.write(master, b"q")
                sent = True
        except OSError:
            break
    if p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
sys.stdout.buffer.write(out)
sys.exit(rc)`,
          clientBin,
          process.execPath,
          cliEntry,
          sockPath,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [output, ptyExit] = await Promise.all([new Response(ptyProc.stdout).text(), ptyProc.exited])
      expect(ptyExit).toBe(0)
      expect(output).toContain("READY_BANNER")
      expect(output).toContain("EPILOGUE_OK")
      expect(receivedHello?.protocol).toBe(UI_PROTOCOL)
      expect(receivedHello?.isTTY).toBe(true)
      expect(receivedHello?.env["MI_BAD_UTF8"]).toBe("ok-\uFFFD\uFFFD-tail")
      const st = statSync(process.execPath)
      expect(receivedHello?.runtimeStat).toBe(`${st.ino}:${st.size}:${Math.floor(st.mtimeMs / 1000)}`)
      expect(receivedData).toContain("q")
    } finally {
      server.stop(true)
    }

    // 3. FRAME_FALLBACK causes mi-client to exec MI_RUNTIME standalone cleanly.
    const fbSock = path.join(dir, "fb.sock")
    const fbServer = Bun.listen<FrameDecoder>({
      unix: fbSock,
      socket: {
        open(socket) {
          socket.data = new FrameDecoder()
        },
        data(socket, chunk) {
          const dec = socket.data
          for (const frame of dec.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))) {
            if (frame.type === FRAME_HELLO) {
              socket.write(encodeJsonFrame(FRAME_FALLBACK, { reason: "test-fallback" }))
              socket.end()
            }
          }
        },
      },
    })
    try {
      const ptyFallback = Bun.spawn(
        [
          "python3",
          "-c",
          `import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environ)
env["MI_RUNTIME"] = sys.argv[2]
env["MI_UI_SOCK"] = sys.argv[3]
p = subprocess.Popen([sys.argv[1], "-e", "console.log('FALLBACK_RAN')"], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
out = bytearray()
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if master in r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
        except OSError:
            break
    if p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
sys.stdout.buffer.write(out)
sys.exit(rc)`,
          clientBin,
          process.execPath,
          fbSock,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [fbOut, fbExit] = await Promise.all([new Response(ptyFallback.stdout).text(), ptyFallback.exited])
      expect(fbExit).toBe(0)
      expect(fbOut).toContain("FALLBACK_RAN")
    } finally {
      fbServer.stop(true)
    }

    // 4. Large >512 KiB burst with a stalled/throttled PTY reader:
    //    (a) Ctrl+C (\x03) written on stdin is transmitted to daemon IMMEDIATELY while stdout is stalled;
    //    (b) all burst bytes + exit epilogue drain losslessly without desyncing framing.
    const burstSock = path.join(dir, "burst.sock")
    const chunkCount = 16
    const chunkPayload = "A".repeat(40_000) // 640 KiB total (> Linux Unix socket SO_SNDBUF)
    let burstSentAt = 0
    let ctrlCReceivedAt = 0
    const burstServer = Bun.listen<{ decoder: FrameDecoder; writer: SocketFrameWriter }>({
      unix: burstSock,
      socket: {
        open(socket) {
          socket.data = { decoder: new FrameDecoder(), writer: new SocketFrameWriter(socket) }
        },
        drain(socket) {
          socket.data.writer.drain()
        },
        data(socket, chunk) {
          const { decoder, writer } = socket.data
          for (const frame of decoder.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))) {
            if (frame.type === FRAME_HELLO) {
              writer.enqueue(encodeFrame(FRAME_READY))
              burstSentAt = performance.now()
              for (let i = 0; i < chunkCount; i++) {
                writer.enqueue(encodeFrame(FRAME_DATA, chunkPayload))
              }
            } else if (frame.type === FRAME_DATA) {
              if (frame.payload.includes(0x03) && ctrlCReceivedAt === 0) {
                ctrlCReceivedAt = performance.now()
                writer.enqueue(encodeFrame(FRAME_DATA, "CTRL_C_OK"))
                writer.enqueue(encodeFrame(FRAME_DATA, "END_DONE_OK"))
              } else if (frame.payload.includes(0x71)) {
                writer.enqueue(encodeJsonFrame(FRAME_EXIT, { code: 0, stdout: "BURST_EXIT_OK\n" }))
                writer.end()
              }
            }
          }
        },
      },
    })
    try {
      const ptyBurst = Bun.spawn(
        [
          "python3",
          "-c",
          `import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environ)
env["MI_RUNTIME"] = sys.argv[2]
env["MI_UI_SOCK"] = sys.argv[3]
p = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
out = bytearray()
# Read the very first chunk so we know the 640 KiB burst is actively backpressuring stdout.
deadline = time.monotonic() + 10.0
while time.monotonic() < deadline and len(out) == 0:
    r, _, _ = select.select([master], [], [], 0.1)
    if master in r:
        out.extend(os.read(master, 4096))
# Stop reading stdout (PTY buffer stays full!), send Ctrl+C, and hold stdout stalled for 350ms.
os.write(master, b"\\x03")
time.sleep(0.35)
# Now drain with a throttled reader; once END_DONE_OK arrives, send 'q' to trigger FRAME_EXIT.
sent_q = False
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if master in r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
            if not sent_q and b"END_DONE_OK" in out:
                os.write(master, b"q")
                sent_q = True
            time.sleep(0.002)
        except OSError:
            break
    elif p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
print(f"LEN={len(out)} ACK={b'CTRL_C_OK' in out} END={b'END_DONE_OK' in out} EXIT={b'BURST_EXIT_OK' in out} COUNT_A={out.count(ord('A'))}")
sys.exit(rc)`,
          clientBin,
          process.execPath,
          burstSock,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [burstOut, burstExit] = await Promise.all([new Response(ptyBurst.stdout).text(), ptyBurst.exited])
      expect(burstExit).toBe(0)
      expect(ctrlCReceivedAt).toBeGreaterThan(0)
      // Ctrl+C must reach daemon well before the 350ms stdout stall lifts!
      expect(ctrlCReceivedAt - burstSentAt).toBeLessThan(250)
      expect(burstOut).toContain(`COUNT_A=${chunkCount * chunkPayload.length}`)
      expect(burstOut).toContain("ACK=True")
      expect(burstOut).toContain("END=True")
      expect(burstOut).toContain("EXIT=True")
    } finally {
      burstServer.stop(true)
    }

    // 5. Abnormal daemon disconnect emits complete terminal reset (including Kitty pop & OSC 7501 clear).
    const crashSock = path.join(dir, "crash.sock")
    const crashServer = Bun.listen<FrameDecoder>({
      unix: crashSock,
      socket: {
        open(socket) {
          socket.data = new FrameDecoder()
        },
        data(socket, chunk) {
          for (const frame of socket.data.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))) {
            if (frame.type === FRAME_HELLO) {
              socket.write(encodeFrame(FRAME_READY))
              socket.write(encodeFrame(FRAME_DATA, "BEFORE_CRASH"))
              setTimeout(() => socket.end(), 30)
            }
          }
        },
      },
    })
    try {
      const ptyCrash = Bun.spawn(
        [
          "python3",
          "-c",
          `import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environ)
env["MI_RUNTIME"] = sys.argv[2]
env["MI_UI_SOCK"] = sys.argv[3]
p = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
out = bytearray()
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if master in r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
        except OSError:
            break
    elif p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
sys.stdout.buffer.write(out)
sys.exit(rc)`,
          clientBin,
          process.execPath,
          crashSock,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [crashOut, crashExit] = await Promise.all([new Response(ptyCrash.stdout).text(), ptyCrash.exited])
      expect(crashExit).toBe(1)
      expect(crashOut).toContain("BEFORE_CRASH")
      expect(crashOut).toContain("\x1b[?2026l")
      expect(crashOut).toContain("\x1b[<u")
      expect(crashOut).toContain("\x1b[?1004l")
      expect(crashOut).toContain("\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l")
      expect(crashOut).toContain("\x1b[?2004l")
      expect(crashOut).toContain("\x1b[0 q")
      expect(crashOut).toContain("\x1b[?1049l\x1b[?25h")
      expect(crashOut).toContain("\x1b]7501;state=clear\x1b\\")
    } finally {
      crashServer.stop(true)
    }

    // 6. FRAME_EXEC with argv executes directly without shell interpretation and restores SIGPIPE to SIG_DFL.
    const execSock = path.join(dir, "exec.sock")
    const execResults: ExecDonePayload[] = []
    const execServer = Bun.listen<FrameDecoder>({
      unix: execSock,
      socket: {
        open(socket) {
          socket.data = new FrameDecoder()
        },
        data(socket, chunk) {
          for (const frame of socket.data.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))) {
            if (frame.type === FRAME_HELLO) {
              socket.write(encodeFrame(FRAME_READY))
              socket.write(
                encodeJsonFrame(FRAME_EXEC, {
                  id: 42,
                  cwd: dir,
                  argv: [
                    "python3",
                    "-c",
                    "import os, sys; print('LITERAL=' + sys.argv[1]); print('CWD=' + os.getcwd())",
                    "$(echo SHELL_EXPANDED);echo SECOND",
                  ],
                }),
              )
            } else if (frame.type === FRAME_EXEC_DONE) {
              const done = JSON.parse(Buffer.from(frame.payload).toString("utf8")) as ExecDonePayload
              execResults.push(done)
              if (done.id === 42) {
                // Verify SIGPIPE is reset to SIG_DFL in forked child: kill -PIPE $$ exits 128+13 (141) only when not SIG_IGN.
                socket.write(
                  encodeJsonFrame(FRAME_EXEC, {
                    id: 43,
                    cwd: dir,
                    argv: ["/bin/sh", "-c", "kill -PIPE $$; echo SURVIVED_SIGPIPE; exit 0"],
                  }),
                )
              } else if (done.id === 43) {
                socket.write(encodeJsonFrame(FRAME_EXIT, { code: 0, stdout: "EXEC_TEST_OK\n" }))
                socket.end()
              }
            }
          }
        },
      },
    })
    try {
      const ptyExec = Bun.spawn(
        [
          "python3",
          "-c",
          `import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environ)
env["MI_RUNTIME"] = sys.argv[2]
env["MI_UI_SOCK"] = sys.argv[3]
p = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
out = bytearray()
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if master in r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
        except OSError:
            break
    elif p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
sys.stdout.buffer.write(out)
sys.exit(rc)`,
          clientBin,
          process.execPath,
          execSock,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [execOut, execExit] = await Promise.all([new Response(ptyExec.stdout).text(), ptyExec.exited])
      expect(execExit).toBe(0)
      expect(execResults).toEqual([
        { id: 42, code: 0 },
        { id: 43, code: 128 + 13 },
      ])
      expect(execOut).toContain("LITERAL=$(echo SHELL_EXPANDED);echo SECOND")
      expect(execOut).not.toContain("LITERAL=SHELL_EXPANDED")
      expect(execOut).not.toContain("SURVIVED_SIGPIPE")
      expect(execOut).toContain("EXEC_TEST_OK")
    } finally {
      execServer.stop(true)
    }

    // 7. Overlong MI_UI_SOCK (>= sun_path limit) falls back to standalone immediately without 5s daemon-spawn wait.
    const overlongStart = performance.now()
    const overlongSock = path.join(dir, "x".repeat(120) + ".sock")
    const ptyOverlong = Bun.spawn(
      [
        "python3",
        "-c",
        `import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environ)
env["MI_RUNTIME"] = sys.argv[2]
env["MI_UI_SOCK"] = sys.argv[3]
p = subprocess.Popen([sys.argv[1], "-e", "console.log('OVERLONG_FAST_FALLBACK')"], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
out = bytearray()
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if master in r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
        except OSError:
            break
    elif p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
sys.stdout.buffer.write(out)
sys.exit(rc)`,
        clientBin,
        process.execPath,
        overlongSock,
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    const [overlongOut, overlongExit] = await Promise.all([new Response(ptyOverlong.stdout).text(), ptyOverlong.exited])
    expect(overlongExit).toBe(0)
    expect(overlongOut).toContain("OVERLONG_FAST_FALLBACK")
    expect(performance.now() - overlongStart).toBeLessThan(2000)

    // 8. FRAME_SUSPEND (0x0a) stops the client with SIGTSTP and sends FRAME_RESUME (0x0b) after SIGCONT.
    const FRAME_SUSPEND_BYTE = 0x0a
    const FRAME_RESUME_BYTE = 0x0b
    const suspSock = path.join(dir, "suspend.sock")
    let sawResume = false
    let resizesAfterSuspend = 0
    let suspendSent = false
    const suspServer = Bun.listen<FrameDecoder>({
      unix: suspSock,
      socket: {
        open(socket) {
          socket.data = new FrameDecoder()
        },
        data(socket, chunk) {
          for (const frame of socket.data.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))) {
            if (frame.type === FRAME_HELLO) {
              socket.write(encodeFrame(FRAME_READY))
              socket.write(encodeFrame(FRAME_DATA, "SUSP_READY"))
              suspendSent = true
              socket.write(encodeFrame(FRAME_SUSPEND_BYTE))
            } else if (frame.type === FRAME_RESIZE && suspendSent) {
              resizesAfterSuspend++
            } else if (frame.type === FRAME_RESUME_BYTE) {
              sawResume = true
              socket.write(encodeJsonFrame(FRAME_EXIT, { code: 0, stdout: "RESUMED_OK\n" }))
              socket.end()
            }
          }
        },
      },
    })
    try {
      const ptySusp = Bun.spawn(
        [
          "python3",
          "-c",
          `import os, pty, select, signal, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environ)
env["MI_RUNTIME"] = sys.argv[2]
env["MI_UI_SOCK"] = sys.argv[3]
p = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True, preexec_fn=os.setpgrp)
os.close(slave)
out = bytearray()
stopped = False
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    if not stopped:
        wpid, st = os.waitpid(p.pid, os.WNOHANG | os.WUNTRACED)
        if wpid == p.pid and os.WIFSTOPPED(st):
            stopped = True
            os.killpg(p.pid, signal.SIGCONT)
    r, _, _ = select.select([master], [], [], 0.05)
    if master in r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
        except OSError:
            break
    if stopped and p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
print(f"STOPPED={stopped} RESUMED={b'RESUMED_OK' in out}")
sys.exit(rc)`,
          clientBin,
          process.execPath,
          suspSock,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [suspOut, suspExit] = await Promise.all([new Response(ptySusp.stdout).text(), ptySusp.exited])
      expect(suspExit).toBe(0)
      expect(sawResume).toBe(true)
      expect(resizesAfterSuspend).toBeGreaterThanOrEqual(1)
      expect(suspOut).toContain("STOPPED=True")
      expect(suspOut).toContain("RESUMED=True")
    } finally {
      suspServer.stop(true)
    }

    // 9. Long MI_HOME (>= 100-byte socket path) hashes `<absHome>/data` with SHA-256 -> `/tmp/mi-<uid>/ui-<hex16>.sock`.
    const uid = process.getuid?.()
    if (uid !== undefined) {
      const longHome = path.join(dir, "h".repeat(95))
      const dataDir = path.join(longHome, "data")
      const hex16 = new Bun.CryptoHasher("sha256").update(dataDir).digest("hex").slice(0, 16)
      const tmpSockDir = `/tmp/mi-${uid}`
      const hashedSock = `${tmpSockDir}/ui-${hex16}.sock`
      Bun.spawnSync(["mkdir", "-p", tmpSockDir])
      rmSync(hashedSock, { force: true })
      let connectedHashed = false
      const hashServer = Bun.listen<FrameDecoder>({
        unix: hashedSock,
        socket: {
          open(socket) {
            socket.data = new FrameDecoder()
          },
          data(socket, chunk) {
            for (const frame of socket.data.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))) {
              if (frame.type === FRAME_HELLO) {
                connectedHashed = true
                socket.write(encodeJsonFrame(FRAME_EXIT, { code: 0, stdout: "HASHED_SOCK_OK\n" }))
                socket.end()
              }
            }
          },
        },
      })
      try {
        const ptyHash = Bun.spawn(
          [
            "python3",
            "-c",
            `import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environ)
env.pop("MI_UI_SOCK", None)
env["MI_RUNTIME"] = sys.argv[2]
env["MI_HOME"] = sys.argv[3]
p = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
out = bytearray()
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if master in r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
        except OSError:
            break
    elif p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
sys.stdout.buffer.write(out)
sys.exit(rc)`,
            clientBin,
            process.execPath,
            longHome,
          ],
          { stdout: "pipe", stderr: "pipe" },
        )
        const [hashOut, hashExit] = await Promise.all([new Response(ptyHash.stdout).text(), ptyHash.exited])
        expect(hashExit).toBe(0)
        expect(connectedHashed).toBe(true)
        expect(hashOut).toContain("HASHED_SOCK_OK")
      } finally {
        hashServer.stop(true)
        rmSync(hashedSock, { force: true })
      }
    }
  }, 30_000)

  test("non-blocking FRAME_EXEC wait loop (signal forwarding, socket drain + stdout buffering, mid-exec FRAME_EXIT) and handshake timeout fallback", async () => {
    const dir = tempDir()
    const clientBin = compileClient(dir)

    // 1. While FRAME_EXEC child is open:
    //    (a) SIGUSR2 is forwarded to daemon immediately (before FRAME_EXEC_DONE);
    //    (b) >256 KiB FRAME_DATA sent by daemon drains off the socket while child is open
    //        and is NOT written to stdout until AFTER the child exits.
    const execDrainSock = path.join(dir, "exec-drain.sock")
    const largeChunk = "Z".repeat(300_000)
    const signalsDuringExec: string[] = []
    let execDoneReceived = false
    let dataFlushedBeforeExecDone = false
    const execDrainServer = Bun.listen<{ decoder: FrameDecoder; writer: SocketFrameWriter }>({
      unix: execDrainSock,
      socket: {
        open(socket) {
          socket.data = { decoder: new FrameDecoder(), writer: new SocketFrameWriter(socket) }
        },
        drain(socket) {
          socket.data.writer.drain()
        },
        data(socket, chunk) {
          const { decoder, writer } = socket.data
          for (const frame of decoder.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))) {
            if (frame.type === FRAME_HELLO) {
              writer.enqueue(encodeFrame(FRAME_READY))
              writer.enqueue(
                encodeJsonFrame(FRAME_EXEC, {
                  id: 101,
                  cwd: dir,
                  argv: [
                    "python3",
                    "-c",
                    "import time; print('EDITOR_STARTED', flush=True); time.sleep(0.4); print('EDITOR_DONE', flush=True)",
                  ],
                }),
              )
            } else if (frame.type === FRAME_SIGNAL) {
              const sig = Buffer.from(frame.payload).toString("utf8")
              if (!execDoneReceived) {
                signalsDuringExec.push(sig)
                if (sig === "SIGUSR2") {
                  writer.enqueue(encodeFrame(FRAME_DATA, largeChunk))
                  writer.enqueue(encodeFrame(FRAME_DATA, "BUFFERED_AFTER_EDITOR"), () => {
                    if (!execDoneReceived) dataFlushedBeforeExecDone = true
                  })
                }
              }
            } else if (frame.type === FRAME_EXEC_DONE) {
              execDoneReceived = true
              writer.enqueue(encodeJsonFrame(FRAME_EXIT, { code: 0, stdout: "DRAIN_EXEC_OK\n" }))
              writer.end()
            }
          }
        },
      },
    })
    try {
      const ptyDrain = Bun.spawn(
        [
          "python3",
          "-c",
          `import os, pty, select, signal, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environ)
env["MI_RUNTIME"] = sys.argv[2]
env["MI_UI_SOCK"] = sys.argv[3]
p = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
out = bytearray()
sent_sig = False
deadline = time.monotonic() + 10.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.05)
    if master in r:
        try:
            chunk = os.read(master, 8192)
            if not chunk: break
            out.extend(chunk)
            if not sent_sig and b"EDITOR_STARTED" in out:
                os.kill(p.pid, signal.SIGUSR2)
                sent_sig = True
        except OSError:
            break
    elif p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
done_idx = out.find(b"EDITOR_DONE")
buf_idx = out.find(b"BUFFERED_AFTER_EDITOR")
print(f"COUNT_Z={out.count(ord('Z'))} DONE_IDX={done_idx} BUF_IDX={buf_idx} ORDERED={0 <= done_idx < buf_idx} EXIT={b'DRAIN_EXEC_OK' in out}")
sys.exit(rc)`,
          clientBin,
          process.execPath,
          execDrainSock,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [drainOut, drainExit] = await Promise.all([new Response(ptyDrain.stdout).text(), ptyDrain.exited])
      expect(drainExit).toBe(0)
      expect(signalsDuringExec).toContain("SIGUSR2")
      expect(dataFlushedBeforeExecDone).toBe(true)
      expect(drainOut).toContain(`COUNT_Z=${largeChunk.length}`)
      expect(drainOut).toContain("ORDERED=True")
      expect(drainOut).toContain("EXIT=True")
    } finally {
      execDrainServer.stop(true)
    }

    // 2. SIGTERM during FRAME_EXEC forwards to daemon, and FRAME_EXIT arriving while child is open
    //    terminates the child and exits cleanly immediately.
    const execExitSock = path.join(dir, "exec-exit.sock")
    let termForwardedDuringExec = false
    const execExitServer = Bun.listen<FrameDecoder>({
      unix: execExitSock,
      socket: {
        open(socket) {
          socket.data = new FrameDecoder()
        },
        data(socket, chunk) {
          for (const frame of socket.data.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))) {
            if (frame.type === FRAME_HELLO) {
              socket.write(encodeFrame(FRAME_READY))
              socket.write(
                encodeJsonFrame(FRAME_EXEC, {
                  id: 102,
                  cwd: dir,
                  argv: [
                    "python3",
                    "-c",
                    "import time; print('LONG_EDITOR_START', flush=True); time.sleep(30)",
                  ],
                }),
              )
            } else if (frame.type === FRAME_SIGNAL) {
              const sig = Buffer.from(frame.payload).toString("utf8")
              if (sig === "SIGTERM") {
                termForwardedDuringExec = true
                socket.write(encodeJsonFrame(FRAME_EXIT, { code: 0, stdout: "MID_EXEC_EXIT_OK\n" }))
                socket.end()
              }
            }
          }
        },
      },
    })
    try {
      const midStart = performance.now()
      const ptyMidExit = Bun.spawn(
        [
          "python3",
          "-c",
          `import os, pty, select, signal, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environ)
env["MI_RUNTIME"] = sys.argv[2]
env["MI_UI_SOCK"] = sys.argv[3]
p = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
out = bytearray()
sent_term = False
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.05)
    if master in r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
            if not sent_term and b"LONG_EDITOR_START" in out:
                os.kill(p.pid, signal.SIGTERM)
                sent_term = True
        except OSError:
            break
    elif p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
sys.stdout.buffer.write(out)
sys.exit(rc)`,
          clientBin,
          process.execPath,
          execExitSock,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [midOut, midExit] = await Promise.all([new Response(ptyMidExit.stdout).text(), ptyMidExit.exited])
      expect(midExit).toBe(0)
      expect(termForwardedDuringExec).toBe(true)
      expect(midOut).toContain("MID_EXEC_EXIT_OK")
      expect(performance.now() - midStart).toBeLessThan(3000)
    } finally {
      execExitServer.stop(true)
    }

    // 3. Wedged daemon that accepts connections and never answers FRAME_HELLO times out (~5s)
    //    in readExactBlocking and falls back cleanly to standalone MI_RUNTIME in a single attempt.
    const wedgedSock = path.join(dir, "wedged.sock")
    let wedgedConnections = 0
    const wedgedServer = Bun.listen({
      unix: wedgedSock,
      socket: {
        open() {
          wedgedConnections++
        },
        data() {
          // Intentionally never respond to simulate a wedged daemon.
        },
      },
    })
    try {
      const wedgedStart = performance.now()
      const ptyWedged = Bun.spawn(
        [
          "python3",
          "-c",
          `import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environ)
env["MI_RUNTIME"] = sys.argv[2]
env["MI_UI_SOCK"] = sys.argv[3]
p = subprocess.Popen([sys.argv[1], "-e", "console.log('WEDGED_FALLBACK_OK')"], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
out = bytearray()
deadline = time.monotonic() + 12.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if master in r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
        except OSError:
            break
    elif p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
sys.stdout.buffer.write(out)
sys.exit(rc)`,
          clientBin,
          process.execPath,
          wedgedSock,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [wedgedOut, wedgedExit] = await Promise.all([new Response(ptyWedged.stdout).text(), ptyWedged.exited])
      const elapsed = performance.now() - wedgedStart
      expect(wedgedExit).toBe(0)
      expect(wedgedOut).toContain("WEDGED_FALLBACK_OK")
      expect(wedgedConnections).toBe(1)
      expect(elapsed).toBeGreaterThanOrEqual(4500)
      expect(elapsed).toBeLessThan(8500)
    } finally {
      wedgedServer.stop(true)
    }
  }, 30_000)

  test("passes `instructions` and `skills` subcommands through directly in interactive TTY without contacting UI daemon", async () => {
    const dir = tempDir()
    const clientBin = compileClient(dir)
    const cliEntry = path.resolve(import.meta.dir, "../src/main.ts")
    const sockPath = path.join(dir, "unused-ui.sock")
    const miHome = path.join(dir, "mi-home")
    const fakeHome = path.join(dir, "home")
    mkdirSync(fakeHome, { recursive: true })
    let daemonContacted = false

    const server = Bun.listen({
      unix: sockPath,
      socket: {
        open(socket) {
          daemonContacted = true
          socket.end()
        },
        data() {},
      },
    })

    const runInPty = async (subcommand: string) => {
      const ptyProc = Bun.spawn(
        [
          "python3",
          "-c",
          `import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
env = dict(os.environ)
env["MI_RUNTIME"] = sys.argv[2]
env["MI_RUNTIME_ENTRY"] = sys.argv[3]
env["MI_UI_SOCK"] = sys.argv[4]
env["MI_HOME"] = sys.argv[5]
env["HOME"] = sys.argv[6]
p = subprocess.Popen([sys.argv[1], sys.argv[7], "status"], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
out = bytearray()
deadline = time.monotonic() + 5.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if master in r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
        except OSError:
            break
    if p.poll() is not None:
        break
rc = p.wait(timeout=2)
os.close(master)
sys.stdout.buffer.write(out)
sys.exit(rc)`,
          clientBin,
          process.execPath,
          cliEntry,
          sockPath,
          miHome,
          fakeHome,
          subcommand,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [out, exitCode] = await Promise.all([new Response(ptyProc.stdout).text(), ptyProc.exited])
      return { out, exitCode }
    }

    try {
      const instructions = await runInPty("instructions")
      expect(instructions.exitCode).toBe(0)
      expect(daemonContacted).toBe(false)
      expect(instructions.out).toContain(`Source: ${path.join(miHome, "config", "AGENTS.md")} (missing)`)

      const skills = await runInPty("skills")
      expect(skills.exitCode).toBe(0)
      expect(daemonContacted).toBe(false)
      expect(skills.out).toContain("Source: ~/.agents/skills")
    } finally {
      server.stop(true)
    }
  }, 30_000)
})
