// Windows and the shared host: launching it, sharing it, a stale runtime file, and a host that died.
import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { HostClient } from "../src/client"
import type { Dirs } from "../src/dirs"
import { readRuntime } from "../src/host"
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
