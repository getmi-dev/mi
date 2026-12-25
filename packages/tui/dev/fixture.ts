// Launches the TUI against a fake, in-process OpenCode client so the UI can be eyeballed without a server.
// Derived from upstream's test fixture (test/fixture/app.ts, test/fixture/tui-client.ts).
//
//   bun run dev:fixture
//
// Requests go through `server.fetch` (no socket), which is how the Mi bridge plugs in.
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import type {
  AgentInfo,
  ModelInfo,
  PermissionRequest,
  ProviderInfo,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageInfo,
} from "@opencode/client"
import { run } from "../src/app"
import type { Config } from "../src/config"
import { createEventStream, createFetch, json } from "../test/fixture/tui-client"
import type { Harness } from "../src/util/harness"

const directory = "/tmp/mi/demo"
const project = { id: "proj_demo", directory, canonical: directory }
const location = { directory, project }
const now = Date.now()

const agents = [
  { id: "build", name: "build", mode: "primary", hidden: false, permissions: [] },
  { id: "plan", name: "plan", mode: "primary", hidden: false, permissions: [] },
] as unknown as AgentInfo[]
const providers = [
  { id: "codex", name: "Codex", activation: "enabled", package: "" },
  { id: "claude", name: "Claude Code", activation: "enabled", package: "" },
] as unknown as ProviderInfo[]
const model = (providerID: string, id: string, name: string) =>
  ({
    id,
    modelID: id,
    providerID,
    name,
    variants: [],
    capabilities: {},
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: 400_000, output: 128_000 },
    time: { released: 0 },
  }) as unknown as ModelInfo
const models = [model("codex", "gpt-5-codex", "GPT-5 Codex"), model("claude", "sonnet", "Claude Sonnet")]

const session = (id: string, title: string, minutesAgo: number): SessionInfo => ({
  id,
  title,
  projectID: project.id,
  location: { directory },
  agent: "build",
  model: { providerID: "codex", id: "gpt-5-codex" },
  cost: 0.42,
  tokens: { input: 18_200, output: 2_400, reasoning: 900, cache: { read: 52_000, write: 0 } },
  time: { created: now - minutesAgo * 60_000, updated: now - minutesAgo * 60_000 + 30_000 },
  // The bridge reports each session's permission mode here.
  metadata: { permissionMode: "accept-edits" },
})

const main = session("ses_demo_main", "Tidy up the config loader", 3)
const second = session("ses_demo_second", "Explain the build pipeline", 40)

const configDiff = `--- a/src/config.ts
+++ b/src/config.ts
@@ -1,9 +1,10 @@
 import { readFile } from "node:fs/promises"
+import path from "node:path"
 
-export async function loadConfig(file) {
-  const text = await readFile(file, "utf8")
-  return JSON.parse(text)
+export async function loadConfig(directory: string) {
+  const file = path.join(directory, "mi.json")
+  const text = await readFile(file, "utf8").catch(() => "{}")
+  return JSON.parse(text) as Record<string, unknown>
 }
 
 export const defaults = { theme: "mi" }
`

const readmeDiff = `--- a/README.md
+++ b/README.md
@@ -1,3 +1,5 @@
 # demo
 
-Run \`npm start\`.
+Run \`bun start\`.
+
+Configuration lives in \`mi.json\`.
`

const tool = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  output: string,
  metadata: Record<string, unknown> = {},
): SessionMessageAssistant["content"][number] =>
  ({
    type: "tool",
    id,
    name,
    time: { created: now - 150_000, ran: now - 149_000, completed: now - 148_000 },
    state: { status: "completed", input, content: [{ type: "text", text: output }], metadata },
  }) as SessionMessageAssistant["content"][number]

const assistant = (
  id: string,
  minutesAgo: number,
  content: SessionMessageAssistant["content"],
): SessionMessageAssistant => ({
  id,
  type: "assistant",
  agent: "build",
  model: { providerID: "codex", id: "gpt-5-codex" },
  time: { created: now - minutesAgo * 60_000, completed: now - minutesAgo * 60_000 + 20_000 },
  finish: "stop",
  tokens: { input: 9_100, output: 1_200, reasoning: 450, cache: { read: 26_000, write: 0 } },
  cost: 0.21,
  content,
})

// Oldest first here; the API returns newest first.
const transcripts: Record<string, SessionMessageInfo[]> = {
  [main.id]: [
    {
      id: "msg_demo_1",
      type: "user",
      time: { created: now - 3 * 60_000 },
      text: "The config loader ignores the project directory. Fix it, update the README and track the work in a todo list.",
    },
    assistant("msg_demo_2", 2.9, [
      {
        type: "reasoning",
        text: "**Locating the loader**\n\nThe loader takes a file path, but callers pass the project directory. I should read the file, check the callers, then change the signature.",
        time: { created: now - 174_000, completed: now - 170_000 },
      },
      tool(
        "call_todo",
        "todowrite",
        {
          todos: [
            { content: "Find where the config is loaded", status: "completed" },
            { content: "Make loadConfig take the project directory", status: "completed" },
            { content: "Update the README", status: "in_progress" },
            { content: "Run the test suite", status: "pending" },
          ],
        },
        "4 todos",
      ),
      tool(
        "call_bash",
        "bash",
        { command: "rg -n 'loadConfig' src", description: "Find config loader callers" },
        "src/config.ts:3:export async function loadConfig(file) {\nsrc/index.ts:7:const config = await loadConfig(process.cwd())\nsrc/watch.ts:12:  reload(await loadConfig(root))",
      ),
      { type: "text", text: "Both callers pass a **directory**, so the loader should resolve `mi.json` itself." },
      tool("call_edit", "edit", { path: "src/config.ts" }, "Edited src/config.ts", {
        files: [
          {
            type: "update",
            file: "src/config.ts",
            filePath: `${directory}/src/config.ts`,
            patch: configDiff,
            additions: 5,
            deletions: 3,
          },
        ],
      }),
      tool(
        "call_patch",
        "apply_patch",
        { patchText: "*** Begin Patch\n*** Update File: README.md\n*** End Patch" },
        "Applied patch to README.md",
        {
          files: [
            {
              type: "update",
              file: "README.md",
              filePath: `${directory}/README.md`,
              patch: readmeDiff,
              additions: 3,
              deletions: 1,
            },
          ],
        },
      ),
      {
        type: "text",
        text: "Done:\n\n- `loadConfig(directory)` now reads `mi.json` and falls back to `{}`.\n- The README mentions the config file.\n\nNext I want to run the test suite.",
      },
    ]),
  ],
  [second.id]: [
    {
      id: "msg_demo_10",
      type: "user",
      time: { created: now - 40 * 60_000 },
      text: "How does the build pipeline work?",
    },
    assistant("msg_demo_11", 39.8, [
      {
        type: "reasoning",
        text: "**Reading the workflow**\n\nThe CI workflow builds, tests and publishes in three jobs.",
        time: { created: now - 2_388_000, completed: now - 2_385_000 },
      },
      {
        type: "text",
        text: "The pipeline has three stages:\n\n1. **Build** compiles TypeScript with `tsc -b`.\n2. **Test** runs `bun test` on Linux and macOS.\n3. **Publish** tags the release and uploads the binaries.\n\n```yaml\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun install\n      - run: bun run build\n```",
      },
    ]),
  ],
}

const permission: PermissionRequest = {
  id: "per_demo",
  sessionID: main.id,
  action: "shell",
  resources: ["bun test --coverage"],
  metadata: { command: "bun test --coverage", description: "Run the test suite" },
}
let permissionPending = true

// Harnesses as the bridge lists them (`mi.harness` RPC).
type FixtureHarness = Harness
const harness = (patch: Partial<FixtureHarness> & Pick<FixtureHarness, "id" | "name" | "status">): FixtureHarness => ({
  models: 0,
  ...patch,
})
const harnesses: FixtureHarness[] = [
  harness({ id: "codex", name: "Codex", status: "signed-in", account: "dev@example.com", plan: "ChatGPT Pro", models: 1 }),
  harness({ id: "claude", name: "Claude Code", status: "signed-in", plan: "Claude Max", models: 1 }),
  harness({ id: "antigravity", name: "Antigravity", status: "signed-out", message: "Run `agy` and sign in with Google." }),
]
function harnessCall(method: string, input: { id?: string }) {
  if (method === "list" || method === "refresh") return { harnesses }
  if (method === "get") return harnesses.find((item) => item.id === (input.id ?? ""))
  return undefined
}

const events = createEventStream()
const calls = createFetch(async (url, request) => {
  const list = (data: unknown) => json({ location, data })
  const rpc = url.pathname.match(/^\/api\/rpc\/mi\.harness\/([^/]+)$/)
  if (rpc) {
    const body = (await request.json().catch(() => ({}))) as { input?: { id?: string } }
    const output = harnessCall(rpc[1]!, body.input ?? {})
    return output === undefined
      ? json({ _tag: "ProviderNotFoundError", message: "No such harness" }, { status: 404 })
      : json({ output })
  }
  if (url.pathname === "/api/info")
    return json({ version: "fixture", pid: 0, urls: [], paths: { tmp: os.tmpdir() }, capabilities: {} })
  if (url.pathname === "/api/location") return json(location)
  if (url.pathname === "/api/fs/list") return list([])
  if (url.pathname === "/api/agent") return list(agents)
  if (url.pathname === "/api/provider") return list(providers)
  if (url.pathname === "/api/model") return list(models)
  // Plan limits as the bridge reports them: one percent budget per harness window, keyed `<instanceId>:<windowId>` and
  // listing the harness's models. Only Codex reports windows here.
  if (url.pathname === "/api/experimental/usage/limits") {
    const window = (id: string, label: string, spent: number, hours: number) => ({
      id: `codex:${id}`,
      limit: 100,
      spent,
      scope: "each",
      per: "set",
      coverage: "models",
      models: [{ providerID: "codex", modelID: "gpt-5-codex", name: "GPT-5 Codex" }],
      vendors: ["Codex"],
      picked: false,
      shared: false,
      resetsAt: now + hours * 3_600_000,
      unit: "percent",
      label,
    })
    return list({
      workspace: { id: "mi", name: "Harness plans", usageURL: "" },
      budgets: [window("session", "Codex · Session", 88, 3), window("weekly", "Codex · Weekly", 40, 72)],
    })
  }
  if (url.pathname === "/api/session" && request.method === "GET") {
    const parent = url.searchParams.get("parentID")
    return json({ data: parent ? [] : [main, second], cursor: {} })
  }
  const match = url.pathname.match(/^\/api\/session\/([^/]+)(?:\/(.*))?$/)
  if (!match || match[1] === "active") return
  const [, id, rest] = match
  const info = [main, second].find((item) => item.id === id)
  if (!info) return
  if (rest === undefined && request.method === "GET") return json({ data: info })
  // `/mode` updates the session's metadata, as the bridge does for its permission mode.
  if (rest === undefined && request.method === "PATCH") {
    const body = (await request.json().catch(() => ({}))) as { metadata?: Record<string, string> }
    if (body.metadata) {
      info.metadata = { ...info.metadata, ...body.metadata }
      events.emit({
        id: `evt_${Date.now()}`,
        created: Date.now(),
        type: "session.metadata.updated",
        data: { sessionID: id, metadata: info.metadata },
      } as Parameters<typeof events.emit>[0])
    }
    return new Response(null, { status: 204 })
  }
  if (rest === "message") return json({ data: (transcripts[id] ?? []).toReversed(), cursor: {} })
  if (rest === "inbox") return json({ data: [] })
  if (rest === "form") return json({ data: [] })
  if (rest === "permission") return json({ data: id === main.id && permissionPending ? [permission] : [] })
  const reply = rest?.match(/^permission\/([^/]+)\/reply$/)
  if (reply) {
    permissionPending = false
    const body = (await request.json().catch(() => ({}))) as { reply?: string }
    events.emit({
      id: `evt_${Date.now()}`,
      created: Date.now(),
      type: "permission.replied",
      data: { sessionID: id, requestID: reply[1]!, reply: body.reply ?? "once" },
    } as Parameters<typeof events.emit>[0])
    return new Response(null, { status: 204 })
  }
  if (request.method !== "GET") return new Response(null, { status: 204 })
}, events)

// MI_HOME keeps the fixture's config (style.toml, themes) in a directory you can edit while it runs.
const home = process.env.MI_HOME ? path.resolve(process.env.MI_HOME) : undefined
const root = home ?? (await mkdtemp(path.join(os.tmpdir(), "mi-fixture-")))
// MI_FIXTURE_CONFIG takes config.json settings as JSON, e.g. '{"session":{"grouping":"none"}}'.
let config: Config.Info = process.env.MI_FIXTURE_CONFIG ? JSON.parse(process.env.MI_FIXTURE_CONFIG) : {}

const exit = await Effect.runPromiseExit(
  run({
    app: { name: "mi", version: "fixture", channel: "fixture" },
    server: { endpoint: { url: "http://mi.fixture" }, fetch: calls.fetch as typeof globalThis.fetch },
    config: {
      get: async () => config,
      update: async (mutate) => {
        const next = structuredClone(config)
        mutate(next)
        config = next
        return next
      },
    },
    packages: { prepare: async () => ({ directory: "" }) },
    style: true,
    args: { sessionID: process.env.MI_FIXTURE_HOME ? undefined : main.id },
    log: (level, message, tags) => {
      if (process.env.MI_FIXTURE_LOG) console.error(level, message, tags)
    },
  }).pipe(
    Effect.provide(
      Global.layerWith({
        home: path.join(root, "home"),
        data: path.join(root, "data"),
        cache: path.join(root, "cache"),
        config: path.join(root, "config"),
        state: path.join(root, "state"),
        bin: path.join(root, "cache", "bin"),
        log: path.join(root, "data", "log"),
        repos: path.join(root, "data", "repos"),
        tmp: path.join(root, "tmp"),
      }),
    ),
  ),
)
if (!home) await rm(root, { recursive: true, force: true })
if (exit._tag === "Failure") console.error(exit.cause)
process.exit(exit._tag === "Failure" ? 1 : 0)
