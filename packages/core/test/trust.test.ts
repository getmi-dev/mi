import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { TrustStore } from "../src/trust"

let root: string
let dataDir: string
let project: string

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mi-trust-"))
  dataDir = path.join(root, "data")
  project = path.join(root, "project")
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(project, { recursive: true })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe("TrustStore", () => {
  test("reports none when project has no .mi/plugins or .mi/tools files", () => {
    const store = new TrustStore(dataDir)
    expect(store.status(project)).toMatchObject({ state: "none", files: [], changes: [] })
  })

  test("marks new project tools/plugins untrusted until approved and invalidates on edits", () => {
    const toolsDir = path.join(project, ".mi", "tools")
    const pluginDir = path.join(project, ".mi", "plugins", "demo")
    mkdirSync(toolsDir, { recursive: true })
    mkdirSync(pluginDir, { recursive: true })
    const toolFile = path.join(toolsDir, "hello.ts")
    const pluginFile = path.join(pluginDir, "host.ts")
    writeFileSync(toolFile, "export default { name: 'hello' }\n")
    writeFileSync(pluginFile, "export default { setup() {} }\n")

    const store = new TrustStore(dataDir)
    const initial = store.status(project)
    expect(initial.state).toBe("untrusted")
    expect(initial.files).toEqual([".mi/plugins/demo/host.ts", ".mi/tools/hello.ts"])
    expect(initial.changes).toEqual([
      { path: ".mi/plugins/demo/host.ts", reason: "added" },
      { path: ".mi/tools/hello.ts", reason: "added" },
    ])

    const approved = store.approve(project)
    expect(approved.state).toBe("trusted")
    expect(approved.changes).toEqual([])
    expect(store.status(project).state).toBe("trusted")
    expect(store.list()).toHaveLength(1)

    // Modifying an approved file invalidates trust immediately.
    writeFileSync(toolFile, "export default { name: 'hello', tampered: true }\n")
    const modified = store.status(project)
    expect(modified.state).toBe("changed")
    expect(modified.changes).toEqual([{ path: ".mi/tools/hello.ts", reason: "modified" }])

    // Re-approving updates the pinned hashes.
    expect(store.approve(project).state).toBe("trusted")

    // Deleting a file also triggers `changed`.
    unlinkSync(pluginFile)
    const removed = store.status(project)
    expect(removed.state).toBe("changed")
    expect(removed.changes).toEqual([{ path: ".mi/plugins/demo/host.ts", reason: "removed" }])

    // Revoking returns to untrusted.
    expect(store.revoke(project).state).toBe("untrusted")
  })
})
