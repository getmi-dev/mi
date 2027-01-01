// Unit tests for Copilot headless tool, permission, result, and MCP server mappers.
import { describe, expect, test } from "bun:test"
import {
  copilotMcpServers,
  copilotPermissionToolCall,
  copilotToolCall,
  copilotToolResult,
  copilotWritePermissionPatch,
  type CopilotToolCallInput,
} from "../src/drivers/copilot-tools"
import type { McpServer } from "../src/mcp"
import { subjectFor } from "../src/subject"

describe("copilotMcpServers", () => {
  test("returns undefined for empty input and maps local/remote servers", () => {
    expect(copilotMcpServers(undefined)).toBeUndefined()
    expect(copilotMcpServers([])).toBeUndefined()

    const servers: McpServer[] = [
      { type: "local", name: "fs", command: "npx", args: ["-y", "fs-server"], env: { ROOT: "/repo" } },
      { type: "local", name: "minimal", command: "mcp-bin", args: [], env: {} },
      { type: "remote", name: "docs", url: "https://mcp.example.com/sse", headers: { Authorization: "Bearer tok" } },
      { type: "remote", name: "mi", url: "http://127.0.0.1:4321/mcp", headers: {}, toolTimeout: 90 },
    ]

    expect(copilotMcpServers(servers)).toEqual({
      fs: { type: "stdio", command: "npx", args: ["-y", "fs-server"], env: { ROOT: "/repo" }, tools: ["*"] },
      minimal: { type: "stdio", command: "mcp-bin", args: [], tools: ["*"] },
      docs: { type: "http", url: "https://mcp.example.com/sse", headers: { Authorization: "Bearer tok" }, tools: ["*"] },
      mi: { type: "http", url: "http://127.0.0.1:4321/mcp", timeout: 90_000, tools: ["*"] },
    })
  })
})

describe("copilotToolCall", () => {
  type ToolCase = readonly [
    label: string,
    call: CopilotToolCallInput,
    name: string,
    input: Record<string, unknown>,
    nativeName: string,
    nativeInput?: Record<string, unknown>,
    action?: string,
  ]

  const cases: ReadonlyArray<ToolCase> = [
    [
      "mcp",
      { toolCallId: "m1", toolName: "github-list_issues", mcpServerName: "github", mcpToolName: "list_issues", arguments: { repo: "mi-code" } },
      "github_list_issues",
      { repo: "mi-code" },
      "mcp__github__list_issues",
      undefined,
      "github_list_issues",
    ],
    [
      "ask_user choices",
      { toolCallId: "q1", toolName: "ask_user", arguments: { question: "Pick a DB", choices: ["Postgres", "SQLite"] } },
      "question",
      { questions: [{ question: "Pick a DB", options: [{ label: "Postgres" }, { label: "SQLite" }] }] },
      "ask_user",
    ],
    [
      "ask_user message fallback",
      { toolCallId: "q2", toolTitle: "Asking you a question", arguments: { message: "Confirm deploy" } },
      "question",
      { questions: [{ question: "Confirm deploy" }] },
      "ask_user",
    ],
    [
      "task",
      { toolCallId: "t1", toolName: "task", arguments: { description: "Audit auth", agent_type: "explore", prompt: "Inspect auth", model: "claude-sonnet-4.5" } },
      "task",
      { description: "Audit auth", subagent_type: "explore", prompt: "Inspect auth", model: "claude-sonnet-4.5" },
      "task",
      { description: "Audit auth", subagent_type: "explore", prompt: "Inspect auth", model: "claude-sonnet-4.5" },
      "subagent",
    ],
    [
      "inferred subagent",
      { toolCallId: "t2", toolName: "delegate", arguments: { agent_type: "code-review", prompt: "Review diff\nEdge cases" } },
      "task",
      { description: "Review diff", subagent_type: "code-review", prompt: "Review diff\nEdge cases" },
      "task",
      { description: "Review diff", subagent_type: "code-review", prompt: "Review diff\nEdge cases" },
    ],
    ["bash", { toolCallId: "s1", toolName: "bash", arguments: { command: "bun test" } }, "bash", { command: "bun test" }, "bash"],
    ["run_in_terminal", { toolCallId: "s2", toolName: "run_in_terminal", arguments: { cmd: "pwd" } }, "bash", { command: "pwd" }, "run_in_terminal"],
    ["view offset/limit", { toolCallId: "r1", toolName: "view", arguments: { filePath: "src/app.ts", offset: 10, limit: 40 } }, "read", { path: "src/app.ts", offset: 10, limit: 40 }, "view"],
    ["view view_range", { toolCallId: "r2", toolName: "view", arguments: { path: "src/app.ts", view_range: [5, 14] } }, "read", { path: "src/app.ts", offset: 5, limit: 10 }, "view"],
    ["create", { toolCallId: "w1", toolName: "create", arguments: { path: "src/new.ts", file_text: "export const x = 1\n" } }, "write", { path: "src/new.ts", content: "export const x = 1\n" }, "create"],
    ["edit", { toolCallId: "e1", toolName: "edit", arguments: { file_path: "src/app.ts", old_str: "a", new_str: "b" } }, "edit", { path: "src/app.ts" }, "edit"],
    ["glob", { toolCallId: "g1", toolName: "glob", arguments: { pattern: "**/*.ts", path: "packages/core" } }, "glob", { pattern: "**/*.ts", path: "packages/core" }, "glob"],
    ["grep", { toolCallId: "gr1", toolName: "lexical_code_search", arguments: { query: "copilotToolCall", path: "packages/core" } }, "grep", { pattern: "copilotToolCall", path: "packages/core" }, "lexical_code_search"],
    ["web_fetch", { toolCallId: "wf1", toolName: "web_fetch", arguments: { url: "https://example.com/docs" } }, "webfetch", { url: "https://example.com/docs" }, "web_fetch"],
    ["web_search", { toolCallId: "ws1", toolName: "web_search", arguments: { query: "copilot cli headless" } }, "websearch", { query: "copilot cli headless" }, "web_search"],
    ["skill", { toolCallId: "sk1", toolName: "skill", arguments: { skill: "pragmatic-coding" } }, "skill", { name: "pragmatic-coding" }, "skill"],
    ["title/json fallback", { toolCallId: "fb1", toolTitle: "Inspect state", arguments: '{"k":1}' }, "Inspect state", { k: 1 }, "Inspect state", { k: 1 }],
  ]

  test("maps Copilot tools to Mi ToolCall shapes", () => {
    for (const [label, call, name, input, nativeName, nativeInput, action] of cases) {
      const mapped = copilotToolCall(call)
      expect(mapped, label).toEqual({
        id: call.toolCallId,
        name,
        input,
        native: { name: nativeName, input: nativeInput ?? (call.arguments as Record<string, unknown>) },
      })
      if (action) expect(subjectFor(mapped.native.name, mapped.native.input, "/repo").action, label).toBe(action)
    }
  })
})

describe("copilotPermissionToolCall", () => {
  test("maps permission kinds and integrates with subjectFor", () => {
    const customReq = { kind: "memory", operation: "store", subject: "prefs" }
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>, string, Record<string, unknown>, string, string]> = [
      ["p1", { kind: "shell", fullCommandText: "git status && bun test" }, "bash", { command: "git status && bun test" }, "bash", "shell"],
      ["p1b", { kind: "shell", intention: "ls -la" }, "bash", { command: "ls -la" }, "bash", "shell"],
      ["p2", { kind: "write", resolvedPath: "/repo/src/main.ts", fileName: "src/main.ts" }, "edit", { path: "/repo/src/main.ts" }, "edit", "edit"],
      ["p3", { kind: "read", resolvedPath: "/repo/.env", path: ".env" }, "read", { path: "/repo/.env" }, "read", "read"],
      ["p4", { kind: "mcp", serverName: "github", toolName: "create_issue", args: { title: "Bug" } }, "github_create_issue", { title: "Bug" }, "mcp__github__create_issue", "github_create_issue"],
      ["p4b", { kind: "mcp", serverName: "demo", toolName: "demo-ping", args: { tag: "ok" } }, "demo_ping", { tag: "ok" }, "mcp__demo__ping", "demo_ping"],
      ["p5", { kind: "url", url: "https://docs.github.com/en/copilot" }, "webfetch", { url: "https://docs.github.com/en/copilot" }, "webfetch", "webfetch"],
      ["p6", customReq, "memory", customReq, "memory", "memory"],
    ]

    for (const [id, req, name, input, nativeName, action] of cases) {
      const mapped = copilotPermissionToolCall(id, req)
      expect(mapped, id).toEqual({ id, name, input, native: { name: nativeName, input } })
      expect(subjectFor(mapped.native.name, mapped.native.input, "/repo").action, id).toBe(action)
    }
  })
})

describe("copilotWritePermissionPatch and copilotToolResult", () => {
  test("copilotWritePermissionPatch infers add, update, delete and ignores invalid requests", () => {
    expect(
      copilotWritePermissionPatch({
        kind: "write",
        resolvedPath: "/repo/src/a.ts",
        diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const a = 1\n+const a = 2",
      }),
    ).toMatchObject({ type: "update", filePath: "/repo/src/a.ts", additions: 1, deletions: 1 })
    expect(
      copilotWritePermissionPatch({
        kind: "write",
        fileName: "src/new.ts",
        diff: "--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+line 1\n+line 2",
      }),
    ).toMatchObject({ type: "add", filePath: "src/new.ts", additions: 2, deletions: 0 })
    expect(
      copilotWritePermissionPatch({
        kind: "write",
        resolvedPath: "/repo/src/old.ts",
        diff: "--- a/src/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone",
      }),
    ).toMatchObject({ type: "delete", filePath: "/repo/src/old.ts", additions: 0, deletions: 1 })

    expect(copilotWritePermissionPatch({ kind: "read", resolvedPath: "/repo/a.ts", diff: "+x" })).toBeUndefined()
    expect(copilotWritePermissionPatch({ kind: "write", resolvedPath: "/repo/a.ts" })).toBeUndefined()
    expect(copilotWritePermissionPatch({ kind: "write", diff: "+x" })).toBeUndefined()
  })

  test("copilotToolResult resolves output, liveOutput fallback, errors, and attaches patch only on success", () => {
    expect(copilotToolResult({ success: true, result: { content: "ok" } })).toEqual({ output: "ok" })
    expect(copilotToolResult({ success: true, result: { detailedContent: "detailed" } })).toEqual({ output: "detailed" })
    expect(
      copilotToolResult({
        success: true,
        result: { contents: [{ type: "text", text: "first" }, { type: "text", value: "second" }, { type: "image", data: "x" }] },
      }),
    ).toEqual({ output: "first\nsecond" })
    expect(copilotToolResult({ success: true }, { liveOutput: "streamed\n" })).toEqual({ output: "streamed\n" })

    expect(copilotToolResult({ success: false, error: { message: "Denied" }, result: { content: "partial" } })).toEqual({
      output: "partial",
      error: "Denied",
    })
    expect(copilotToolResult({ success: false, result: { content: "exit 1" } })).toEqual({
      output: "exit 1",
      error: "exit 1",
    })
    expect(copilotToolResult({ success: false })).toEqual({ output: "", error: "Tool failed" })

    const patch = copilotWritePermissionPatch({
      kind: "write",
      resolvedPath: "/repo/src/a.ts",
      diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new",
    })!
    expect(copilotToolResult({ success: true, result: { content: "Edited" } }, { patch })).toEqual({
      output: "Edited",
      metadata: { files: [patch] },
    })
    // Regression: failed/denied writes must NOT attach diff patches to metadata.files.
    expect(copilotToolResult({ success: false, error: { message: "Permission denied" } }, { patch })).toEqual({
      output: "",
      error: "Permission denied",
    })
  })
})
