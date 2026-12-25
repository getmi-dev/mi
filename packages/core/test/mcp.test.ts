import { describe, expect, test } from "bun:test"
import { parseMcp } from "../src/mcp"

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
})
