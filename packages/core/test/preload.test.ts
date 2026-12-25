import { describe, expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"
import { Store } from "../src/store"
import { eventually, isolatedSubprocessEnv, tmpdir } from "./fixture"

describe("test preload & fixtures", () => {
  test("isolates HOME, XDG roots, and os.homedir into MI_TEST_HOME", () => {
    const home = process.env.MI_TEST_HOME
    expect(home).toBeDefined()
    expect(process.env.HOME).toBe(home)
    expect(os.homedir()).toBe(home!)
    expect(process.env.XDG_CONFIG_HOME).toBe(path.join(home!, ".config"))
    expect(process.env.XDG_DATA_HOME).toBe(path.join(home!, ".local", "share"))
    expect(process.env.MI_HOME).toBeUndefined()
  })

  test("rejects accidental external network requests while allowing loopback", async () => {
    await expect(fetch("https://example.com/should-not-leave-process")).rejects.toThrow(/external network request/)

    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") })
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/ping`)
      expect(await response.text()).toBe("ok")
    } finally {
      await server.stop()
    }
  })

  test("in-memory Store instances are isolated copies of the schema template", () => {
    const a = new Store(":memory:")
    const b = new Store(":memory:")
    try {
      a.saveWorktree({ directory: "/tmp/wt", repo: "/tmp/repo", branch: "mi/test", base: "main", created: 1 })
      expect(a.worktrees()).toHaveLength(1)
      expect(b.worktrees()).toEqual([])
    } finally {
      a.close()
      b.close()
    }
  })

  test("isolatedSubprocessEnv clears MI_DB and sets shared transpiler cache", () => {
    using dir = tmpdir("mi-env-test-")
    const env = isolatedSubprocessEnv(dir.path, { EXTRA: "1" })
    expect(env.MI_HOME).toBe(dir.path)
    expect(env.MI_DB).toBe("")
    expect(env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBeTruthy()
    expect(env.EXTRA).toBe("1")
  })

  test("eventually resolves immediately when satisfied and fails with label on timeout", async () => {
    let count = 0
    const value = await eventually(() => ++count, { predicate: (n) => n >= 2, timeoutMs: 500, intervalMs: 1 })
    expect(value).toBe(2)

    await expect(eventually(() => false, { timeoutMs: 15, intervalMs: 2, label: "never ready" })).rejects.toThrow(/never ready/)
  })
})
