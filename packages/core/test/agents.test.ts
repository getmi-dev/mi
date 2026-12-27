// Subagent presets: built-in defaults (reviewer, scout, worker), user & project overrides, disabling via config or
// frontmatter, permission fencing, and running presets through Mi's `subagent` MCP tool.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { DEFAULT_AGENTS, loadAgents, parseAgent, parseSubagentsConfig } from "../src/agents"
import { Core } from "../src/core"
import { judge, policyFor } from "../src/permissions"
import { subjectFor } from "../src/subject"
import { FakeDriver } from "./fake-driver"
import { waitUntil } from "./fixture"

let root: string

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mi-agents-"))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const file = (name: string, fields: string, body = "Do the thing.") => `---\n${fields.replaceAll("NAME", name)}\n---\n${body}\n`

function write(dir: string, name: string, text: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, `${name}.md`), text)
}

describe("subagent preset files", () => {
  test("parses frontmatter fields (mode, harness, model, effort, worktree, permissions) and body", () => {
    const parsed = parseAgent(
      file(
        "auditor",
        [
          "name: NAME",
          'description: "Audits: carefully"',
          "mode: plan",
          "harness: codex",
          "model: gpt-5.4",
          "effort: high",
          "worktree: false",
          "permissions:",
          "  edit: deny",
          "  shell:",
          '    "git diff*": allow',
        ].join("\n"),
        "Audit the diff.",
      ),
      "/a/auditor.md",
      "user",
    )
    expect(parsed).toEqual({
      agent: {
        name: "auditor",
        description: "Audits: carefully",
        mode: "plan",
        harness: "codex",
        model: "gpt-5.4",
        effort: "high",
        permissions: [
          { action: "edit", resource: "*", effect: "deny" },
          { action: "shell", resource: "git diff*", effect: "allow" },
        ],
        prompt: "Audit the diff.",
        source: "/a/auditor.md",
        scope: "user",
      },
    })
    expect(parseAgent(file("x", "name: NAME\ndescription: d\nworktree: true"), "/a/x.md", "project")).toMatchObject({
      agent: { mode: "build", worktree: true, scope: "project" },
    })
  })

  test("invalid files say why: name differs, missing fields, bad mode, built-in primary names", () => {
    const error = (text: string, name = "reviewer") => (parseAgent(text, `/a/${name}.md`, "user") as { error?: string }).error
    expect(error(file("other", "name: NAME\ndescription: d"))).toContain('differs from the file name "reviewer"')
    expect(error(file("reviewer", "description: d"))).toContain("`name` is required")
    expect(error(file("reviewer", "name: NAME"))).toContain("`description` is required")
    expect(error(file("reviewer", "name: NAME\ndescription: d\nmode: auto"))).toContain("`mode`")
    expect(error(file("build", "name: NAME\ndescription: d"), "build")).toContain("built-in")
    expect(error(file("plan", "name: NAME\ndescription: d"), "plan")).toContain("built-in")
    expect(error(file("reviewer", "name: NAME\ndescription: d", ""))).toContain("empty")
    expect(error("no frontmatter")).toBe("no frontmatter")
    expect(error(file("a b", "name: NAME\ndescription: d"), "a b")).toContain("not a valid name")
  })

  test("ships reviewer, scout, and worker by default; user/project override or disable them", async () => {
    const user = path.join(root, "user")
    const project = path.join(root, "project")
    const defaults = await loadAgents({ user: path.join(root, "missing") })
    expect(defaults.agents.map((a) => a.name)).toEqual(DEFAULT_AGENTS.map((a) => a.name))
    expect(defaults.agents.map((a) => a.name)).toEqual(["reviewer", "scout", "worker"])

    write(user, "reviewer", file("reviewer", "name: NAME\ndescription: user reviewer"))
    write(user, "writer", file("writer", "name: NAME\ndescription: writes"))
    write(user, "broken", file("other", "name: NAME\ndescription: d"))
    write(project, "reviewer", file("reviewer", "name: NAME\ndescription: project reviewer"))

    expect(parseSubagentsConfig(undefined)).toEqual({ enabled: true, disabled: new Set() })
    expect(parseSubagentsConfig(true)).toEqual({ enabled: true, disabled: new Set() })
    expect(parseSubagentsConfig(false)).toEqual({ enabled: false, disabled: new Set() })
    const { enabled, disabled } = parseSubagentsConfig({ worker: false, scout: false, reviewer: true })
    expect(enabled).toBe(true)
    const { agents, warnings } = await loadAgents({ user, project, disabled })
    expect(agents.map((agent) => [agent.name, agent.description, agent.scope])).toEqual([
      ["reviewer", "project reviewer", "project"],
      ["writer", "writes", "user"],
    ])
    expect(warnings).toEqual([expect.stringContaining("broken.md skipped")])
  })

  test("built-in @reviewer and @scout allow read-only file inspection shell commands while denying edits, mutations, and denied .env reads", () => {
    for (const presetName of ["reviewer", "scout"] as const) {
      const preset = DEFAULT_AGENTS.find((a) => a.name === presetName)!
      const policy = policyFor({
        mode: "full-access",
        user: [{ action: "read", resource: "*.env", effect: "deny" }],
        agent: preset.permissions,
      })

      const check = (tool: string, input: Record<string, unknown>) => judge(policy, subjectFor(tool, input, "/repo")).effect

      // Read-only file & git inspection commands (needed by Codex, which reads files via bash) are allowed.
      expect(check("bash", { command: "nl -ba src/math.ts" })).toBe("allow")
      expect(check("bash", { command: "cat src/math.ts" })).toBe("allow")
      expect(check("bash", { command: "head -n 20 src/math.ts" })).toBe("allow")
      expect(check("bash", { command: "tail -n 20 src/math.ts" })).toBe("allow")
      expect(check("bash", { command: "sed -n '1,10p' src/math.ts" })).toBe("allow")
      expect(check("bash", { command: "rg foo src/" })).toBe("allow")
      expect(check("bash", { command: "ls -la src" })).toBe("allow")
      expect(check("bash", { command: "find src -name '*.ts'" })).toBe("allow")
      expect(check("bash", { command: "wc -l src/math.ts" })).toBe("allow")
      expect(check("bash", { command: "pwd" })).toBe("allow")
      expect(check("bash", { command: "git diff HEAD~1" })).toBe("allow")
      expect(check("bash", { command: "git ls-files | head -40" })).toBe("allow")
      expect(check("bash", { command: "git status --short --branch; git diff HEAD -- src/math.ts; nl -ba src/math.ts; git ls-files | head -40" })).toBe("allow")
      expect(check("bash", { command: "git rev-parse --show-toplevel" })).toBe("allow")
      expect(check("bash", { command: "git grep average src/" })).toBe("allow")
      expect(check("bash", { command: "git blame src/math.ts" })).toBe("allow")

      // Edits, mutating shell commands, redirections, in-place sed, and denied .env reads remain denied.
      expect(check("edit", { path: "src/math.ts" })).toBe("deny")
      expect(check("bash", { command: "rm -rf dist" })).toBe("deny")
      expect(check("bash", { command: "touch new.ts" })).toBe("deny")
      expect(check("bash", { command: "sed -i 's/a/b/' src/math.ts" })).toBe("deny")
      expect(check("bash", { command: "cat src/math.ts > copy.ts" })).toBe("deny")
      expect(check("bash", { command: "cat .env" })).toBe("deny")
      expect(judge(policy, { action: "sudo", resources: ["id"], external: [], save: [], metadata: {} }).effect).toBe("deny")
      expect(judge(policy, { action: "git.worktree", resources: ["mi/x"], external: [], save: [], metadata: {} }).effect).toBe("deny")
    }
  })
})

describe("primary modes and subagent presets in Core", () => {
  let core: Core
  let claude: FakeDriver
  let codex: FakeDriver
  let project: string

  beforeEach(() => {
    project = path.join(root, "project")
    mkdirSync(project)
    claude = new FakeDriver("claude", "Claude Code")
    codex = new FakeDriver("codex", "Codex")
    core = new Core({
      dataDir: root,
      configFile: path.join(root, "config.json"),
      log: () => {},
      drivers: [claude, codex],
      flushMs: 0,
    })
    core.mcpEndpoint = "http://127.0.0.1:9999/mcp"
  })

  afterEach(async () => {
    await core.close()
  })

  test("primary mode only accepts build and plan; agentList exposes built-in defaults and subagents: false gates only the MCP tool", async () => {
    const listed = await core.agentList(project)
    expect(listed.agents.map((a) => a.name)).toEqual(["reviewer", "scout", "worker"])

    writeFileSync(path.join(root, "config.json"), JSON.stringify({ subagents: { worker: false } }))
    const afterDisable = await core.agentList(project)
    expect(afterDisable.agents.map((a) => a.name)).toEqual(["reviewer", "scout"])

    writeFileSync(path.join(root, "config.json"), JSON.stringify({ subagents: false }))
    const afterOff = await core.agentList(project)
    expect(afterOff.agents.map((a) => a.name)).toEqual(["reviewer", "scout", "worker"])

    const { id } = core.create({ directory: project, harness: "claude", model: "m1", mode: "full-access" })
    await core.prompt(id, { id: "msg_off", text: "hi", files: [], delivery: "steer" })
    const miUrl = claude.last.input.mcpServers!.find((s) => s.name === "mi")!
    const token = miUrl.type === "remote" ? miUrl.url.split("/").at(-1)! : ""
    const toolsRes = (await (await core.serveMcp(
      new Request("http://127.0.0.1/mcp/" + token, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      token,
    )!).json()) as { result: { tools: Array<{ name: string }> } }
    expect(toolsRes.result.tools.map((tool) => tool.name)).not.toContain("subagent")

    await core.setAgent(id, "plan")
    expect(core.store.session(id)).toMatchObject({ agent: "plan" })
    await core.setAgent(id, "build")
    expect(core.store.session(id)).toMatchObject({ agent: "build" })
    await expect(core.setAgent(id, "reviewer")).rejects.toThrow("Primary mode must be build or plan")
  })

  test("main sessions can start with a preset (start-only), preserve it across plan/build toggles and forks, and ignore worktree", async () => {
    write(
      path.join(root, "agents"),
      "reviewer",
      file(
        "reviewer",
        "name: NAME\ndescription: Codex reviewer\nmode: plan\nharness: codex\nmodel: m1\neffort: high\npermissions:\n  edit: deny",
        "Review strictly.",
      ),
    )

    // Defaults from preset apply when harness/model/variant are omitted.
    const info = await core.createForAgent({ directory: project, agent: "reviewer", mode: "full-access" })
    expect(info).toMatchObject({
      agent: "plan",
      model: { providerID: "codex", id: "m1", variant: "high" },
      metadata: { permissionMode: "full-access", customAgent: "reviewer" },
    })
    expect(core.info(info.id)).toMatchObject({
      agent: "plan",
      metadata: { permissionMode: "full-access", customAgent: "reviewer" },
    })

    // Switching primary workflow mode preserves customAgent and keeps its edit: deny floor.
    await core.setAgent(info.id, "build")
    expect(core.store.session(info.id)).toMatchObject({ agent: "build", customAgent: "reviewer" })
    expect(core.info(info.id)).toMatchObject({ agent: "build", metadata: { customAgent: "reviewer" } })

    await core.prompt(info.id, { id: "msg_rev", text: "review this", files: [], delivery: "steer" })
    expect(codex.last.input).toMatchObject({
      agent: "build",
      model: "m1",
      variant: "high",
      customAgent: { name: "reviewer", prompt: "Review strictly." },
    })
    const editVerdict = await codex.last.host.permission(
      { id: "t1", name: "edit", input: { file_path: "src/app.ts" }, native: { name: "Edit", input: { file_path: "src/app.ts" } } },
      new AbortController().signal,
    )
    expect(editVerdict.allow).toBe(false)

    // Explicit harness/model/variant override preset defaults.
    const overridden = await core.createForAgent({
      directory: project,
      agent: "reviewer",
      harness: "claude",
      model: "m1",
      variant: "low",
      mode: "ask",
    })
    expect(overridden).toMatchObject({
      agent: "plan",
      model: { providerID: "claude", id: "m1", variant: "low" },
      metadata: { permissionMode: "ask", customAgent: "reviewer" },
    })

    // Fork keeps customAgent.
    const forked = await core.fork(info.id)
    expect(forked).toMatchObject({ agent: "build", metadata: { customAgent: "reviewer" } })

    // worktree: true is ignored for main sessions (stays in project directory).
    const workerSession = await core.createForAgent({ directory: project, agent: "worker", mode: "full-access" })
    expect(workerSession).toMatchObject({
      agent: "build",
      location: { directory: project },
      metadata: { customAgent: "worker" },
    })

    // Unknown preset and unavailable preset harness are rejected.
    await expect(core.createForAgent({ directory: project, agent: "nobody", mode: "ask" })).rejects.toThrow('Unknown agent "nobody"')
    write(path.join(root, "agents"), "ghost", file("ghost", "name: NAME\ndescription: d\nharness: missing"))
    await expect(core.createForAgent({ directory: project, agent: "ghost", mode: "ask" })).rejects.toThrow('Harness "missing"')
  })

  test("subagent MCP tool runs a preset with its harness, model, mode, prompt, and read-only permissions", async () => {
    write(
      path.join(root, "agents"),
      "reviewer",
      file("reviewer", "name: NAME\ndescription: Codex reviewer\nmode: plan\nharness: codex\nmodel: m1\npermissions:\n  edit: deny", "Review strictly."),
    )
    const { id } = core.create({ directory: project, harness: "claude", model: "m1", mode: "full-access" })
    await core.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })
    const miUrl = claude.last.input.mcpServers!.find((s) => s.name === "mi")!
    const token = miUrl.type === "remote" ? miUrl.url.split("/").at(-1)! : ""

    // Call subagent with only `agent: "reviewer"` — picks up codex, m1, plan mode, and preset prompt/permissions.
    const callPromise = core.serveMcp(
      new Request("http://127.0.0.1/mcp/" + token, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "subagent", arguments: { agent: "reviewer", prompt: "Check src/app.ts" } },
        }),
      }),
      token,
    )!
    await waitUntil(() => codex.sessions.length > 0)
    expect(codex.last.input).toMatchObject({
      agent: "plan",
      model: "m1",
      customAgent: { name: "reviewer", prompt: "Review strictly." },
    })

    // Preset's `edit: deny` blocks edits even though the parent session is in full-access mode.
    const editVerdict = await codex.last.host.permission(
      { id: "t1", name: "edit", input: { file_path: "src/app.ts" }, native: { name: "Edit", input: { file_path: "src/app.ts" } } },
      new AbortController().signal,
    )
    expect(editVerdict.allow).toBe(false)

    codex.last.host.emit({ type: "text.done", id: "txt1", text: "Looks good." })
    codex.last.host.emit({ type: "turn.completed", outcome: "succeeded" })
    const response = (await (await callPromise).json()) as { result: { content: Array<{ text: string }> } }
    expect(response.result.content[0]?.text).toBe("Looks good.")
  })
})
