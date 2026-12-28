// Direct `createHostClient` tests against an in-process `@mi-code/core` instance with a scripted harness.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { HostError, type HostConnection, type HostEvent } from "@mi-code/core"
import { Core, NotFound } from "../../../core/src/core"
import { methods } from "../../../core/src/methods"
import { FakeDriver, settle } from "../../../core/test/fake-driver"
import { git, initRepo, waitUntil } from "../../../core/test/fixture"
import {
  Catalog,
  createHostClient,
  MiClientSharedCache,
  savePromptFiles,
  type MiClient,
  type MiEvent,
} from "../../src/client"

let root: string
let project: string
let core: Core
let fake: FakeDriver
let client: MiClient
let emitted: MiEvent[]
let unsub: () => void

function connect(instance: Core): HostConnection {
  const table = methods(instance, { stop: () => {}, pid: process.pid, build: "test", clients: () => 1 }) as Record<
    string,
    (params: unknown) => unknown
  >
  const call = async (method: string, params?: unknown) => {
    try {
      return (await table[method]!(params ?? {})) ?? null
    } catch (error) {
      if (error instanceof NotFound) throw new HostError(error.message, 404, error.tag)
      throw new HostError(error instanceof Error ? error.message : String(error), 400)
    }
  }
  return {
    call: call as HostConnection["call"],
    onEvents: (listener: (events: ReadonlyArray<HostEvent>) => void) => instance.subscribe(listener),
    onReconnect: () => () => true,
  }
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mi-host-client-"))
  project = mkdtempSync(path.join(os.tmpdir(), "mi-project-"))
  fake = new FakeDriver("fake", "Fake")
  core = new Core({ dataDir: root, configFile: path.join(root, "config.json"), log: () => {}, drivers: [fake], flushMs: 0 })
  client = createHostClient({ host: connect(core), directory: project, dataDir: root, mode: "ask" })
  emitted = []
  unsub = client.subscribe((event) => emitted.push(event))
})

afterEach(async () => {
  unsub()
  client.close?.()
  await core.close()
  rmSync(root, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
})

describe("catalog & sessions", () => {
  test("projects harnesses as providers/models and resolves default model", async () => {
    expect((await client.provider.list()).data).toEqual([{ id: "fake", name: "Fake", activation: "enabled", package: "fake" }])
    expect((await client.model.list()).data.map((m) => m.id)).toEqual(["m1"])
    expect((await client.model.default()).data).toEqual({ providerID: "fake", id: "m1" })
  })

  test("agents: build/plan primary modes plus built-in and user presets", async () => {
    mkdirSync(path.join(root, "agents"))
    writeFileSync(path.join(root, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Custom reviewer\nmode: plan\n---\nReview only.\n")
    const list = (await client.agent.list()).data
    expect(list.map((a) => [a.id, a.mode])).toEqual([
      ["build", "primary"],
      ["plan", "primary"],
      ["reviewer", "all"],
      ["scout", "all"],
      ["worker", "all"],
    ])
    const presetSession = await client.session.create({ id: "ses_reviewer", agent: "reviewer" })
    expect(presetSession).toMatchObject({
      id: "ses_reviewer",
      agent: "plan",
      metadata: { permissionMode: "ask", customAgent: "reviewer" },
    })
    await client.session.switchAgent({ sessionID: "ses_reviewer", agent: "build" })
    expect(core.store.session("ses_reviewer")).toMatchObject({ agent: "build", customAgent: "reviewer" })
  })

  test("create, list, prompt, stream events, and read messages", async () => {
    const created = await client.session.create({ id: "ses_1", model: { providerID: "fake", id: "m1" } })
    expect(created).toMatchObject({ id: "ses_1", metadata: { permissionMode: "ask" }, location: { directory: project } })
    expect((await client.session.list()).data.map((s) => s.id)).toEqual(["ses_1"])

    const sent = await client.session.prompt({ sessionID: "ses_1", id: "msg_a", text: "hello" })
    expect(sent.data).toMatchObject({ id: "msg_a", type: "user", delivery: "steer" })
    fake.last.host.emit({ type: "text.delta", id: "t", delta: "hi" })
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    const messages = (await client.session.message.list({ sessionID: "ses_1" })).data
    expect(messages.map((m) => m.type)).toEqual(["assistant", "user"])
    expect(emitted.map((e) => e.type)).toContain("session.text.delta")
    expect(emitted.map((e) => e.type)).toContain("session.execution.succeeded")
  })

  test("scoped event forwarding drops transcript deltas for unwatched sessions", async () => {
    const other = core.create({ directory: project, harness: "fake", model: "m1", mode: "ask" })
    await core.prompt(other.id, { id: "msg_bg", text: "hi", files: [], delivery: "steer" })
    fake.last.host.emit({ type: "text.delta", id: "t", delta: "secret" })
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    expect(emitted.map((e) => e.type)).toContain("session.created")
    expect(emitted.map((e) => e.type)).not.toContain("session.text.delta")
  })

  test("permission request reply routes cleanly", async () => {
    await client.session.create({
      id: "ses_perm",
      model: { providerID: "fake", id: "m1" },
      metadata: { permissionMode: "ask" },
    })
    await client.session.prompt({ sessionID: "ses_perm", id: "msg_p", text: "run" })
    const ask = fake.last.host.permission(
      {
        id: "c1",
        name: "shell",
        input: { command: "rm -rf /tmp/x" },
        native: { name: "bash", input: { command: "rm -rf /tmp/x" } },
      },
      new AbortController().signal,
    )
    let pending: Awaited<ReturnType<typeof client.session.permission.list>>["data"] = []
    for (let i = 0; i < 40 && pending.length === 0; i++) {
      pending = (await client.session.permission.list({ sessionID: "ses_perm" })).data
      if (pending.length === 0) await Bun.sleep(10)
    }
    expect(pending).toHaveLength(1)
    await client.session.permission.reply({ sessionID: "ses_perm", requestID: pending[0]!.id, decision: "once" })
    expect((await ask).allow).toBe(true)
  })

  test("native session list and import", async () => {
    fake.native = [{ id: "u1", role: "user", time: 1, text: "old work" }]
    const listed = await client.native.list({ directory: project })
    expect(listed.length).toBeGreaterThan(0)
    const imported = await client.native.import({
      harness: "fake",
      id: listed[0]!.id,
      directory: project,
      title: listed[0]!.title,
    })
    expect(imported.location.directory).toBe(project)
  })

  test("forwards window env on session.prompt to harness baseEnv", async () => {
    const windowEnv = { PATH: "/repo/bin:/usr/bin", PWD: project, REPO_MARKER: "from-window-2" }
    const envClient = createHostClient({ host: connect(core), directory: project, env: windowEnv, dataDir: root, mode: "ask" })
    try {
      const created = await envClient.session.create({ id: "ses_env", model: { providerID: "fake", id: "m1" } })
      await envClient.session.prompt({ sessionID: created.id, id: "msg_env", text: "hi" })
      expect(fake.last.input.baseEnv).toEqual(windowEnv)
    } finally {
      envClient.close?.()
    }
  })
})

describe("files, vcs, attachments & shared cache", () => {
  test("rejects traversal and escaping symlinks on file.read", async () => {
    writeFileSync(path.join(project, "ok.txt"), "hello")
    const outside = path.join(root, "secret.txt")
    writeFileSync(outside, "top-secret")
    symlinkSync(outside, path.join(project, "escape.txt"))

    const ok = await client.file.read({ path: "ok.txt" })
    expect(new TextDecoder().decode(ok)).toBe("hello")
    await expect(client.file.read({ path: "../secret.txt" })).rejects.toThrow(/escapes root/i)
    await expect(client.file.read({ path: "escape.txt" })).rejects.toThrow(/escapes root/i)
  })

  test("vcs branch and status report modified, added, and deleted files", async () => {
    initRepo(project, { "tracked.txt": "line1\nline2\n", "remove.txt": "bye\n" }, "initial")
    writeFileSync(path.join(project, "tracked.txt"), "line1\nline2\nline3\n")
    writeFileSync(path.join(project, "new.txt"), "a\nb\n")
    rmSync(path.join(project, "remove.txt"))

    const branch = (await client.vcs.get()).data
    expect(branch?.branch.current).toBeTruthy()
    const status = (await client.vcs.status()).data
    expect(status.find((f) => f.file === "tracked.txt")).toMatchObject({ status: "modified", additions: 1, deletions: 0 })
    expect(status.find((f) => f.file === "new.txt")).toMatchObject({ status: "added", additions: 2 })
    expect(status.find((f) => f.file === "remove.txt")).toMatchObject({ status: "deleted", deletions: 1 })
  })

  test("savePromptFiles deduplicates data URIs by SHA-256", async () => {
    const dir = path.join(root, "att")
    const uri = `data:text/plain;base64,${Buffer.from("hello").toString("base64")}`
    const a = await savePromptFiles({ files: [{ uri, name: "a.txt" }], directory: project, attachmentsDir: dir })
    const b = await savePromptFiles({ files: [{ uri, name: "a.txt" }], directory: project, attachmentsDir: dir })
    expect(a.files[0]!.path).toBe(b.files[0]!.path)
  })

  test("MiClientSharedCache shares harness.list across windows and invalidates on catalog events", async () => {
    let calls = 0
    const base = connect(core)
    const counting: HostConnection = {
      ...base,
      call: ((method: string, params?: unknown) => {
        if (method === "harness.list") calls++
        return (base.call as (m: string, p?: unknown) => Promise<unknown>)(method, params)
      }) as HostConnection["call"],
    }
    const shared = new MiClientSharedCache()
    const c1 = createHostClient({ host: counting, directory: project, dataDir: root, shared })
    const c2 = createHostClient({ host: counting, directory: project, dataDir: root, shared })
    try {
      await Promise.all([c1.provider.list(), c2.provider.list()])
      expect(calls).toBe(1)
      shared.invalidateHarnesses()
      await c1.provider.list()
      expect(calls).toBe(2)
    } finally {
      c1.close?.()
      c2.close?.()
      shared.dispose()
    }
  })

  test("harnessView maps warning and idle states accurately", () => {
    const view = Catalog.harnessView({
      id: "codex",
      name: "Codex",
      status: { installed: true, signedIn: true, account: "me@x.dev", warning: "Rate limited", models: [], checkedAt: Date.now() },
    })
    expect(view).toMatchObject({ id: "codex", status: "warning", account: "me@x.dev", message: "Rate limited" })
  })

  test("forwards window env to session.shell and routes host.info", async () => {
    const envClient = createHostClient({
      host: connect(core),
      directory: project,
      dataDir: root,
      env: { ...process.env, MI_TEST_ENV_VAR: "from_window" } as Record<string, string>,
    })
    try {
      const info = await envClient.host.info()
      expect(info.pid).toBe(process.pid)
      await envClient.session.create({ id: "ses_sh", model: { providerID: "fake", id: "m1" } })
      await envClient.session.shell({ sessionID: "ses_sh", command: "printf %s \"$MI_TEST_ENV_VAR\"" })
      await waitUntil(() => {
        const msgs = core.view("ses_sh").messages
        return msgs.some((m) => m.type === "shell" && m.status !== "running")
      })
      const shell = core.view("ses_sh").messages.find((m) => m.type === "shell")
      expect(shell?.type === "shell" && shell.output?.output).toBe("from_window")
    } finally {
      envClient.close?.()
    }
  })

  test("usage.limits({ refresh: true }) triggers harness.limits and returns updated percent budgets", async () => {
    let calls = 0
    fake.limits = async () => {
      calls++
      return [{ id: "five_hour", label: "5-hour limit", usedPercent: 37 }]
    }
    const refreshed = await client.usage.limits({ refresh: true })
    expect({
      calls,
      budgets: refreshed.data?.budgets.map((b) => ({ id: b.id, spent: b.spent, label: (b as { label?: string }).label })),
    }).toEqual({
      calls: 1,
      budgets: [{ id: "fake:five_hour", spent: 37, label: "Fake · 5-hour limit" }],
    })
  })

  test("worktree remove requires force when dirty", async () => {
    initRepo(project, { "tracked.txt": "v1\n" }, "init")
    const wtDir = path.join(root, "wt-dirty")
    git(project, "worktree", "add", "-b", "feat/dirty", wtDir)
    writeFileSync(path.join(wtDir, "untracked.txt"), "dirty\n")

    let caught: any
    try {
      await client.worktree.remove({ directory: realpathSync(wtDir), force: false })
    } catch (err) {
      caught = err
    }
    expect(caught?.data?.forceRequired).toBe(true)
    await client.worktree.remove({ directory: realpathSync(wtDir), force: true })
  })

  test("session.list filters by current location project.id cleanly", async () => {
    const loc = await client.location.get()
    const created = await client.session.create({ model: { providerID: "fake", id: "m1" } })
    const listed = await client.session.list({ project: loc.project.id })
    expect(listed.data.map((s) => s.id)).toContain(created.id)
  })

  test("Catalog.models and defaultModel omit signed-out harnesses and prefer signed-in ready harnesses", () => {
    const entries = [
      {
        id: "claude",
        name: "Claude Code",
        status: {
          installed: true,
          signedIn: false,
          problem: "Claude Code is not signed in. Run `claude` and sign in.",
          models: [{ id: "default", name: "Default" }],
          defaultModel: "default",
          checkedAt: 1,
        },
      },
      {
        id: "codex",
        name: "Codex",
        status: {
          installed: true,
          signedIn: true,
          models: [{ id: "gpt-6.3-astra", name: "GPT-6.3-Astra" }],
          defaultModel: "gpt-6.3-astra",
          checkedAt: 1,
        },
      },
    ]
    expect({
      models: Catalog.models(entries).map((m) => `${m.providerID}/${m.id}`),
      defaultModel: Catalog.defaultModel(entries),
    }).toEqual({
      models: ["codex/gpt-6.3-astra"],
      defaultModel: { providerID: "codex", id: "gpt-6.3-astra" },
    })
  })

  test("usage.limits({ refresh: true }) passes force: true to harness.limits and worktree.remove rejects relative paths", async () => {
    const calls: Array<{ method: string; params: unknown }> = []
    const base = connect(core)
    const spy: HostConnection = {
      ...base,
      call: ((method: string, params?: unknown) => {
        calls.push({ method, params })
        return (base.call as (m: string, p?: unknown) => Promise<unknown>)(method, params)
      }) as HostConnection["call"],
    }
    const spyClient = createHostClient({ host: spy, directory: project, dataDir: root })
    try {
      await spyClient.usage.limits({ refresh: true })
      expect(calls.find((c) => c.method === "harness.limits")?.params).toEqual({ force: true })
      await expect(spyClient.worktree.remove({ directory: "relative/path" })).rejects.toThrow(/not an absolute/i)
    } finally {
      spyClient.close?.()
    }
  })
})
