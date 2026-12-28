import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import os from "node:os"
import path from "node:path"
import type { HostEvent } from "@mi-code/core"
import { readRuntime } from "@mi-code/core/host"
import { isolatedSubprocessEnv, waitUntil } from "../../core/test/fixture"
import {
  SharedHostMultiplexer,
  acquireStartupLock,
  ensureSocketDir,
  refreshDisplayEnv,
  uiLockFile,
  uiRuntimeFile,
  type SharedHostBackend,
} from "../src/ui-daemon"
import {
  encodeFrame,
  encodeJsonFrame,
  FRAME_DATA,
  FRAME_EXEC,
  FRAME_FALLBACK,
  FRAME_HELLO,
  FRAME_RESUME,
  FRAME_SUSPEND,
  FrameDecoder,
  SocketFrameWriter,
  UI_PROTOCOL,
  resolveUiSocketPath,
  runtimeStatId,
  type ExecPayload,
  type FallbackPayload,
  type HelloPayload,
} from "../src/ui-protocol"

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) {
    const runtime = readRuntime(path.join(dir, "data"))
    if (runtime) {
      try {
        process.kill(runtime.pid, "SIGTERM")
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(prefix = "mi-ui-daemon-test-") {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  temps.push(dir)
  return dir
}

describe("resolveUiSocketPath", () => {
  test("prefers MI_UI_SOCK over all other environment variables", () => {
    expect(
      resolveUiSocketPath(
        "/home/user/.local/share/mi",
        { MI_UI_SOCK: "/custom/override.sock", MI_HOME: "/custom/home", XDG_RUNTIME_DIR: "/run/user/1000" },
        1000,
      ),
    ).toBe("/custom/override.sock")
  })

  test("uses dataDir/ui.sock when MI_HOME is set and path is under 100 bytes", () => {
    expect(resolveUiSocketPath("/tmp/mi-test/data", { MI_HOME: "/tmp/mi-test" }, 1000)).toBe("/tmp/mi-test/data/ui.sock")
  })

  test("hashes dataDir into /tmp/mi-<uid>/ui-<hash16>.sock when MI_HOME socket path reaches 100+ bytes", () => {
    const longDataDir = `/home/user/${"nested/".repeat(16)}data`
    expect(Buffer.byteLength(path.join(longDataDir, "ui.sock"))).toBeGreaterThanOrEqual(100)
    const expectedHash = createHash("sha256").update(longDataDir).digest("hex").slice(0, 16)
    const resolved = resolveUiSocketPath(longDataDir, { MI_HOME: longDataDir }, 1042)
    expect(resolved).toBe(`/tmp/mi-1042/ui-${expectedHash}.sock`)
    expect(Buffer.byteLength(resolved)).toBeLessThan(100)
  })

  test("uses XDG_RUNTIME_DIR/mi/ui.sock when absolute and under 100 bytes, stripping trailing slashes", () => {
    expect(resolveUiSocketPath("/ignored", { XDG_RUNTIME_DIR: "/run/user/1000///" }, 1000)).toBe("/run/user/1000/mi/ui.sock")
  })

  test("falls back to /tmp/mi-<uid>/ui.sock when XDG_RUNTIME_DIR is missing, relative, or too long", () => {
    expect(resolveUiSocketPath("/ignored", {}, 501)).toBe("/tmp/mi-501/ui.sock")
    expect(resolveUiSocketPath("/ignored", { XDG_RUNTIME_DIR: "relative/run" }, 501)).toBe("/tmp/mi-501/ui.sock")
    expect(resolveUiSocketPath("/ignored", { XDG_RUNTIME_DIR: `/${"x".repeat(95)}` }, 501)).toBe("/tmp/mi-501/ui.sock")
  })
})

describe("ui-protocol additions", () => {
  test("FRAME_SUSPEND/FRAME_RESUME constants and HelloPayload.runtimeStat / ExecPayload.argv round-trip", () => {
    expect(FRAME_SUSPEND).toBe(0x0a)
    expect(FRAME_RESUME).toBe(0x0b)

    const hello: HelloPayload = {
      protocol: UI_PROTOCOL,
      runtimePath: "/usr/local/bin/mi-runtime",
      runtimeStat: "12345:67890:1700000000",
      cwd: "/tmp",
      argv: ["mi"],
      env: {},
      cols: 80,
      rows: 24,
    }
    const exec: ExecPayload = {
      id: 7,
      command: "nvim '/tmp/a.md'",
      argv: ["nvim", "/tmp/a.md"],
      cwd: "/tmp",
    }

    const dec = new FrameDecoder()
    const frames = [
      ...dec.push(encodeJsonFrame(FRAME_HELLO, hello)),
      ...dec.push(encodeJsonFrame(FRAME_EXEC, exec)),
      ...dec.push(encodeFrame(FRAME_SUSPEND)),
      ...dec.push(encodeFrame(FRAME_RESUME)),
    ]
    expect(frames.map((f) => f.type)).toEqual([FRAME_HELLO, FRAME_EXEC, FRAME_SUSPEND, FRAME_RESUME])
    expect(JSON.parse(Buffer.from(frames[0]!.payload).toString("utf8"))).toEqual(hello)
    expect(JSON.parse(Buffer.from(frames[1]!.payload).toString("utf8"))).toEqual(exec)
  })

  test("runtimeStatId returns bigint ino:size:mtimeSec matching statSync({ bigint: true }) and undefined on missing paths", () => {
    const dir = tempDir()
    const file = path.join(dir, "bin")
    writeFileSync(file, "abc")
    const st1 = statSync(file, { bigint: true })
    const first = runtimeStatId(file)
    expect(first).toBe(`${st1.ino}:${st1.size}:${st1.mtimeNs / 1_000_000_000n}`)
    expect(first).toMatch(/^\d+:3:\d+$/)

    writeFileSync(file, "abcdef")
    const st2 = statSync(file, { bigint: true })
    const second = runtimeStatId(file)
    expect(second).toBe(`${st2.ino}:${st2.size}:${st2.mtimeNs / 1_000_000_000n}`)
    expect(second).toMatch(/^\d+:6:\d+$/)
    expect(second).not.toBe(first)

    expect(runtimeStatId(path.join(dir, "does-not-exist"))).toBeUndefined()
  })
})

describe("ui-daemon socket directory, lockfile isolation, and display env", () => {
  test("uiLockFile isolates startup locks per socketPath", () => {
    const dir = tempDir()
    const sockA = path.join(dir, "a.sock")
    const sockB = path.join(dir, "b.sock")
    const lockA = uiLockFile(sockA)
    const lockB = uiLockFile(sockB)

    expect(lockA).toBe(`${sockA}.launching`)
    expect(lockB).toBe(`${sockB}.launching`)
    expect(lockA).not.toBe(lockB)

    // Simulate another live process holding sockA's lock; sockB must still acquire its own lock.
    writeFileSync(lockA, String(process.ppid))
    expect(acquireStartupLock(lockA)).toBeUndefined()

    const unlockB = acquireStartupLock(lockB)
    expect(unlockB).toBeDefined()
    expect(existsSync(lockB)).toBe(true)
    unlockB?.()
    expect(existsSync(lockB)).toBe(false)
    expect(existsSync(lockA)).toBe(true)
  })

  test("ensureSocketDir creates 0o700 private parent directory and rejects directories owned by another uid", () => {
    const dir = tempDir()
    const nestedSock = path.join(dir, "nested", "ui.sock")
    ensureSocketDir(nestedSock)
    const st = statSync(path.dirname(nestedSock))
    expect(st.mode & 0o777).toBe(0o700)

    const wrongUid = (process.getuid?.() ?? 0) + 1
    expect(() => ensureSocketDir(nestedSock, wrongUid)).toThrow(/owned by uid/)

    // Sockets directly inside /tmp skip ownership rejection and do not chmod /tmp.
    expect(() => ensureSocketDir(path.join("/tmp", "mi-test-ignored.sock"), wrongUid)).not.toThrow()
  })

  test("refreshDisplayEnv copies missing or stale display env from local windows and ignores remote windows", () => {
    const runtimeDir = tempDir()
    const liveWayland = "wayland-live"
    writeFileSync(path.join(runtimeDir, liveWayland), "")

    // 1. Daemon started from SSH (no display vars) receives local Wayland+X11 window.
    const target: Record<string, string | undefined> = {}
    refreshDisplayEnv(
      { WAYLAND_DISPLAY: liveWayland, DISPLAY: ":0", XDG_RUNTIME_DIR: runtimeDir },
      target,
    )
    expect(target).toEqual({
      XDG_RUNTIME_DIR: runtimeDir,
      WAYLAND_DISPLAY: liveWayland,
      DISPLAY: ":0",
    })

    // 2. Existing live Wayland socket is preserved; stale Wayland socket is replaced.
    refreshDisplayEnv(
      { WAYLAND_DISPLAY: "wayland-other", DISPLAY: ":1", XDG_RUNTIME_DIR: runtimeDir },
      target,
    )
    expect(target.WAYLAND_DISPLAY).toBe(liveWayland)
    expect(target.DISPLAY).toBe(":0")

    rmSync(path.join(runtimeDir, liveWayland))
    refreshDisplayEnv(
      { WAYLAND_DISPLAY: "wayland-new", DISPLAY: ":1", XDG_RUNTIME_DIR: runtimeDir },
      target,
    )
    expect(target.WAYLAND_DISPLAY).toBe("wayland-new")
    expect(target.DISPLAY).toBe(":0")

    // 3. Remote windows (e.g. SSH X11 forwarding) never overwrite daemon display env.
    const sshTarget: Record<string, string | undefined> = {}
    refreshDisplayEnv(
      { SSH_CONNECTION: "1.2.3.4 5555 5.6.7.8 22", DISPLAY: "localhost:10.0", WAYLAND_DISPLAY: liveWayland },
      sshTarget,
    )
    expect(sshTarget).toEqual({})
  })
})

describe("SocketFrameWriter overflow cap", () => {
  test("closes writer, ends socket, and invokes onOverflow when queued bytes exceed maxPendingBytes", () => {
    let ended = 0
    let overflows = 0
    let allowWrite = false
    const writer = new SocketFrameWriter(
      {
        write(data) {
          return allowWrite ? data.byteLength : 0
        },
        end() {
          ended++
        },
      },
      {
        maxPendingBytes: 24,
        onOverflow: () => {
          overflows++
        },
      },
    )

    const flushed: string[] = []
    // Frame 1: 5-byte header + 10-byte body = 15 bytes (fits within 24-byte cap).
    writer.enqueue(encodeFrame(FRAME_DATA, "0123456789"), () => flushed.push("f1"))
    expect(writer.pendingFrames).toBe(1)
    expect(writer.pendingBytes).toBe(15)
    expect(overflows).toBe(0)
    expect(ended).toBe(0)

    // Frame 2: 5 + 10 = 15 bytes -> 15 + 15 = 30 > 24 -> overflow!
    writer.enqueue(encodeFrame(FRAME_DATA, "abcdefghij"), () => flushed.push("f2"))
    expect(overflows).toBe(1)
    expect(ended).toBe(1)
    expect(writer.pendingFrames).toBe(0)
    expect(writer.pendingBytes).toBe(0)
    expect(flushed).toEqual(["f1", "f2"])

    // Subsequent enqueues after overflow are dropped cleanly without firing onOverflow again.
    writer.enqueue(encodeFrame(FRAME_DATA, "more"), () => flushed.push("f3"))
    expect(overflows).toBe(1)
    expect(flushed).toEqual(["f1", "f2", "f3"])
  })

  test("tracks pendingBytes accurately across partial writes and drains", () => {
    let budget = 4
    let overflows = 0
    const writer = new SocketFrameWriter(
      {
        write(data) {
          const take = Math.min(budget, data.byteLength)
          budget -= take
          return take
        },
        end() {},
      },
      {
        maxPendingBytes: 16,
        onOverflow: () => {
          overflows++
        },
      },
    )

    // 5 + 10 = 15 bytes; direct write accepts 4, leaving 11 bytes queued.
    writer.enqueue(encodeFrame(FRAME_DATA, "0123456789"))
    expect(writer.pendingBytes).toBe(11)

    // Drain 6 bytes -> 5 bytes remain queued.
    budget = 6
    writer.drain()
    expect(writer.pendingBytes).toBe(5)

    // Enqueue another 11 bytes (5 + 6) -> total 16 <= 16, should NOT overflow.
    writer.enqueue(encodeFrame(FRAME_DATA, "abcdef"))
    expect(writer.pendingBytes).toBe(16)
    expect(overflows).toBe(0)

    // Drain everything.
    budget = 100
    writer.drain()
    expect(writer.pendingBytes).toBe(0)
    expect(writer.pendingFrames).toBe(0)
  })
})

describe("SharedHostMultiplexer", () => {
  function createFakeBackend() {
    const watchCalls: Array<ReadonlyArray<string>> = []
    const eventListeners = new Set<(events: ReadonlyArray<HostEvent>) => void>()
    let closed = false
    const backend: SharedHostBackend = {
      call: (async () => null) as SharedHostBackend["call"],
      onEvents(listener) {
        eventListeners.add(listener)
        return () => eventListeners.delete(listener)
      },
      onReconnect() {
        return () => false
      },
      watch(sessions) {
        watchCalls.push([...sessions])
      },
      close() {
        closed = true
      },
    }
    return {
      backend,
      watchCalls,
      emit(events: ReadonlyArray<HostEvent>) {
        for (const listener of [...eventListeners]) listener(events)
      },
      get listenerCount() {
        return eventListeners.size
      },
      get closed() {
        return closed
      },
    }
  }

  test("forwards the initial empty watch([]) to disable legacy unfiltered streaming and deduplicates repeats", () => {
    const fake = createFakeBackend()
    const mux = new SharedHostMultiplexer(fake.backend)

    const w1 = mux.createWindowConnection()
    const w2 = mux.createWindowConnection()

    // First empty watch must actually reach `shared.watch([])` (lastSent starts undefined, not "").
    w1.connection.watch?.([])
    expect(fake.watchCalls).toEqual([[]])

    // Second empty watch produces the same union and is deduplicated.
    w2.connection.watch?.([])
    expect(fake.watchCalls).toEqual([[]])

    // Watching sessions computes sorted union across windows.
    w1.connection.watch?.(["s2", "s1"])
    expect(fake.watchCalls).toEqual([[], ["s1", "s2"]])

    w2.connection.watch?.(["s2", "s3"])
    expect(fake.watchCalls).toEqual([[], ["s1", "s2"], ["s1", "s2", "s3"]])

    // Disposing w1 drops s1 while keeping s2 and s3 watched.
    w1.dispose()
    expect(fake.watchCalls).toEqual([[], ["s1", "s2"], ["s1", "s2", "s3"], ["s2", "s3"]])

    w2.dispose()
    expect(fake.watchCalls).toEqual([[], ["s1", "s2"], ["s1", "s2", "s3"], ["s2", "s3"], []])

    mux.close()
    expect(fake.closed).toBe(true)
    expect(fake.listenerCount).toBe(0)
  })

  test("routes transcript events only to watching scopes and broadcasts lifecycle events in exact order", () => {
    const fake = createFakeBackend()
    const mux = new SharedHostMultiplexer(fake.backend)
    // Only a single listener is attached to the shared HostClient regardless of window count.
    expect(fake.listenerCount).toBe(1)

    const w1 = mux.createWindowConnection()
    const w2 = mux.createWindowConnection()
    const wIdle = mux.createWindowConnection()

    const got1: HostEvent[][] = []
    const got2: HostEvent[][] = []
    const gotIdle: HostEvent[][] = []
    w1.connection.onEvents((batch) => got1.push([...batch]))
    w2.connection.onEvents((batch) => got2.push([...batch]))
    wIdle.connection.onEvents((batch) => gotIdle.push([...batch]))

    w1.connection.watch?.(["s1"])
    w2.connection.watch?.(["s2"])
    wIdle.connection.watch?.([])
    expect(fake.listenerCount).toBe(1)

    // 1. Pure transcript batch: idle window is never invoked; each active window only sees its session.
    const t1: HostEvent = { type: "session.text.delta", data: { sessionID: "s1", delta: "hello" } }
    const t2: HostEvent = { type: "session.text.delta", data: { sessionID: "s2", delta: "world" } }
    const t3: HostEvent = { type: "session.text.delta", data: { sessionID: "s1", delta: "!" } }
    fake.emit([t1, t2, t3])

    expect(got1).toEqual([[t1, t3]])
    expect(got2).toEqual([[t2]])
    expect(gotIdle).toEqual([])

    got1.length = 0
    got2.length = 0
    gotIdle.length = 0

    // 2. Mixed batch: lifecycle events (including session.deleted) go to every scope in exact relative order.
    const started: HostEvent = { type: "session.execution.started", data: { sessionID: "s1" } }
    const delta1: HostEvent = { type: "session.text.delta", data: { sessionID: "s1", delta: "a" } }
    const delta2: HostEvent = { type: "session.text.delta", data: { sessionID: "s2", delta: "b" } }
    const deleted: HostEvent = { type: "session.deleted", data: { sessionID: "s1" } }
    const delta1After: HostEvent = { type: "session.text.delta", data: { sessionID: "s1", delta: "c" } }
    fake.emit([started, delta1, delta2, deleted, delta1After])

    expect(got1).toEqual([[started, delta1, deleted, delta1After]])
    expect(got2).toEqual([[started, delta2, deleted]])
    expect(gotIdle).toEqual([[started, deleted]])

    // 3. Disposing w1 stops delivering events to it.
    got1.length = 0
    w1.dispose()
    fake.emit([deleted])
    expect(got1).toEqual([])
    expect(got2).toHaveLength(2)

    mux.close()
  })
})

describe("ui-daemon upgrade handoff", () => {
  test("steps aside from ui.sock on binary mismatch while existing windows stay open, then exits without removing the replacement socket", async () => {
    const dir = tempDir("mi-ui-drain-")
    const sockPath = path.join(dir, "ui.sock")
    const runtimeFile = uiRuntimeFile(path.join(dir, "data"))
    const daemonModule = path.join(import.meta.dir, "../src/ui-daemon.ts")
    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { runUiDaemon } from ${JSON.stringify(daemonModule)}; await runUiDaemon({ socketPath: ${JSON.stringify(sockPath)}, runtimePath: "/fake/0.2.0/mi-runtime", idleMs: 60000 });`,
      ],
      { env: isolatedSubprocessEnv(dir), stdout: "ignore", stderr: "pipe" },
    )
    let replacement: ReturnType<typeof Bun.listen> | undefined

    try {
      await waitUntil(() => existsSync(sockPath) && existsSync(runtimeFile), { timeoutMs: 10_000 })

      // Window 1 stays connected to the 0.2.0 daemon (before handshake timeout) so windows.size > 1.
      const w1 = createConnection({ path: sockPath })
      await new Promise<void>((resolve, reject) => {
        w1.once("connect", () => resolve())
        w1.once("error", reject)
      })

      // Window 2 connects with a newer runtimePath, triggering drain + step-aside.
      const w2 = createConnection({ path: sockPath })
      await new Promise<void>((resolve, reject) => {
        w2.once("connect", () => resolve())
        w2.once("error", reject)
      })
      const decoder = new FrameDecoder()
      const fallback = await new Promise<FallbackPayload>((resolve, reject) => {
        w2.on("data", (chunk) => {
          const bytes = typeof chunk === "string" ? Buffer.from(chunk) : new Uint8Array(chunk)
          for (const frame of decoder.push(bytes)) {
            if (frame.type === FRAME_FALLBACK) {
              resolve(JSON.parse(Buffer.from(frame.payload).toString("utf8")) as FallbackPayload)
            }
          }
        })
        w2.once("error", reject)
        w2.write(
          encodeJsonFrame(FRAME_HELLO, {
            protocol: UI_PROTOCOL,
            runtimePath: "/fake/0.2.1/mi-runtime",
            cwd: dir,
            argv: ["mi"],
            env: {},
            cols: 80,
            rows: 24,
          } satisfies HelloPayload),
        )
      })
      w2.destroy()

      // Old daemon must ask the upgraded client to respawn and immediately release ui.sock / ui.json.
      expect(fallback).toEqual({ reason: "build-mismatch", respawn: true })
      await waitUntil(() => !existsSync(sockPath) && !existsSync(runtimeFile), { timeoutMs: 3_000 })

      // A replacement 0.2.1 daemon binds ui.sock while window 1 is still alive on the old daemon.
      replacement = Bun.listen({
        unix: sockPath,
        socket: { data() {} },
      })
      writeFileSync(runtimeFile, JSON.stringify({ protocol: UI_PROTOCOL, build: "0.2.1", pid: process.pid, socket: sockPath, runtimePath: "/fake/0.2.1/mi-runtime" }))

      // Closing the last old window lets the drained daemon exit cleanly without unlinking the new socket.
      w1.destroy()
      const exitCode = await proc.exited
      expect({ exitCode, replacementSocketKept: existsSync(sockPath), replacementRuntimeKept: existsSync(runtimeFile) }).toEqual({
        exitCode: 0,
        replacementSocketKept: true,
        replacementRuntimeKept: true,
      })
    } finally {
      replacement?.stop(true)
      try {
        proc.kill("SIGKILL")
      } catch {}
    }
  }, 20_000)
})
