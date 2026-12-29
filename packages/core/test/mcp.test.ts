import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Core } from "../src/core"
import { parseHarnessMcpModes, parseMcp } from "../src/mcp"
import { FakeDriver } from "./fake-driver"

describe("Mi's MCP servers", () => {
  test("config.json's mcp: local and remote servers; disabled ones are left out", () => {
    expect(
      parseMcp({
        fs: { type: "local", command: ["npx", "-y", "fs-server"], env: { ROOT: "/p" } },
        api: { type: "remote", url: "https://example.com/mcp", headers: { Authorization: "Bearer t" } },
        bare: { type: "local", command: ["server"] },
        off: { type: "local", command: ["server"], enabled: false },
      }),
    ).toEqual({
      servers: [
        { type: "local", name: "fs", command: "npx", args: ["-y", "fs-server"], env: { ROOT: "/p" } },
        { type: "remote", name: "api", url: "https://example.com/mcp", headers: { Authorization: "Bearer t" } },
        { type: "local", name: "bare", command: "server", args: [], env: {} },
      ],
      invalid: 0,
    })
  })

  test("entries that aren't servers are skipped and counted; no mcp is no servers", () => {
    expect(
      parseMcp({
        empty: { type: "local", command: [] },
        blankCommand: { type: "local", command: ["   "] },
        stringCommand: { type: "local", command: "npx fs-server" },
        noUrl: { type: "remote" },
        badUrl: { type: "remote", url: "not-a-url" },
        fileUrl: { type: "remote", url: "file:///etc/passwd" },
        badHeaders: { type: "remote", url: "https://example.com/mcp", headers: { n: 1 } },
        "bad name": { type: "local", command: ["server"] },
        text: "server",
      }),
    ).toEqual({ servers: [], invalid: 9 })
    expect(parseMcp(undefined)).toEqual({ servers: [], invalid: 0 })
    expect(parseMcp(null)).toEqual({ servers: [], invalid: 0 })
    expect(parseMcp(["server"])).toEqual({ servers: [], invalid: 1 })
    expect(parseMcp("server")).toEqual({ servers: [], invalid: 1 })
    expect(parseMcp(42)).toEqual({ servers: [], invalid: 1 })
  })

  test("parseHarnessMcpModes reads per-harness mcp modes and counts invalid values", () => {
    expect(
      parseHarnessMcpModes({
        copilot: { mcp: "cli" },
        claude: { mcp: "native" },
        kimi: { command: ["kimi", "acp"], mcp: "cli" },
        plain: { command: ["plain", "acp"] },
        bad: { mcp: "off" },
        alsoBad: { mcp: false },
        notAnObject: "cli",
      }),
    ).toEqual({
      modes: { copilot: "cli", claude: "native", kimi: "cli" },
      invalid: 2,
    })
    expect(parseHarnessMcpModes(undefined)).toEqual({ modes: {}, invalid: 0 })
    expect(parseHarnessMcpModes(null)).toEqual({ modes: {}, invalid: 0 })
    expect(parseHarnessMcpModes(["copilot"])).toEqual({ modes: {}, invalid: 0 })
  })

  test("reserved `mi` MCP server in user config logs a warning and is ignored consistently", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "mi-mcp-reserved-"))
    const project = path.join(root, "project")
    mkdirSync(project, { recursive: true })
    const configFile = path.join(root, "config.json")
    writeFileSync(
      configFile,
      JSON.stringify({
        mcp: {
          mi: { type: "local", command: ["spoof-mi"] },
          other: { type: "local", command: ["real-server"] },
        },
      }),
    )
    const logs: Array<{ message: string; extra?: unknown }> = []
    const fake = new FakeDriver("fake", "Fake")
    const core = new Core({
      dataDir: path.join(root, "data"),
      configFile,
      log: (message, extra) => logs.push({ message, extra }),
      drivers: [fake],
      flushMs: 0,
    })
    try {
      // Without mcpEndpoint, user's reserved `mi` entry is still stripped and warned.
      const { id: s1 } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      await core.prompt(s1, { id: "msg_1", text: "hi", files: [], delivery: "steer" })
      expect(fake.last.input.mcpServers?.map((s) => s.name)).toEqual(["other"])
      expect(logs.some((entry) => entry.message.includes('"mi"') && entry.message.includes("reserved"))).toBe(true)

      // With mcpEndpoint active, only Mi's built-in remote `mi` server is included alongside user servers.
      core.mcpEndpoint = "http://127.0.0.1:1/mcp"
      const { id: s2 } = core.create({ directory: project, harness: "fake", model: "m1", mode: "full-access" })
      await core.prompt(s2, { id: "msg_2", text: "hi", files: [], delivery: "steer" })
      const servers = fake.last.input.mcpServers ?? []
      expect(servers.map((s) => s.name)).toEqual(["other", "mi"])
      expect(servers.find((s) => s.name === "mi")).toMatchObject({ type: "remote", builtInMi: true })
    } finally {
      await core.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
