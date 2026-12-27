import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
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

  test("tracks valid symlinks, modified symlink targets, dangling symlinks, and cyclic directory symlinks", () => {
    const toolsDir = path.join(project, ".mi", "tools")
    const pluginsDir = path.join(project, ".mi", "plugins")
    const externalDir = path.join(root, "external")
    mkdirSync(toolsDir, { recursive: true })
    mkdirSync(pluginsDir, { recursive: true })
    mkdirSync(externalDir, { recursive: true })

    const targetA = path.join(externalDir, "a.ts")
    const targetB = path.join(externalDir, "b.ts")
    writeFileSync(targetA, "export default { name: 'a' }\n")
    writeFileSync(targetB, "export default { name: 'a' }\n") // identical content, different target path

    // 1. Dangling symlink alone is detected (not silently skipped as `none`).
    const danglingLink = path.join(toolsDir, "broken.ts")
    symlinkSync(path.join(externalDir, "missing-1.ts"), danglingLink)

    const store = new TrustStore(dataDir)
    const danglingInitial = store.status(project)
    expect(danglingInitial.state).toBe("untrusted")
    expect(danglingInitial.files).toEqual([".mi/tools/broken.ts"])
    expect(store.approve(project).state).toBe("trusted")

    // Repointing dangling symlink to a different nonexistent path triggers `changed`.
    unlinkSync(danglingLink)
    symlinkSync(path.join(externalDir, "missing-2.ts"), danglingLink)
    const danglingRepointed = store.status(project)
    expect(danglingRepointed.state).toBe("changed")
    expect(danglingRepointed.changes).toEqual([{ path: ".mi/tools/broken.ts", reason: "modified" }])
    expect(store.approve(project).state).toBe("trusted")

    // 2. Valid symlink: adding, editing target content, repointing target, and breaking into dangling all trigger `changed`.
    const validLink = path.join(toolsDir, "linked.ts")
    symlinkSync(targetA, validLink)
    expect(store.status(project).state).toBe("changed")
    expect(store.approve(project).state).toBe("trusted")

    // Editing target file content invalidates trust.
    writeFileSync(targetA, "export default { name: 'a', v: 2 }\n")
    expect(store.status(project)).toMatchObject({
      state: "changed",
      changes: [{ path: ".mi/tools/linked.ts", reason: "modified" }],
    })
    expect(store.approve(project).state).toBe("trusted")

    // Repointing to another file (even with same content) invalidates trust.
    writeFileSync(targetB, "export default { name: 'a', v: 2 }\n")
    unlinkSync(validLink)
    symlinkSync(targetB, validLink)
    expect(store.status(project)).toMatchObject({
      state: "changed",
      changes: [{ path: ".mi/tools/linked.ts", reason: "modified" }],
    })
    expect(store.approve(project).state).toBe("trusted")

    // Breaking a previously valid symlink (deleting targetB -> dangling) invalidates trust.
    unlinkSync(targetB)
    expect(store.status(project)).toMatchObject({
      state: "changed",
      changes: [{ path: ".mi/tools/linked.ts", reason: "modified" }],
    })
    expect(store.approve(project).state).toBe("trusted")

    // 3. Cyclic directory symlink does not loop infinitely.
    const loopLink = path.join(pluginsDir, "loop")
    symlinkSync(pluginsDir, loopLink)
    const withCycle = store.status(project)
    expect(withCycle.state).toBe("changed")
    expect(withCycle.files).toContain(".mi/plugins/loop")
  })
})
