import { describe, expect, test } from "bun:test"
import { TreeSitterClient } from "@opentui/core"
import { installTreeSitterIdleCleanup } from "../../src/util/tree-sitter-idle"

describe("tree-sitter idle worker cleanup", () => {
  test("destroys an idle initialized client and transparently re-initializes on subsequent highlights", async () => {
    const dispose = installTreeSitterIdleCleanup(40)
    const client = new TreeSitterClient({ dataPath: "/tmp" })
    try {
      const first = await client.highlightOnce("const x: number = 1", "typescript")
      expect(client.isInitialized()).toBe(true)
      expect(first.highlights?.length ?? 0).toBeGreaterThan(0)

      // Wait for idle teardown to terminate the worker.
      const deadline = Date.now() + 2_000
      while (client.isInitialized() && Date.now() < deadline) {
        await Bun.sleep(15)
      }
      expect(client.isInitialized()).toBe(false)

      // Re-using the same client transparently restarts the worker and produces highlights.
      const second = await client.highlightOnce("const y: string = 'ok'", "typescript")
      expect(client.isInitialized()).toBe(true)
      expect(second.highlights?.length ?? 0).toBeGreaterThan(0)
    } finally {
      await client.destroy()
      dispose()
    }
  })

  test("keeps the worker alive while a streaming buffer is open and destroys after removeBuffer", async () => {
    const dispose = installTreeSitterIdleCleanup(40)
    const client = new TreeSitterClient({ dataPath: "/tmp" })
    try {
      await client.createBuffer(1, "const a = 1", "typescript")
      expect(client.isInitialized()).toBe(true)

      await Bun.sleep(90)
      expect(client.isInitialized()).toBe(true)

      await client.removeBuffer(1)
      const deadline = Date.now() + 2_000
      while (client.isInitialized() && Date.now() < deadline) {
        await Bun.sleep(15)
      }
      expect(client.isInitialized()).toBe(false)
    } finally {
      await client.destroy()
      dispose()
    }
  })

  test("destroys a client initialized without subsequent highlightOnce calls", async () => {
    const dispose = installTreeSitterIdleCleanup(40)
    const client = new TreeSitterClient({ dataPath: "/tmp" })
    try {
      await client.initialize()
      expect(client.isInitialized()).toBe(true)

      const deadline = Date.now() + 2_000
      while (client.isInitialized() && Date.now() < deadline) {
        await Bun.sleep(15)
      }
      expect(client.isInitialized()).toBe(false)
    } finally {
      await client.destroy()
      dispose()
    }
  })

  test("keeps the worker alive while a streaming copy is open and destroys after removeCopy", async () => {
    const dispose = installTreeSitterIdleCleanup(40)
    const client = new TreeSitterClient({ dataPath: "/tmp" })
    try {
      const first = await client.highlightAppend(1, 0, "const a = 1\n", "typescript")
      expect(client.isInitialized()).toBe(true)
      expect(first.highlights?.length ?? 0).toBeGreaterThan(0)

      await Bun.sleep(90)
      expect(client.isInitialized()).toBe(true)

      const second = await client.highlightAppend(1, "const a = 1\n".length, "const b = 2\n", "typescript")
      expect(second.highlights?.length ?? 0).toBeGreaterThan(0)
      expect(client.isInitialized()).toBe(true)

      await client.removeCopy(1)
      const deadline = Date.now() + 2_000
      while (client.isInitialized() && Date.now() < deadline) {
        await Bun.sleep(15)
      }
      expect(client.isInitialized()).toBe(false)
    } finally {
      await client.destroy()
      dispose()
    }
  })

  test("schedules idle destroy when createBuffer returns false and does not let default registration clobber custom idleMs", async () => {
    const disposeCustom = installTreeSitterIdleCleanup(40)
    const disposeDefault = installTreeSitterIdleCleanup()
    const client = new TreeSitterClient({ dataPath: "/tmp" })
    try {
      await client.initialize()
      expect(client.isInitialized()).toBe(true)

      // Unknown filetype makes createBuffer return false; worker should not be pinned forever.
      const created = await client.createBuffer(99, "plain text", "nonexistent-filetype-xyz")
      expect(created).toBe(false)

      const deadline = Date.now() + 2_000
      while (client.isInitialized() && Date.now() < deadline) {
        await Bun.sleep(15)
      }
      expect(client.isInitialized()).toBe(false)
    } finally {
      await client.destroy()
      disposeDefault()
      disposeCustom()
    }
  })
})
