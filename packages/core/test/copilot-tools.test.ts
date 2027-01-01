// Unit tests for Copilot headless tool, permission, result, and MCP server mappers.
import { describe, expect, test } from "bun:test"
import path from "node:path"
import {
  copilotMcpServers,
  copilotPermissionToolCall,
  copilotToolCall,
  copilotToolResult,
  copilotWritePermissionPatches,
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

  test("resolves local cwd (~ and relative) and forwards timeout on local and remote servers", () => {
    const servers: McpServer[] = [
      { type: "local", name: "tilde", command: "srv", args: [], env: {}, cwd: "~/work", timeout: 45_000 },
      { type: "local", name: "rel", command: "srv", args: [], env: {}, cwd: "tools/mcp" },
      { type: "remote", name: "custom", url: "https://mcp.example.com", headers: {}, timeout: 12_000, toolTimeout: 90 },
    ]
    expect(copilotMcpServers(servers, "/custom-home", "/repo")).toEqual({
      tilde: { type: "stdio", command: "srv", args: [], cwd: path.resolve("/custom-home", "work"), timeout: 45_000, tools: ["*"] },
      rel: { type: "stdio", command: "srv", args: [], cwd: path.resolve("/repo", "tools/mcp"), tools: ["*"] },
      custom: { type: "http", url: "https://mcp.example.com", timeout: 12_000, tools: ["*"] },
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
      "task",
      { toolCallId: "t1", toolName: "task", arguments: { description: "Audit auth", agent_type: "explore", prompt: "Inspect auth", model: "claude-sonnet-4.5" } },
      "task",
      { description: "Audit auth", subagent_type: "explore", prompt: "Inspect auth", model: "claude-sonnet-4.5" },
      "task",
      { description: "Audit auth", subagent_type: "explore", prompt: "Inspect auth", model: "claude-sonnet-4.5" },
      "subagent",
    ],
    ["bash", { toolCallId: "s1", toolName: "bash", arguments: { command: "bun test" } }, "bash", { command: "bun test" }, "bash", undefined, "shell"],
    ["view offset/limit", { toolCallId: "r1", toolName: "view", arguments: { filePath: "src/app.ts", offset: 10, limit: 40 } }, "read", { path: "src/app.ts", offset: 10, limit: 40 }, "view"],
    ["view view_range", { toolCallId: "r2", toolName: "view", arguments: { path: "src/app.ts", view_range: [5, 14] } }, "read", { path: "src/app.ts", offset: 5, limit: 10 }, "view"],
    ["create", { toolCallId: "w1", toolName: "create", arguments: { path: "src/new.ts", file_text: "export const x = 1\n" } }, "write", { path: "src/new.ts", content: "export const x = 1\n" }, "create"],
    ["edit", { toolCallId: "e1", toolName: "edit", arguments: { file_path: "src/app.ts", old_str: "a", new_str: "b" } }, "edit", { path: "src/app.ts" }, "edit", undefined, "edit"],
    [
      "apply_patch single-file raw string",
      { toolCallId: "e2", toolName: "apply_patch", arguments: "*** Begin Patch\n*** Update File: /repo/src/app.ts\n@@\n-1\n+2\n*** End Patch\n" },
      "edit",
      { path: "/repo/src/app.ts" },
      "edit",
      { path: "/repo/src/app.ts" },
      "edit",
    ],
    [
      "apply_patch multi-file raw string",
      {
        toolCallId: "e3",
        toolName: "apply_patch",
        arguments: "*** Begin Patch\n*** Update File: /repo/src/a.ts\n@@\n-1\n+2\n*** Add File: /repo/src/b.ts\n+hi\n*** End Patch\n",
      },
      "apply_patch",
      { path: "/repo/src/a.ts" },
      "edit",
      { path: "/repo/src/a.ts", paths: ["/repo/src/b.ts"] },
      "edit",
    ],
    ["glob with paths", { toolCallId: "g1", toolName: "glob", arguments: { pattern: "**/*.ts", paths: "." } }, "glob", { pattern: "**/*.ts", path: "." }, "glob", undefined, "glob"],
    ["rg with paths", { toolCallId: "gr1", toolName: "rg", arguments: { pattern: "export", paths: "./foo.ts" } }, "grep", { pattern: "export", path: "./foo.ts" }, "rg"],
    ["web_fetch", { toolCallId: "wf1", toolName: "web_fetch", arguments: { url: "https://example.com/docs" } }, "webfetch", { url: "https://example.com/docs" }, "web_fetch"],
    ["web_search", { toolCallId: "ws1", toolName: "web_search", arguments: { query: "copilot cli headless" } }, "websearch", { query: "copilot cli headless" }, "web_search"],
    ["skill", { toolCallId: "sk1", toolName: "skill", arguments: { skill: "pragmatic-coding" } }, "skill", { name: "pragmatic-coding" }, "skill"],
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
  test("maps permission kinds (including multi-file write fileEdits) and integrates with subjectFor", () => {
    const customReq = { kind: "memory", operation: "store", subject: "prefs" }
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>, string, Record<string, unknown>, string, Record<string, unknown> | undefined, string]> = [
      ["p1", { kind: "shell", fullCommandText: "git status && bun test" }, "bash", { command: "git status && bun test" }, "bash", undefined, "shell"],
      ["p2", { kind: "write", resolvedPath: "/repo/src/main.ts", fileName: "src/main.ts" }, "edit", { path: "/repo/src/main.ts" }, "edit", undefined, "edit"],
      [
        "p2-multi",
        {
          kind: "write",
          fileName: "/repo/src/a.ts",
          fileEdits: [
            { before: { path: "/repo/src/a.ts", content: "1\n" }, after: { path: "/repo/src/a.ts", content: "2\n" } },
            { before: { path: "/etc/outside.conf", content: "a\n" }, after: { path: "/etc/outside.conf", content: "b\n" } },
          ],
        },
        "edit",
        { path: "/repo/src/a.ts" },
        "edit",
        { path: "/repo/src/a.ts", paths: ["/etc/outside.conf"] },
        "edit",
      ],
      ["p3", { kind: "read", resolvedPath: "/repo/.env", path: ".env" }, "read", { path: "/repo/.env" }, "read", undefined, "read"],
      ["p4", { kind: "mcp", serverName: "github", toolName: "create_issue", args: { title: "Bug" } }, "github_create_issue", { title: "Bug" }, "mcp__github__create_issue", undefined, "github_create_issue"],
      ["p4b", { kind: "mcp", serverName: "demo", toolName: "demo-ping", args: { tag: "ok" } }, "demo_ping", { tag: "ok" }, "mcp__demo__ping", undefined, "demo_ping"],
      ["p5", { kind: "url", url: "https://docs.github.com/en/copilot" }, "webfetch", { url: "https://docs.github.com/en/copilot" }, "webfetch", undefined, "webfetch"],
      ["p6", customReq, "memory", customReq, "memory", undefined, "memory"],
    ]

    for (const [id, req, name, input, nativeName, nativeInput, action] of cases) {
      const mapped = copilotPermissionToolCall(id, req)
      expect(mapped, id).toEqual({ id, name, input, native: { name: nativeName, input: nativeInput ?? input } })
      const subject = subjectFor(mapped.native.name, mapped.native.input, "/repo")
      expect(subject.action, id).toBe(action)
      if (id === "p2-multi") {
        expect(subject.resources).toEqual(["src/a.ts", "/etc/outside.conf"])
        expect(subject.external).toEqual(["/etc/*"])
      }
    }
  })
})

describe("copilotWritePermissionPatches and copilotToolResult", () => {
  test("copilotWritePermissionPatches handles single-file diffs, multi-file fileEdits, and invalid requests", () => {
    expect(
      copilotWritePermissionPatches({
        kind: "write",
        resolvedPath: "/repo/src/a.ts",
        diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const a = 1\n+const a = 2",
      }),
    ).toMatchObject([{ type: "update", filePath: "/repo/src/a.ts", additions: 1, deletions: 1 }])
    expect(
      copilotWritePermissionPatches({
        kind: "write",
        fileName: "src/new.ts",
        diff: "--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+line 1\n+line 2",
      }),
    ).toMatchObject([{ type: "add", filePath: "src/new.ts", additions: 2, deletions: 0 }])
    expect(
      copilotWritePermissionPatches({
        kind: "write",
        resolvedPath: "/repo/src/old.ts",
        diff: "--- a/src/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone",
      }),
    ).toMatchObject([{ type: "delete", filePath: "/repo/src/old.ts", additions: 0, deletions: 1 }])
    expect(
      copilotWritePermissionPatches({
        kind: "write",
        fileEdits: [
          { before: { path: "/repo/a.ts", content: "old\n" }, after: { path: "/repo/a.ts", content: "new\n" } },
          { after: { path: "/repo/b.ts", content: "added\n" } },
        ],
      }),
    ).toMatchObject([
      { type: "update", filePath: "/repo/a.ts", additions: 1, deletions: 1 },
      { type: "add", filePath: "/repo/b.ts", additions: 1, deletions: 0 },
    ])

    expect(copilotWritePermissionPatches({ kind: "read", resolvedPath: "/repo/a.ts", diff: "+x" })).toEqual([])
    expect(copilotWritePermissionPatches({ kind: "write", resolvedPath: "/repo/a.ts" })).toEqual([])
  })

  test("copilotToolResult resolves output, shellExecution.exitCode, errors, and attaches patches only on success", () => {
    expect(copilotToolResult({ success: true, result: { content: "ok" } })).toEqual({ output: "ok" })
    expect(copilotToolResult({ success: true, result: { detailedContent: "detailed" } })).toEqual({ output: "detailed" })
    expect(
      copilotToolResult({
        success: true,
        result: { contents: [{ type: "text", text: "first" }, { type: "text", value: "second" }, { type: "image", data: "x" }] },
      }),
    ).toEqual({ output: "first\nsecond" })
    expect(copilotToolResult({ success: true }, { liveOutput: "streamed\n" })).toEqual({ output: "streamed\n" })

    // Real Copilot reports success: true even when shell commands exit non-zero.
    expect(copilotToolResult({ success: true, shellExecution: { exitCode: 0 }, result: { content: "ok" } })).toEqual({
      output: "ok",
      metadata: { exit: 0 },
    })
    expect(copilotToolResult({ success: true, shellExecution: { exitCode: 7 }, result: { content: "oops\n" } })).toEqual({
      output: "oops\n",
      error: "Exit code 7",
      metadata: { exit: 7 },
    })

    expect(copilotToolResult({ success: false, error: { message: "Denied" }, result: { content: "partial" } })).toEqual({
      output: "partial",
      error: "Denied",
    })
    expect(copilotToolResult({ success: false })).toEqual({ output: "", error: "Tool failed" })

    const patches = copilotWritePermissionPatches({
      kind: "write",
      resolvedPath: "/repo/src/a.ts",
      diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new",
    })
    expect(copilotToolResult({ success: true, result: { content: "Edited" } }, { patches })).toEqual({
      output: "Edited",
      metadata: { files: patches },
    })
    expect(copilotToolResult({ success: false, error: { message: "Permission denied" } }, { patches })).toEqual({
      output: "",
      error: "Permission denied",
    })
  })
})
