// The OpenCode API the TUI uses, served by a bridge over a core running in-process with a scripted harness.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { HostError, type CoreEvent, type HostConnection, type HostEvent } from "@mi-code/core"
import { Core, NotFound } from "../../core/src/core"
import { methods } from "../../core/src/methods"
import { FakeDriver, settle } from "../../core/test/fake-driver"
import { git, initRepo, waitUntil } from "../../core/test/fixture"
import { Bridge, BridgeSharedCache } from "../src/bridge"
import { EventHub } from "../src/events"
import { promptFiles } from "../src/media"
import { harnessView } from "../src/routes/harness"

let root: string
let project: string
let core: Core
let fake: FakeDriver
let bridge: Bridge
let forwarded: string[]
let emitted: CoreEvent[]

/** A host connection that calls the core directly, failing as the real one does. */
function connect(core: Core): HostConnection {
  const table = methods(core, { stop: () => {}, pid: process.pid, build: "test", clients: () => 1 }) as Record<string, (params: unknown) => unknown>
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
    onEvents: (listener: (events: ReadonlyArray<HostEvent>) => void) => core.subscribe(listener),
    onReconnect: () => () => true,
  }
}

function initGitRepo(dir: string) {
  initRepo(dir, { "tracked.txt": "line1\nline2\n" }, "initial")
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mi-bridge-"))
  project = mkdtempSync(path.join(os.tmpdir(), "mi-project-"))
  fake = new FakeDriver("fake", "Fake")
  core = new Core({ dataDir: root, configFile: path.join(root, "config.json"), log: () => {}, drivers: [fake], flushMs: 0 })
  bridge = new Bridge({ host: connect(core), directory: project, dataDir: root, mode: "ask" })
  forwarded = []
  emitted = []
  const emit = bridge.events.emit.bind(bridge.events)
  bridge.events.emit = (event) => {
    forwarded.push(event.type)
    emitted.push(event)
    emit(event)
  }
})

afterEach(async () => {
  bridge.close()
  await core.close()
  rmSync(root, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
})

const call = async (method: string, pathname: string, body?: unknown) => {
  const response = await bridge.fetch(`http://mi.localhost${pathname}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : undefined, text }
}

describe("catalog", () => {
  test("harnesses are providers and their models are models", async () => {
    expect((await call("GET", "/api/provider")).body.data).toEqual([{ id: "fake", name: "Fake", activation: "enabled", package: "fake" }])
    expect((await call("GET", "/api/model")).body.data.map((model: { id: string }) => model.id)).toEqual(["m1"])
    expect((await call("GET", "/api/model/default")).body.data).toEqual({ providerID: "fake", id: "m1" })
  })

  test("agents: build and plan are primary modes; built-in and custom presets work in main sessions and as subagents", async () => {
    mkdirSync(path.join(root, "agents"))
    writeFileSync(path.join(root, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Custom reviewer\nmode: plan\n---\nReview only.\n")
    writeFileSync(path.join(root, "agents", "broken.md"), "---\nname: other\ndescription: d\n---\nx\n")
    const agents = (await call("GET", "/api/agent")).body.data
    expect(agents.map((agent: { id: string; mode: string }) => [agent.id, agent.mode])).toEqual([
      ["build", "primary"],
      ["plan", "primary"],
      ["reviewer", "all"],
      ["scout", "all"],
      ["worker", "all"],
    ])
    expect((await call("GET", "/api/agent/reviewer")).body.data).toMatchObject({
      id: "reviewer",
      mode: "all",
      description: expect.stringContaining("Custom reviewer"),
    })
    const created = await call("POST", "/api/session", { id: "ses_agent", agent: "plan", model: { providerID: "fake", id: "m1" } })
    expect(created.body.data.agent).toBe("plan")
    expect(core.store.session("ses_agent")).toMatchObject({ agent: "plan" })
    expect((await call("POST", "/api/session/ses_agent/agent", { agent: "build" })).status).toBe(204)
    expect(core.store.session("ses_agent")).toMatchObject({ agent: "build" })
    expect((await call("POST", "/api/session/ses_agent/agent", { agent: "reviewer" })).status).toBe(404)
    expect((await call("POST", "/api/session/ses_agent/agent", { agent: "nobody" })).status).toBe(404)

    // Starting a main session with a preset resolves its mode and exposes customAgent in metadata.
    const presetSession = await call("POST", "/api/session", { id: "ses_reviewer", agent: "reviewer" })
    expect(presetSession.body.data).toMatchObject({
      id: "ses_reviewer",
      agent: "plan",
      metadata: { permissionMode: "ask", customAgent: "reviewer" },
    })
    expect((await call("POST", "/api/session/ses_reviewer/agent", { agent: "build" })).status).toBe(204)
    expect(core.store.session("ses_reviewer")).toMatchObject({ agent: "build", customAgent: "reviewer" })
  })
})

describe("stats", () => {
  test("/stats reads every project's or this project's turns, formatted by the host", async () => {
    await call("POST", "/api/session", { id: "ses_stats", model: { providerID: "fake", id: "m1" } })
    await call("POST", "/api/session/ses_stats/prompt", { id: "msg_s", text: "hello" })
    fake.last.host.emit({ type: "text.delta", id: "t", delta: "hi" })
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    const all = (await call("POST", "/api/rpc/mi.host/stats", { input: { period: "all" } })).body.output
    expect(all.stats).toMatchObject({ turns: 1, usage: [{ harness: "fake", model: "m1", turns: 1 }] })
    expect(all.stats.directory).toBeUndefined()
    expect(all.text).toContain("Fake")
    expect(all.markdown).toContain("## Usage and spend")
    const here = (await call("POST", "/api/rpc/mi.host/stats", { input: { period: "7d", project: true } })).body.output
    expect(here.stats).toMatchObject({ directory: project, turns: 1 })
    expect((await call("POST", "/api/rpc/mi.host/stats", { input: { period: "soon" } })).status).toBe(400)
  })
})

describe("sessions", () => {
  test("invalid agents leave no session behind and the same ID can be retried", async () => {
    const input = { id: "ses_retry", model: { providerID: "fake", id: "m1" } }
    for (const agent of [42, "  "]) {
      expect((await call("POST", "/api/session", { ...input, agent })).status).toBe(400)
    }
    expect((await call("POST", "/api/session", { ...input, agent: "missing" })).status).toBe(404)
    expect(core.store.session(input.id)).toBeUndefined()
    expect(forwarded).not.toContain("session.created")
    const created = await call("POST", "/api/session", { ...input, agent: " plan " })
    expect(created.body.data).toMatchObject({ id: input.id, agent: "plan" })
  })

  test("create, list, prompt and read a session", async () => {
    const created = await call("POST", "/api/session", { id: "ses_test1", model: { providerID: "fake", id: "m1" } })
    expect(created.body.data).toMatchObject({ id: "ses_test1", metadata: { permissionMode: "ask" }, location: { directory: project } })
    expect((await call("GET", "/api/session")).body.data.map((info: { id: string }) => info.id)).toEqual(["ses_test1"])

    const sent = await call("POST", "/api/session/ses_test1/prompt", { id: "msg_a", text: "hello" })
    expect(sent.body.data).toMatchObject({ id: "msg_a", type: "user", delivery: "steer" })
    expect(fake.last.prompts.map((item) => item.text)).toEqual(["hello"])
    fake.last.host.emit({ type: "text.delta", id: "t", delta: "hi" })
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()
    const messages = (await call("GET", "/api/session/ses_test1/message")).body.data
    expect(messages.map((message: { type: string }) => message.type)).toEqual(["assistant", "user"])
    expect(forwarded).toContain("session.text.delta")
    expect(forwarded).toContain("session.execution.succeeded")
  })

  test("the list has every project's sessions unless the TUI names a directory", async () => {
    core.create({ directory: root, harness: "fake", model: "m1", mode: "ask" })
    await call("POST", "/api/session", { id: "ses_here", model: { providerID: "fake", id: "m1" } })
    expect((await call("GET", "/api/session")).body.data).toHaveLength(2)
    expect((await call("GET", `/api/session?directory=${encodeURIComponent(project)}`)).body.data.map((info: { id: string }) => info.id)).toEqual(["ses_here"])
  })

  test("a harness's own session is listed, then imported as a Mi session of this project", async () => {
    fake.native = [{ id: "u1", role: "user", time: 1, text: "old work" }]
    const listed = (await call("POST", "/api/rpc/mi.native/list", { input: {} })).body.output.sessions
    expect(listed).toEqual([{ id: "native-1", title: "Old work", directory: project, updated: 1, harness: "fake", harnessName: "Fake" }])
    const imported = (await call("POST", "/api/rpc/mi.native/import", { input: { harness: "fake", id: "native-1", directory: project } })).body.output.session
    expect(imported).toMatchObject({ title: "old work", location: { directory: project }, metadata: { permissionMode: "ask" } })
    expect((await call("POST", "/api/rpc/mi.native/list", { input: {} })).body.output.sessions).toEqual([])
  })

  test("a permission request is answered through its route", async () => {
    await call("POST", "/api/session", { id: "ses_test2", model: { providerID: "fake", id: "m1" } })
    await call("POST", "/api/session/ses_test2/prompt", { id: "msg_a", text: "go" })
    const command = { command: "git push" }
    const answer = fake.last.host.permission({ id: "c", name: "bash", input: command, native: { name: "Bash", input: command } }, new AbortController().signal)
    let request: { id: string; action: string; resources: string[] } | undefined
    for (let i = 0; i < 200 && !request; i++) {
      ;[request] = (await call("GET", "/api/session/ses_test2/permission")).body.data
      if (!request) await Bun.sleep(5)
    }
    expect(request).toMatchObject({ action: "shell", resources: ["git push"] })
    expect((await call("POST", `/api/session/ses_test2/permission/${request!.id}/reply`, { decision: "reject", message: "no" })).status).toBe(204)
    expect(await answer).toEqual({ allow: false, message: "no" })
  })

  test("unknown sessions answer 404 with a readable message", async () => {
    const response = await call("GET", "/api/session/ses_missing")
    expect(response.status).toBe(404)
    expect(response.body).toMatchObject({ _tag: "SessionNotFoundError", message: "Session not found: ses_missing" })
  })

  test("session active requires GET and wait waits for running turn", async () => {
    expect((await call("POST", "/api/session/active")).status).toBe(400)
    expect((await call("GET", "/api/session/active")).status).toBe(200)

    await call("POST", "/api/session", { id: "ses_wait", model: { providerID: "fake", id: "m1" } })
    await call("POST", "/api/session/ses_wait/prompt", { id: "msg_w", text: "work" })
    const waiting = call("POST", "/api/experimental/session/ses_wait/wait")
    await settle(20)
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    const result = await waiting
    expect(result.status).toBe(204)
  })

  test("POST /api/session scopes project only when directory belongs to project or worktrees", async () => {
    const external = mkdtempSync(path.join(os.tmpdir(), "mi-other-"))
    try {
      const other = await call("POST", "/api/session", {
        id: "ses_other",
        location: { directory: external },
        model: { providerID: "fake", id: "m1" },
      })
      const here = await call("POST", "/api/session", {
        id: "ses_local",
        model: { providerID: "fake", id: "m1" },
      })
      expect(other.body.data.projectID).not.toBe(here.body.data.projectID)
      const scoped = await call("GET", `/api/session?project=${encodeURIComponent(here.body.data.projectID)}`)
      expect(scoped.body.data.map((s: { id: string }) => s.id)).toEqual(["ses_local"])
      expect((await call("GET", "/api/session?limit=-1")).status).toBe(400)
    } finally {
      rmSync(external, { recursive: true, force: true })
    }
  })

  test("validates session, prompt, inbox, history, and move request bodies", async () => {
    await call("POST", "/api/session", { id: "ses_val", model: { providerID: "fake", id: "m1" } })

    expect((await call("POST", "/api/session/ses_val/model", {})).status).toBe(400)
    expect((await call("POST", "/api/session/ses_val/model", { model: { providerID: "fake" } })).status).toBe(400)
    expect((await call("POST", "/api/session/ses_val/permission/perm_1/reply", { decision: "bogus" })).status).toBe(400)
    expect((await call("POST", "/api/session/ses_val/command", {})).status).toBe(400)
    expect((await call("POST", "/api/session/ses_val/skill", {})).status).toBe(400)
    expect((await call("POST", "/api/session/ses_val/shell", { command: "   " })).status).toBe(400)
    expect((await call("POST", "/api/session/ses_val/synthetic", { text: "" })).status).toBe(400)
    expect((await call("POST", "/api/session/ses_val/revert/stage", {})).status).toBe(400)
    expect((await call("PATCH", "/api/session/ses_val/inbox/msg_1", { delivery: "queue" })).status).toBe(400)
    expect((await call("PATCH", "/api/session/ses_val/inbox/msg_1", {})).status).toBe(400)

    // Reserved segment does not crash session move handler.
    expect((await call("POST", "/api/session/active/move", { directory: project })).status).toBe(400)
    expect((await call("POST", "/api/session/ses_val/move", {})).status).toBe(400)
  })
})

describe("events", () => {
  test("aborting request cleans up subscriber and dead controllers do not break live ones", async () => {
    const hub = new EventHub()
    const abortA = new AbortController()
    const abortB = new AbortController()
    const resA = hub.response(abortA.signal)
    const resB = hub.response(abortB.signal)
    const readerA = resA.body!.getReader()
    const readerB = resB.body!.getReader()

    // Drain initial server.connected frames.
    await readerA.read()
    await readerB.read()

    abortA.abort()
    expect((await readerA.read()).done).toBe(true)

    hub.emit({ type: "session.idle", data: { sessionID: "ses_1" } })
    const chunk = await readerB.read()
    expect(new TextDecoder().decode(chunk.value)).toContain("session.idle")

    abortB.abort()
    hub.close()
    // Closing twice is safe.
    hub.close()
  })
})

describe("files and security", () => {
  test("rejects traversal, percent-encoded slashes, malformed encoding, and escaping symlinks", async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), "mi-outside-"))
    try {
      const secret = path.join(outside, "secret.txt")
      writeFileSync(secret, "top-secret")
      writeFileSync(path.join(project, "ok.txt"), "hello")
      symlinkSync(secret, path.join(project, "escape.txt"))
      symlinkSync(outside, path.join(project, "escape-dir"))

      const okRes = await bridge.fetch("http://mi.localhost/api/fs/read/ok.txt")
      expect(okRes.status).toBe(200)
      expect(await okRes.text()).toBe("hello")

      expect((await call("GET", "/api/fs/read/escape.txt")).status).toBe(400)
      expect((await call("GET", "/api/fs/read/escape-dir/secret.txt")).status).toBe(400)
      expect((await call("GET", "/api/fs/read/escape-dir/nonexistent.txt")).status).toBe(400)
      expect((await call("GET", "/api/fs/read/..%2Fsecret.txt")).status).toBe(400)
      expect((await call("GET", "/api/fs/read/%2e%2e/secret.txt")).status).toBe(400)
      expect((await call("GET", "/api/fs/read/%ZZ")).status).toBe(400)
      expect((await call("GET", "/api/fs/read/missing.txt")).status).toBe(404)

      // Relative list rejects traversal and escaping symlink; explicit absolute path works for /move completion.
      expect((await call("GET", "/api/fs/list?path=..")).status).toBe(400)
      expect((await call("GET", "/api/fs/list?path=escape-dir")).status).toBe(400)
      const absList = await call("GET", `/api/fs/list?path=${encodeURIComponent(outside)}`)
      expect(absList.status).toBe(200)
      expect(absList.body.data).toEqual([{ path: path.join(outside, "secret.txt"), type: "file" }])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test("file search ranks before limiting and keeps ties in directory-first order", async () => {
    initGitRepo(project)
    mkdirSync(path.join(project, "src"))
    for (const name of ["aaa-src.txt", "src/a.ts", "src/b.ts", "src/z.ts"]) writeFileSync(path.join(project, name), "")
    const find = async (params: string) => (await call("GET", `/api/fs/find?${params}`)).body.data
    const dir = { path: "src", type: "directory" }
    expect(await find("limit=1")).toEqual([dir])
    expect(await find("query=SRC&limit=1")).toEqual([dir])
    expect(await find("query=ts&type=file&limit=2")).toEqual([
      { path: "src/a.ts", type: "file" },
      { path: "src/b.ts", type: "file" },
    ])
    expect(await find("query=z&type=directory")).toEqual([])
    expect(await find("limit=0")).toEqual([])
  })

  test("honors location[directory] for fs endpoints, supports non-ASCII git ls-files -z, and returns 404 for missing dir", async () => {
    const other = mkdtempSync(path.join(os.tmpdir(), "mi-other-repo-"))
    try {
      initGitRepo(other)
      writeFileSync(path.join(other, "café.txt"), "espresso")
      writeFileSync(path.join(project, "main-only.txt"), "main")

      const found = await call("GET", `/api/fs/find?location[directory]=${encodeURIComponent(other)}&query=caf`)
      expect(found.status).toBe(200)
      expect(found.body.data.map((item: { path: string }) => item.path)).toContain("café.txt")
      expect(found.body.data.map((item: { path: string }) => item.path)).not.toContain("main-only.txt")

      const readRes = await bridge.fetch(
        `http://mi.localhost/api/fs/read/${encodeURIComponent("café.txt")}?location[directory]=${encodeURIComponent(other)}`,
      )
      expect(readRes.status).toBe(200)
      expect(await readRes.text()).toBe("espresso")

      expect((await call("GET", `/api/fs/find?limit=-5`)).status).toBe(400)
      const missing = await call("GET", `/api/fs/find?location[directory]=${encodeURIComponent(path.join(other, "nope"))}`)
      expect(missing.status).toBe(404)
      expect(missing.body._tag).toBe("LocationNotFoundError")
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })
})

describe("vcs and worktrees", () => {
  test("vcs diff respects untracked=false, skips binary untracked files, and rejects flag injection", async () => {
    initGitRepo(project)
    writeFileSync(path.join(project, "tracked.txt"), "line1\nchanged\n")
    writeFileSync(path.join(project, "notes.txt"), "untracked text\n")
    writeFileSync(path.join(project, "image.bin"), new Uint8Array([0, 1, 2, 3]))

    const withoutUntracked = await call("GET", "/api/vcs/diff?mode=working&untracked=false")
    expect(withoutUntracked.status).toBe(200)
    expect(withoutUntracked.body.data.map((item: { file: string }) => item.file)).toEqual(["tracked.txt"])

    const withUntracked = await call("GET", "/api/vcs/diff?mode=working&untracked=true")
    expect(withUntracked.status).toBe(200)
    expect(withUntracked.body.data.map((item: { file: string }) => item.file)).toEqual(["tracked.txt", "notes.txt"])

    const workingFiles = await call("GET", "/api/vcs/diff?mode=working&untracked=files")
    expect(workingFiles.status).toBe(200)
    expect(workingFiles.body.data.map((item: { file: string }) => item.file)).toEqual(["tracked.txt", "notes.txt"])

    const branchFiles = await call("GET", "/api/vcs/diff?mode=branch&untracked=files")
    expect(branchFiles.status).toBe(200)
    expect(branchFiles.body.data.map((item: { file: string }) => item.file)).toEqual(["tracked.txt", "notes.txt"])

    const committedFiles = await call("GET", "/api/vcs/diff?mode=committed&untracked=files")
    expect(committedFiles.status).toBe(200)
    expect(committedFiles.body.data).toEqual([])

    expect((await call("GET", "/api/vcs/diff?mode=branch&base=--output=/tmp/pwn")).status).toBe(400)
    expect((await call("GET", "/api/vcs/diff?mode=working&context=abc")).status).toBe(400)
  })

  test("vcs base branch auto-detection checks common default branches when origin/HEAD is unset", async () => {
    initGitRepo(project)
    git(project, "checkout", "-b", "feat/demo")
    writeFileSync(path.join(project, "feature.txt"), "feature line\n")
    git(project, "add", "feature.txt")
    git(project, "commit", "-m", "feat: add feature")

    // No origin/HEAD, local `main` exists -> detects `main` and diffs feature branch against it.
    const withMain = await call("GET", "/api/vcs/base")
    expect(withMain.status).toBe(200)
    expect(withMain.body.data).toEqual({ name: "main", ref: "main", source: "default" })
    const branchDiff = await call("GET", "/api/vcs/diff?mode=branch&untracked=files")
    expect(branchDiff.status).toBe(200)
    expect(branchDiff.body.data.map((item: { file: string }) => item.file)).toEqual(["feature.txt"])

    // When `refs/remotes/origin/main` exists (without origin/HEAD), it takes priority over local `main`.
    const mainSha = git(project, "rev-parse", "refs/heads/main").trim()
    git(project, "update-ref", "refs/remotes/origin/main", mainSha)
    const withOriginMain = await call("GET", "/api/vcs/base")
    expect(withOriginMain.body.data).toEqual({ name: "origin/main", ref: "origin/main", source: "default" })
    git(project, "update-ref", "-d", "refs/remotes/origin/main")

    // Without `main`, falls back to local `master`.
    git(project, "branch", "-m", "main", "master")
    const withMaster = await call("GET", "/api/vcs/base")
    expect(withMaster.body.data).toEqual({ name: "master", ref: "master", source: "default" })

    // When neither origin/main, origin/master, main, nor master exists, falls back to current branch.
    git(project, "branch", "-m", "master", "develop")
    const fallback = await call("GET", "/api/vcs/base")
    expect(fallback.body.data).toEqual({ name: "feat/demo", ref: "feat/demo", source: "default" })
  })

  test("vcs status reports modified, added (with untracked line counts), and deleted files", async () => {
    initGitRepo(project)
    writeFileSync(path.join(project, "tracked.txt"), "line1\nline2\nline3\n")
    writeFileSync(path.join(project, "new.txt"), "hello\n")
    writeFileSync(path.join(project, "multiline.txt"), "one\ntwo\nthree")
    writeFileSync(path.join(project, "empty.txt"), "")
    writeFileSync(path.join(project, "binary.bin"), new Uint8Array([0, 1, 2, 3]))

    const status = await call("GET", "/api/vcs/status")
    expect(status.status).toBe(200)
    expect(status.body.data).toEqual([
      { file: "tracked.txt", additions: 1, deletions: 0, status: "modified" },
      { file: "binary.bin", additions: 0, deletions: 0, status: "added" },
      { file: "empty.txt", additions: 0, deletions: 0, status: "added" },
      { file: "multiline.txt", additions: 3, deletions: 0, status: "added" },
      { file: "new.txt", additions: 1, deletions: 0, status: "added" },
    ])
  })

  test("session move expands ~, resolves relative paths against the session directory, and rejects nonexistent targets", async () => {
    const subpkg = path.join(project, "subpkg")
    mkdirSync(subpkg)
    const regularFile = path.join(project, "plain.txt")
    writeFileSync(regularFile, "hi\n")

    await call("POST", "/api/session", { id: "ses_cd", model: { providerID: "fake", id: "m1" } })

    // Relative path resolves against session's current directory (project -> project/subpkg -> project).
    expect((await call("POST", "/api/session/ses_cd/move", { directory: "subpkg" })).status).toBe(204)
    expect(core.store.session("ses_cd")?.directory).toBe(subpkg)
    expect((await call("POST", "/api/session/ses_cd/move", { directory: ".." })).status).toBe(204)
    expect(core.store.session("ses_cd")?.directory).toBe(project)

    // `~` expands to home directory.
    expect((await call("POST", "/api/session/ses_cd/move", { directory: "~" })).status).toBe(204)
    expect(core.store.session("ses_cd")?.directory).toBe(os.homedir())

    // Nonexistent path returns 404 LocationNotFoundError and leaves session directory unchanged.
    const missing = await call("POST", "/api/session/ses_cd/move", { directory: path.join(project, "nonexistent") })
    expect(missing.status).toBe(404)
    expect(missing.body._tag).toBe("LocationNotFoundError")
    expect(core.store.session("ses_cd")?.directory).toBe(os.homedir())

    // Regular file returns 400 and leaves session directory unchanged.
    const notDir = await call("POST", "/api/session/ses_cd/move", { directory: regularFile })
    expect(notDir.status).toBe(400)
    expect(core.store.session("ses_cd")?.directory).toBe(os.homedir())
  })

  test("worktree list marks linked worktrees, create validates names, dirty delete requires force, and events emit", async () => {
    initGitRepo(project)

    expect((await call("POST", "/api/worktree", { name: ".." })).status).toBe(400)
    expect((await call("POST", "/api/worktree", { name: "." })).status).toBe(400)
    expect((await call("POST", "/api/worktree", { name: "-bad" })).status).toBe(400)
    expect((await call("POST", "/api/worktree", { from: "--orphan" })).status).toBe(400)

    const created = await call("POST", "/api/worktree", { name: "feature-1" })
    expect(created.status).toBe(200)
    const wtDir = created.body.directory as string
    expect(wtDir).toContain(path.join(root, "worktrees"))
    expect(forwarded).toContain("worktree.updated")

    const list = await call("GET", "/api/worktree")
    expect(list.status).toBe(200)
    const mainEntry = list.body.find((item: { directory: string }) => realpathSync(item.directory) === realpathSync(project))
    const linkedEntry = list.body.find((item: { directory: string }) => realpathSync(item.directory) === realpathSync(wtDir))
    expect(mainEntry.strategy).toBeUndefined()
    expect(linkedEntry.strategy).toBe("git")

    // Dirty the worktree so non-forced removal asks for force.
    writeFileSync(path.join(wtDir, "dirty.txt"), "uncommitted")
    const dirtyRemove = await call("DELETE", "/api/worktree", { directory: wtDir, force: false })
    expect(dirtyRemove.status).toBe(400)
    expect(dirtyRemove.body._tag).toBe("WorktreeError")
    expect(dirtyRemove.body.data?.forceRequired).toBe(true)

    const forcedRemove = await call("DELETE", "/api/worktree", { directory: wtDir, force: true })
    expect(forcedRemove.status).toBe(204)

    forwarded.length = 0
    expect((await call("POST", "/api/worktree/refresh", {})).status).toBe(204)
    expect(forwarded).toContain("worktree.updated")
  })

  test("worktree cleanup previews and removes merged worktrees Mi created", async () => {
    initGitRepo(project)
    const created = await call("POST", "/api/worktree", { name: "done" })
    const wtDir = created.body.directory as string
    writeFileSync(path.join(wtDir, "done.txt"), "done")
    git(wtDir, "add", ".")
    git(wtDir, "commit", "-m", "done")
    git(project, "merge", "--no-ff", "-m", "merge", "mi/done")

    const preview = await call("POST", "/api/rpc/mi.worktree/cleanup", { input: { apply: false, manual: true } })
    expect(preview.body.output.remove.map((item: { directory: string }) => item.directory)).toEqual([wtDir])
    expect(preview.body.output.removed).toEqual([])

    forwarded.length = 0
    const applied = await call("POST", "/api/rpc/mi.worktree/cleanup", { input: { apply: true } })
    expect(applied.body.output.removed).toEqual([wtDir])
    expect(forwarded).toContain("worktree.updated")
    expect(git(project, "branch", "--list", "mi/done").trim()).toBe("")
  })
})

describe("catalog, harness, native and media", () => {
  test("project endpoints, info tmp path, skill slash stripping, and decoded error IDs", async () => {
    fake.known = () => ({
      installed: true,
      models: [{ id: "m1", name: "M1" }],
      defaultModel: "m1",
      commands: [
        { name: "/review", description: "Review code", skill: true, skillOrigin: "shared" },
        { name: "/help", description: "Help" },
        { name: "/github:issue (MCP)", description: "Create issue", source: "mcp" },
      ],
      checkedAt: 0,
    })

    const projects = await call("GET", "/api/project")
    expect(projects.status).toBe(200)
    expect(Array.isArray(projects.body)).toBe(true)
    expect(projects.body).toHaveLength(1)
    const proj = projects.body[0]
    expect(proj.canonical).toBe(project)

    const single = await call("GET", `/api/project/${encodeURIComponent(proj.id)}`)
    expect(single.status).toBe(200)
    expect(single.body.id).toBe(proj.id)
    expect((await call("GET", "/api/project/proj_missing")).status).toBe(404)

    const info = await call("GET", "/api/info")
    expect(info.body.paths.tmp).toBe(path.join(os.tmpdir(), "mi"))

    const missingProvider = await call("GET", "/api/provider/foo%20bar")
    expect(missingProvider.status).toBe(404)
    expect(missingProvider.body.message).toBe("No harness foo bar")
    expect((await call("GET", "/api/provider/%ZZ")).status).toBe(400)

    const cmds = await call("GET", "/api/command")
    expect(cmds.body.data).toEqual([
      { name: "help", description: "Help" },
      { name: "github:issue (MCP)", description: "Create issue", source: "mcp" },
    ])

    const skills = await call("GET", "/api/skill")
    expect(skills.body.data).toEqual([{ id: "review", name: "review", description: "Review code", origin: "shared", path: "", content: "" }])
  })

  test("harness get is read-only, refresh deduplicates and skips uninstalled, and warning maps to warning status", async () => {
    let checkCalls = 0
    let resolveCheck: (() => void) | undefined
    const installedDriver = new FakeDriver("installed", "Installed")
    installedDriver.status = async () => {
      checkCalls++
      await new Promise<void>((resolve) => {
        resolveCheck = resolve
      })
      return { installed: true, models: [{ id: "m1", name: "M1" }], defaultModel: "m1", warning: "Rate limited", checkedAt: Date.now() }
    }
    const missingDriver = new FakeDriver("missing", "Missing")
    let missingChecks = 0
    missingDriver.known = () => ({ installed: false, models: [], checkedAt: 0 })
    missingDriver.status = async () => {
      missingChecks++
      return { installed: false, models: [], checkedAt: Date.now() }
    }

    const localRoot = mkdtempSync(path.join(os.tmpdir(), "mi-harness-"))
    const localCore = new Core({ dataDir: localRoot, configFile: path.join(localRoot, "config.json"), log: () => {}, drivers: [installedDriver, missingDriver], flushMs: 0 })
    const localBridge = new Bridge({ host: connect(localCore), directory: project, dataDir: localRoot, mode: "ask" })
    const localEvents: CoreEvent[] = []
    const origEmit = localBridge.events.emit.bind(localBridge.events)
    localBridge.events.emit = (event) => {
      localEvents.push(event)
      origEmit(event)
    }

    const post = async (pathname: string, payload: unknown) => {
      const res = await localBridge.fetch(`http://mi.localhost${pathname}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      })
      return { status: res.status, body: await res.json() }
    }

    try {
      // `get` is read-only and does not trigger a check.
      const got = await post("/api/rpc/mi.harness/get", { input: { id: "installed" } })
      expect(got.status).toBe(200)
      expect(checkCalls).toBe(0)

      // Concurrent bulk refreshes deduplicate checks and skip uninstalled harnesses.
      const [r1, r2] = await Promise.all([
        post("/api/rpc/mi.harness/refresh", { input: {} }),
        post("/api/rpc/mi.harness/refresh", { input: {} }),
      ])
      expect(checkCalls).toBe(1)
      expect(missingChecks).toBe(0)
      const viewWhileChecking = r1.body.output.harnesses.find((h: { id: string }) => h.id === "installed")
      expect(viewWhileChecking.idle?.checking).toBe(true)
      expect(r2.body.output.harnesses.find((h: { id: string }) => h.id === "installed").idle?.checking).toBe(true)

      resolveCheck?.()
      await settle(30)

      const harnessEvents = localEvents.filter((e) => e.type === "rpc.mi.harness.updated")
      expect(harnessEvents.length).toBeGreaterThanOrEqual(2)
      const finished = (harnessEvents.at(-1)!.data as { harness: { status: string; message?: string } }).harness
      expect(finished.status).toBe("warning")
      expect(finished.message).toBe("Rate limited")

      expect(
        harnessView({
          id: "x",
          name: "X",
          status: { installed: true, models: [], warning: "Heads up", checkedAt: 1 },
        }).status,
      ).toBe("warning")
    } finally {
      localBridge.close()
      await localCore.close()
      rmSync(localRoot, { recursive: true, force: true })
    }
  })

  test("catalog updates broadcast to all tracked directories", async () => {
    const worktree = mkdtempSync(path.join(os.tmpdir(), "mi-wt-"))
    try {
      // Accessing the worktree tracks it on the bridge.
      await call("GET", `/api/location?location[directory]=${encodeURIComponent(worktree)}`)
      emitted.length = 0
      bridge.useHarness("fake")
      const commandDirs = emitted.filter((e) => e.type === "command.updated").map((e) => e.location?.directory)
      expect(commandDirs).toContain(project)
      expect(commandDirs).toContain(worktree)
    } finally {
      rmSync(worktree, { recursive: true, force: true })
    }
  })

  test("native import recognizes worktree directories and calls useHarness", async () => {
    const wt = path.join(root, "worktrees", "wt-1")
    mkdirSync(wt, { recursive: true })
    fake.native = [{ id: "u1", role: "user", time: 1, text: "wt work" }]
    emitted.length = 0
    const res = await call("POST", "/api/rpc/mi.native/import", { input: { harness: "fake", id: "native-1", directory: wt } })
    expect(res.status).toBe(200)
    const proj = (await call("GET", "/api/project")).body[0]
    expect(res.body.output.session.projectID).toBe(proj.id)
    expect(emitted.some((e) => e.type === "command.updated")).toBe(true)
  })

  test("media deduplicates attachments by SHA-256, rejects bad percent encoding, and handles root directory", async () => {
    const attachDir = path.join(root, "attach-test")
    const dataUri = `data:text/plain;base64,${Buffer.from("same content").toString("base64")}`
    const first = await promptFiles({ files: [{ uri: dataUri, name: "a.txt" }], directory: project, attachmentsDir: attachDir })
    const second = await promptFiles({ files: [{ uri: dataUri, name: "a.txt" }], directory: project, attachmentsDir: attachDir })
    expect(first.files[0]!.path).toBe(second.files[0]!.path)

    await expect(
      promptFiles({ files: [{ uri: "data:text/plain,%ZZ", name: "bad.txt" }], directory: project, attachmentsDir: attachDir }),
    ).rejects.toThrow("malformed percent-encoding")

    // When directory is "/", text files remain mentions (inProject === true).
    const txt = path.join(project, "root-check.txt")
    writeFileSync(txt, "hello")
    const atRoot = await promptFiles({
      files: [{ uri: Bun.pathToFileURL(txt).href }],
      directory: "/",
      attachmentsDir: attachDir,
    })
    expect(atRoot.files).toEqual([])
    expect(atRoot.shown).toHaveLength(1)
  })

  test("scoped event forwarding drops transcript deltas for unwatched sessions while keeping lifecycle events", async () => {
    const other = core.create({ directory: root, harness: "fake", model: "m1", mode: "ask" })
    forwarded.length = 0
    await core.prompt(other.id, { id: "msg_other", text: "hi", files: [], delivery: "steer" })
    fake.last.host.emit({ type: "text.delta", id: "t1", delta: "secret stream" })
    fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    await settle()

    expect(forwarded).not.toContain("session.text.delta")
    expect(forwarded).toContain("session.execution.succeeded")
  })

  test("falls back to session.view when connected to an older host without granular session RPCs", async () => {
    const legacyMethods = new Set([
      "session.info",
      "session.messages",
      "session.message",
      "session.permissions",
      "session.forms",
      "session.inbox",
    ])
    const base = connect(core)
    const legacyHost: HostConnection = {
      ...base,
      call: (async (method: string, params?: unknown) => {
        if (legacyMethods.has(method)) throw new HostError(`Unknown method ${method}`, 400)
        return (base.call as (m: string, p?: unknown) => Promise<unknown>)(method, params)
      }) as HostConnection["call"],
    }
    const legacyBridge = new Bridge({ host: legacyHost, directory: project, dataDir: root, mode: "ask" })
    const legacyCall = async (method: string, pathname: string, body?: unknown) => {
      const response = await legacyBridge.fetch(`http://mi.localhost${pathname}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : undefined }
    }
    try {
      const created = await legacyCall("POST", "/api/session", { id: "ses_legacy", model: { providerID: "fake", id: "m1" } })
      expect(created.status).toBe(200)
      const img = `data:image/png;base64,${Buffer.from("png").toString("base64")}`
      const sent = await legacyCall("POST", "/api/session/ses_legacy/prompt", {
        id: "msg_legacy_1",
        text: "with image",
        files: [{ uri: img, name: "shot.png" }],
      })
      expect(sent.status).toBe(200)
      fake.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
      await settle()

      expect((await legacyCall("GET", "/api/session/ses_legacy")).body.data.id).toBe("ses_legacy")
      expect((await legacyCall("GET", "/api/session/ses_legacy/message")).body.data.length).toBeGreaterThan(0)
      expect((await legacyCall("GET", "/api/session/ses_legacy/message/msg_legacy_1")).body.data.id).toBe("msg_legacy_1")
      expect((await legacyCall("GET", "/api/session/ses_legacy/permission")).body.data).toEqual([])
      expect((await legacyCall("GET", "/api/session/ses_legacy/form")).body.data).toEqual([])
      expect((await legacyCall("GET", "/api/session/ses_legacy/inbox")).body.data).toEqual([])
    } finally {
      legacyBridge.close()
    }
  })

  test("mi.host sudo.pending and sudo.reply route pending sudo prompts and validate input", async () => {
    core.sudoEndpoint = "http://127.0.0.1:1/sudo/askpass"
    core.askpassCommand = [process.execPath, "askpass"]
    const created = await call("POST", "/api/session", { model: { providerID: "fake", id: "m1" } })
    const sessionId = created.body.data.id as string
    await call("POST", `/api/session/${sessionId}/prompt`, { id: "msg_sudo_1", text: "go" })
    const sudoUrl = fake.last.input.env?.MI_SUDO_URL ?? ""
    const sudoToken = sudoUrl.split("/").pop()!
    expect(sudoToken).toBeTruthy()

    const askPromise = core.serveSudoAskpass(
      new Request(sudoUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: "sudo id", prompt: "[sudo] password: ", cwd: project }),
      }),
      sudoToken,
    )!
    await waitUntil(() => forwarded.includes("mi.sudo.requested"))

    expect(forwarded).toContain("mi.sudo.requested")
    const pending = await call("POST", "/api/rpc/mi.host/sudo.pending", { input: {} })
    expect(pending.status).toBe(200)
    expect(pending.body.output).toHaveLength(1)
    const reqId = pending.body.output[0].id as string

    expect((await call("POST", "/api/rpc/mi.host/sudo.reply", { input: {} })).status).toBe(400)
    const replied = await call("POST", "/api/rpc/mi.host/sudo.reply", {
      input: { id: reqId, reply: { action: "approve", password: "bridge-test-password" } },
    })
    expect(replied.status).toBe(200)
    expect(replied.body.output).toEqual({ ok: true })

    const askRes = await askPromise
    expect(askRes.status).toBe(200)
    expect(await askRes.json()).toEqual({ password: "bridge-test-password" })
    expect(forwarded).toContain("mi.sudo.resolved")
  })

  test("BridgeSharedCache shares Files and harness.list across windows and invalidates on catalog events", async () => {
    const shared = new BridgeSharedCache()
    let harnessCalls = 0
    const eventListeners = new Set<(events: ReadonlyArray<HostEvent>) => void>()
    const reconnectListeners = new Set<() => void>()
    const makeHost = (): HostConnection => ({
      call: (async (method: string) => {
        if (method === "harness.list") {
          harnessCalls++
          return []
        }
        return null
      }) as HostConnection["call"],
      onEvents: (listener) => {
        eventListeners.add(listener)
        return () => eventListeners.delete(listener)
      },
      onReconnect: (listener) => {
        reconnectListeners.add(listener)
        return () => reconnectListeners.delete(listener)
      },
    })

    const b1 = new Bridge({ host: makeHost(), directory: project, dataDir: root, shared })
    const b2 = new Bridge({ host: makeHost(), directory: project, dataDir: root, shared })
    try {
      expect(b1.files).toBe(b2.files)
      expect(b1.filesFor(project)).toBe(b2.filesFor(project))

      await Promise.all([b1.harnesses(), b2.harnesses()])
      expect(harnessCalls).toBe(1)

      // Closing one window leaves the shared cache intact for other windows.
      b1.close()
      await b2.harnesses()
      expect(harnessCalls).toBe(1)

      // A catalog update invalidates the shared harness list.
      for (const listener of eventListeners) listener([{ type: "provider.updated", data: {} }])
      await b2.harnesses()
      expect(harnessCalls).toBe(2)

      // Host reconnect invalidates it as well.
      for (const listener of reconnectListeners) listener()
      await b2.harnesses()
      expect(harnessCalls).toBe(3)
    } finally {
      b1.close()
      b2.close()
      shared.dispose()
    }
  })

  test("POST /api/session/:id/shell forwards each window Bridge's env to session.shell and mi.host/info routes host.info", async () => {
    const created = await call("POST", "/api/session", { title: "env test" })
    const sessionID = created.body.data.id as string

    const win2Calls: Array<{ method: string; params: unknown }> = []
    const hostProxy: HostConnection = {
      call: (async (method: string, params?: unknown) => {
        win2Calls.push({ method, params })
        if (method === "host.info") return { pid: 4242, build: "test", working: false }
        return (core as unknown as Record<string, unknown>) && method === "session.shell"
          ? core.session((params as { session: string }).session).shell(
              (params as { command: string }).command,
              (params as { id?: string }).id,
              (params as { env?: Record<string, string> }).env,
            )
          : null
      }) as HostConnection["call"],
      onEvents: () => () => true,
      onReconnect: () => () => true,
    }

    const win2Bridge = new Bridge({
      host: hostProxy,
      directory: project,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        MI_WINDOW_TAG: "window-two",
      },
      dataDir: root,
    })
    try {
      const shellRes = await win2Bridge.fetch(`http://mi.localhost/api/session/${sessionID}/shell`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "sh_win2", command: 'printf "%s" "$MI_WINDOW_TAG"' }),
      })
      expect(shellRes.status).toBe(204)
      const shellCall = win2Calls.find((entry) => entry.method === "session.shell")
      expect(shellCall?.params).toMatchObject({
        session: sessionID,
        id: "sh_win2",
        env: { MI_WINDOW_TAG: "window-two" },
      })
      const msg = core.view(sessionID).messages.at(-1) as unknown as { output: { output: string } }
      expect(msg.output.output).toBe("window-two")

      const infoRes = await win2Bridge.fetch("http://mi.localhost/api/rpc/mi.host/info", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      })
      expect(infoRes.status).toBe(200)
      expect(await infoRes.json()).toEqual({ output: { pid: 4242, build: "test", working: false } })
    } finally {
      win2Bridge.close()
    }
  })
})
