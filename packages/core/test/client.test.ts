// Windows and the shared host: launching it, sharing it, a stale runtime file, and a host that died.
import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { HostClient } from "../src/client"
import type { Dirs } from "../src/dirs"
import { readRuntime, teardownHost } from "../src/host"
import { Store } from "../src/store"
import { isolatedSubprocessEnv, waitUntil } from "./fixture"

const roots: string[] = []
const clients: HostClient[] = []

afterEach(() => {
  for (const client of clients.splice(0)) client.close()
  for (const root of roots.splice(0)) {
    const runtime = readRuntime(path.join(root, "data"))
    if (runtime) process.kill(runtime.pid, "SIGTERM")
    rmSync(root, { recursive: true, force: true })
  }
})

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "mi-client-"))
  roots.push(root)
  const dirs: Dirs = { data: path.join(root, "data"), config: path.join(root, "config"), state: path.join(root, "state"), cache: path.join(root, "cache") }
  const client = () => {
    const created = new HostClient({
      dirs,
      build: "test",
      // MI_HOME keeps the host's own directories in the test's root.
      command: { command: process.execPath, args: [path.join(import.meta.dir, "../src/host.ts")], env: isolatedSubprocessEnv(root) },
    })
    clients.push(created)
    return created
  }
  return { dirs, client }
}

test("the first window launches the host and the next one shares it", async () => {
  const { dirs, client } = setup()
  const a = client()
  const b = client()
  const first = await a.call("host.info")
  const second = await b.call("host.info")
  expect(first.pid).toBe(second.pid)
  expect(readRuntime(dirs.data)?.pid).toBe(first.pid)
}, 30_000)

test("a runtime file whose host is gone (its pid now another process's) is replaced", async () => {
  const { dirs, client } = setup()
  mkdirSync(dirs.data, { recursive: true })
  writeFileSync(path.join(dirs.data, "host.json"), JSON.stringify({ protocol: 1, build: "test", pid: process.pid, port: 1, token: "x" }))
  const info = await client().call("host.info")
  expect(info.pid).not.toBe(process.pid)
}, 30_000)

test("a window reconnects to a new host when its host dies", async () => {
  const { client } = setup()
  const window = client()
  let reconnected = 0
  window.onReconnect(() => reconnected++)
  const first = await window.call("host.info")
  process.kill(first.pid, "SIGKILL")
  await waitUntil(() => reconnected === 1, { timeoutMs: 10_000 })
  const second = await window.call("host.info")
  expect(second.pid).not.toBe(first.pid)
  expect(reconnected).toBe(1)
}, 30_000)

test("restarting an idle host stops it, and the window reconnects to a new one", async () => {
  const { client } = setup()
  const window = client()
  let reconnected = 0
  window.onReconnect(() => reconnected++)
  const first = await window.call("host.info")
  expect(await window.call("host.restart")).toEqual({ restarting: true })
  await waitUntil(() => reconnected === 1, { timeoutMs: 10_000 })
  const second = await window.call("host.info")
  expect(second.pid).not.toBe(first.pid)
  expect(reconnected).toBe(1)
}, 30_000)

test("a stale empty host.launching lock file does not deadlock launch", async () => {
  const { dirs, client } = setup()
  mkdirSync(dirs.data, { recursive: true })
  const lockFile = path.join(dirs.data, "host.launching")
  writeFileSync(lockFile, "")
  const stale = new Date(Date.now() - 5_000)
  utimesSync(lockFile, stale, stale)
  const info = await client().call("host.info")
  expect(info.pid).toBeGreaterThan(0)
}, 30_000)

test("launches the host in the user's home directory rather than the caller's cwd", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mi-client-cwd-"))
  roots.push(root)
  const callerDir = path.join(root, "repo")
  mkdirSync(callerDir, { recursive: true })
  const cwdFile = path.join(root, "host.cwd")
  const dirs: Dirs = { data: path.join(root, "data"), config: path.join(root, "config"), state: path.join(root, "state"), cache: path.join(root, "cache") }
  const hostEntry = path.join(import.meta.dir, "../src/host.ts")
  const created = new HostClient({
    dirs,
    build: "test",
    command: {
      command: process.execPath,
      args: [
        "-e",
        `import { writeFileSync } from "node:fs"; writeFileSync(process.env.MI_TEST_CWD_FILE!, process.cwd()); const { runHost } = await import(${JSON.stringify(hostEntry)}); await runHost({ build: process.env.MI_BUILD ?? "dev" })`,
      ],
      env: isolatedSubprocessEnv(root, { MI_TEST_CWD_FILE: cwdFile }),
    },
  })
  clients.push(created)

  const previousCwd = process.cwd()
  process.chdir(callerDir)
  try {
    const info = await created.call("host.info")
    expect(info.pid).toBeGreaterThan(0)
  } finally {
    process.chdir(previousCwd)
  }
  expect(realpathSync(readFileSync(cwdFile, "utf8"))).toBe(realpathSync(os.homedir()))
  expect(realpathSync(readFileSync(cwdFile, "utf8"))).not.toBe(realpathSync(callerDir))
}, 30_000)

test("Store waits on busy_timeout before enabling WAL instead of throwing SQLITE_BUSY", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mi-store-wal-"))
  roots.push(root)
  const dbFile = path.join(root, "mi.db")

  // Initialize the database and hold a brief exclusive write lock in a second process while `new Store(dbFile)` opens it.
  const initial = new Store(dbFile)
  initial.close()

  const lockReady = path.join(root, "locked")
  const holder = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { Database } from "bun:sqlite"; import { writeFileSync } from "node:fs"; const db = new Database(${JSON.stringify(dbFile)}); db.run("BEGIN EXCLUSIVE"); writeFileSync(${JSON.stringify(lockReady)}, "1"); await Bun.sleep(200); db.run("COMMIT"); db.close();`,
    ],
    { stdout: "ignore", stderr: "pipe" },
  )
  await waitUntil(() => {
    try {
      return readFileSync(lockReady, "utf8") === "1"
    } catch {
      return false
    }
  }, { timeoutMs: 5_000 })

  const reopened = new Store(dbFile)
  try {
    expect(reopened.sessions()).toEqual([])
  } finally {
    reopened.close()
    await holder.exited
  }
}, 15_000)

test("teardownHost closes Core before unlinking host.json and stopping the WebSocket server", async () => {
  const steps: string[] = []
  await teardownHost({
    closeCore: async () => {
      steps.push("closeCore:start")
      await Bun.sleep(25)
      steps.push("closeCore:done")
    },
    unlinkRuntime: () => steps.push("unlinkRuntime"),
    stopServer: () => steps.push("stopServer"),
    log: () => {},
  })
  expect(steps).toEqual(["closeCore:start", "closeCore:done", "unlinkRuntime", "stopServer"])

  // Even when closeCore rejects, runtime unlink and server stop still run afterward.
  const errorSteps: string[] = []
  const logs: string[] = []
  await teardownHost({
    closeCore: async () => {
      errorSteps.push("closeCore")
      throw new Error("boom")
    },
    unlinkRuntime: () => errorSteps.push("unlinkRuntime"),
    stopServer: () => errorSteps.push("stopServer"),
    log: (message) => logs.push(message),
  })
  expect(errorSteps).toEqual(["closeCore", "unlinkRuntime", "stopServer"])
  expect(logs).toContain("close failed")
})

test("HostClient retries reconnect with backoff after a transient host startup failure", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mi-client-retry-"))
  roots.push(root)
  const dirs: Dirs = { data: path.join(root, "data"), config: path.join(root, "config"), state: path.join(root, "state"), cache: path.join(root, "cache") }
  const counterFile = path.join(root, "launches.txt")
  const hostEntry = path.join(import.meta.dir, "../src/host.ts")
  // Launch 1 succeeds; launch 2 (first reconnect attempt after restart) exits with code 1; launch 3 succeeds.
  const wrapper = `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    const file = ${JSON.stringify(counterFile)};
    const count = (existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : 0) + 1;
    writeFileSync(file, String(count));
    if (count === 2) process.exit(1);
    const { runHost } = await import(${JSON.stringify(hostEntry)});
    await runHost({ build: process.env.MI_BUILD ?? "dev" });
  `
  const created = new HostClient({
    dirs,
    build: "test",
    reconnectDelaysMs: [50, 100, 150],
    command: { command: process.execPath, args: ["-e", wrapper], env: isolatedSubprocessEnv(root) },
  })
  clients.push(created)

  let reconnected = 0
  created.onReconnect(() => reconnected++)
  const first = await created.call("host.info")
  expect(await created.call("host.restart")).toEqual({ restarting: true })
  await waitUntil(() => reconnected === 1, { timeoutMs: 10_000 })
  const second = await created.call("host.info")
  expect(second.pid).not.toBe(first.pid)
  expect(Number(readFileSync(counterFile, "utf8").trim())).toBe(3)
}, 30_000)

test("consecutive /restart cycles transition cleanly without SQLITE_BUSY", async () => {
  const { client } = setup()
  const window = client()
  let reconnected = 0
  window.onReconnect(() => reconnected++)
  const first = await window.call("host.info")

  expect(await window.call("host.restart")).toEqual({ restarting: true })
  await waitUntil(() => reconnected === 1, { timeoutMs: 10_000 })
  const second = await window.call("host.info")
  expect(second.pid).not.toBe(first.pid)

  expect(await window.call("host.restart")).toEqual({ restarting: true })
  await waitUntil(() => reconnected === 2, { timeoutMs: 10_000 })
  const third = await window.call("host.info")
  expect(third.pid).not.toBe(second.pid)
  expect(third.pid).not.toBe(first.pid)
}, 30_000)
