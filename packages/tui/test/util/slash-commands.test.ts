import { expect, test } from "bun:test"
import { findSlash, slashCatalog, type MiSlashCommand } from "../../src/util/slash-commands"

const mi: MiSlashCommand[] = [
  { id: "model.list", title: "Switch model", slash: { name: "models", aliases: ["model"] } },
  { id: "session.compact", title: "Compact session", slash: { name: "compact" } },
  { id: "session.new", title: "New session", slash: { name: "new", aliases: ["clear"] } },
  { id: "session.list", title: "Sessions", slash: { name: "sessions", aliases: ["resume", "continue"] } },
  { id: "worktrees.open", title: "Inspect worktrees", slash: { name: "worktrees", aliases: ["worktree"] } },
  { id: "status.show", title: "View session status", slash: { name: "status" } },
  { id: "palette.only", title: "No slash" },
]

const names = (catalog: ReturnType<typeof slashCatalog>) => catalog.entries.map((entry) => `${entry.kind}:${entry.name}`)

test("hides harness commands Mi already runs through the harness, and keeps the rest", () => {
  const catalog = slashCatalog({
    commands: mi,
    harness: [{ name: "model" }, { name: "compact" }, { name: "clear" }, { name: "goal", description: "Set a goal" }],
  })
  expect(names(catalog)).toEqual(["mi:models", "mi:compact", "mi:new", "mi:sessions", "mi:worktrees", "mi:status", "harness:goal"])
  expect(catalog.conflicts).toEqual([])
})

test("a fallback gives way to the harness command of the same name", () => {
  const catalog = slashCatalog({
    commands: mi,
    harness: [
      { name: "status", description: "Claude's status" },
      { name: "context", description: "Claude's context" },
    ],
  })
  expect(findSlash(catalog.entries, "status")).toMatchObject({ kind: "harness", harnessName: "status", description: "Claude's status" })
  expect(findSlash(catalog.entries, "context")).toMatchObject({ kind: "harness", harnessName: "context", description: "Claude's context" })
  expect(names(catalog)).not.toContain("mi:status")
})

test("built-in aliases resolve directly to Mi commands", () => {
  const catalog = slashCatalog({ commands: mi, harness: [] })
  expect(findSlash(catalog.entries, "clear")).toMatchObject({ kind: "mi", name: "new", aliases: ["clear"] })
  expect(findSlash(catalog.entries, "model")).toMatchObject({ kind: "mi", name: "models", aliases: ["model"] })
  expect(findSlash(catalog.entries, "resume")).toMatchObject({ name: "sessions", aliases: ["resume", "continue"] })
  expect(findSlash(catalog.entries, "worktree")).toMatchObject({ name: "worktrees", aliases: ["worktree"] })
})

test("config renames, aliases and hides commands, Mi's and the harness's", () => {
  const catalog = slashCatalog({
    commands: mi,
    harness: [{ name: "goal" }, { name: "code-review" }, { name: "mcp" }],
    harnessID: "claude",
    overrides: { compact: "squash", worktrees: { aliases: ["wt"] }, status: false, "claude:code-review": "cr", mcp: false },
  })
  expect(findSlash(catalog.entries, "squash")).toMatchObject({ kind: "mi", aliases: ["compact"] })
  expect(findSlash(catalog.entries, "wt")).toMatchObject({ name: "worktrees" })
  expect(findSlash(catalog.entries, "status")).toBeUndefined()
  expect(findSlash(catalog.entries, "cr")).toMatchObject({ kind: "harness", harnessName: "code-review" })
  expect(findSlash(catalog.entries, "mcp")).toBeUndefined()
})

test("a harness prefix applies to that harness only", () => {
  const catalog = slashCatalog({ commands: [], harness: [{ name: "review" }], harnessID: "codex", overrides: { "claude:review": "cr" } })
  expect(names(catalog)).toEqual(["harness:review"])
})

test("a name two commands claim goes to the first and is reported", () => {
  const catalog = slashCatalog({ commands: mi, harness: [{ name: "goal" }], harnessID: "claude", overrides: { goal: "models" } })
  expect(names(catalog)).not.toContain("harness:models")
  expect(catalog.conflicts).toEqual(["/models (claude)"])
})

test("hiding one of Mi's commands lets the harness's show", () => {
  const catalog = slashCatalog({ commands: mi, harness: [{ name: "model" }], overrides: { models: false } })
  expect(findSlash(catalog.entries, "model")).toMatchObject({ kind: "harness", harnessName: "model" })
})

test("/usage stands for a harness's own usage/cost commands", () => {
  const catalog = slashCatalog({
    commands: [...mi, { id: "usage.show", title: "View usage", slash: { name: "usage" } }],
    harness: [{ name: "usage" }, { name: "cost" }],
  })
  expect(findSlash(catalog.entries, "usage")).toMatchObject({ kind: "mi", command: { id: "usage.show" } })
  expect(names(catalog).filter((name) => name.startsWith("harness:"))).toEqual([])
  expect(catalog.conflicts).toEqual([])
})

test("tags command sources across Mi, external plugins, harness commands, skills, and MCP prompts", () => {
  const catalog = slashCatalog({
    commands: [
      ...mi,
      { id: "acme.deploy", title: "Deploy app", plugin: "acme", slash: { name: "deploy" } },
    ],
    harness: [
      { name: "review", description: "Review PR" },
      { name: "github:issue (MCP)", description: "Create issue", source: "mcp" },
    ],
    skills: [
      { name: "ship-it", description: "Ship release", skillOrigin: "shared" },
      { name: "models", description: "Collides with Mi", skillOrigin: "project" },
    ],
    harnessID: "claude",
    overrides: { "claude:ship-it": "ship" },
  })
  expect(catalog.harnessID).toBe("claude")
  expect(findSlash(catalog.entries, "models")).toMatchObject({ kind: "mi", source: "mi" })
  expect(findSlash(catalog.entries, "deploy")).toMatchObject({ kind: "mi", source: "plugin" })
  expect(findSlash(catalog.entries, "review")).toMatchObject({ kind: "harness", source: "harness", harnessName: "review" })
  expect(findSlash(catalog.entries, "github:issue (MCP)")).toMatchObject({ kind: "harness", source: "mcp" })
  expect(findSlash(catalog.entries, "ship")).toMatchObject({
    kind: "skill",
    source: "skill",
    skillOrigin: "shared",
    harnessName: "ship-it",
    aliases: ["ship-it"],
  })
  expect(catalog.entries.filter((entry) => entry.name === "models")).toHaveLength(1)
})
