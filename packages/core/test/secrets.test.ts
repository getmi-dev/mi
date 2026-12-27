import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Core, type HostEvent } from "../src/core"
import { scrubValues, SecretVault, type SecretRequestPayload } from "../src/secrets"
import { FakeDriver } from "./fake-driver"

const eventually = async <T>(read: () => T | undefined, ms = 2000): Promise<T> => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const value = read()
    if (value !== undefined) return value
    await Bun.sleep(5)
  }
  throw new Error("Timed out waiting for mi.secret.requested event")
}

let root: string
let project: string
let core: Core
let fake: FakeDriver

const rpc = async (token: string, method: string, params: Record<string, unknown> = {}) => {
  const response = await core.serveMcp(
    new Request(`http://127.0.0.1:1/mcp/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    token,
  )
  return response ? ((await response.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean } }) : undefined
}

const callTool = (token: string, name: string, args: Record<string, unknown> = {}) =>
  rpc(token, "tools/call", { name, arguments: args })

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mi-secrets-"))
  project = path.join(root, "project")
  mkdirSync(project, { recursive: true })
  fake = new FakeDriver("fake", "Fake")
  core = new Core({ dataDir: path.join(root, "data"), configFile: path.join(root, "config.json"), log: () => {}, drivers: [fake], flushMs: 0 })
  core.mcpEndpoint = "http://127.0.0.1:1/mcp"
})

afterEach(async () => {
  await core.close()
  rmSync(root, { recursive: true, force: true })
})

describe("SecretVault & scrubber", () => {
  test("scrubs raw, URL-encoded, and base64-encoded secret values", () => {
    const secret = "sk_live_SuperSecretToken!123"
    const urlEncoded = encodeURIComponent(secret)
    const b64 = Buffer.from(secret, "utf8").toString("base64")
    const input = `raw=${secret} url=${urlEncoded} b64=${b64}`
    const clean = scrubValues(input, [{ name: "STRIPE_KEY", value: secret }])
    expect(clean).not.toContain(secret)
    expect(clean).not.toContain(urlEncoded)
    expect(clean).not.toContain(b64)
    expect(clean).toBe("raw=[REDACTED:STRIPE_KEY] url=[REDACTED:STRIPE_KEY] b64=[REDACTED:STRIPE_KEY]")
  })

  test("scrubs leading/trailing whitespace and special characters across WHATWG URL, trimmed JSON, and Authorization variants", () => {
    const secret = '  tok+a/b="c&d  '
    const trimmed = secret.trim()
    const trimEnd = secret.trimEnd()
    const whatwgQuery = new URL(`http://x/?q=${secret}&ok=1`).search.slice(3, -5)
    const whatwgTail = new URL(`http://x/?q=${secret}`).search.slice(3)
    const jsonTrimmed = JSON.stringify(trimmed).slice(1, -1)
    const input = [
      `query=${whatwgQuery}`,
      `tail=${whatwgTail}`,
      `json="${jsonTrimmed}"`,
      `auth=Bearer ${trimEnd}`,
    ].join("\n")

    const clean = scrubValues(input, [{ name: "COMPLEX_SECRET", value: secret }])
    for (const leaked of [secret, trimmed, trimEnd, whatwgQuery, whatwgTail, jsonTrimmed, 'tok+a/b="c&d', "tok+a/b=%22c&d"]) {
      expect(clean).not.toContain(leaked)
    }
    expect(clean).toBe(
      ["query=[REDACTED:COMPLEX_SECRET]", "tail=[REDACTED:COMPLEX_SECRET]", 'json="[REDACTED:COMPLEX_SECRET]"', "auth=Bearer [REDACTED:COMPLEX_SECRET]"].join("\n"),
    )
  })

  test("consumes one-shot secrets on first resolve and clears on clear()", () => {
    const vault = new SecretVault()
    vault.set("ses_1", { name: "ONCE_KEY", value: "one-time-val", scope: "once" })
    vault.set("ses_1", { name: "SESSION_KEY", value: "session-val", scope: "session" })
    expect(vault.list("ses_1").map((s) => s.name)).toEqual(["ONCE_KEY", "SESSION_KEY"])

    const resolved = vault.resolve("ses_1", ["ONCE_KEY"])
    expect(resolved[0]?.value).toBe("one-time-val")
    expect(vault.has("ses_1", "ONCE_KEY")).toBe(false)
    expect(vault.has("ses_1", "SESSION_KEY")).toBe(true)

    expect(vault.clear("ses_1")).toBe(1)
    expect(vault.list("ses_1")).toEqual([])
  })
})

describe("Built-in Blind Secrets MCP tools", () => {
  async function startSession(mode: "ask" | "full-access" = "full-access") {
    const { id } = core.create({ directory: project, harness: "fake", model: "m1", mode })
    await core.prompt(id, { id: "msg_1", text: "go", files: [], delivery: "steer" })
    const mi = fake.last.input.mcpServers?.find((s) => s.name === "mi")
    const token = mi?.type === "remote" ? mi.url.split("/").pop()! : ""
    return { id, token }
  }

  test("secrets_request opens masked modal flow, never returns secret value, and secrets_exec scrubs stdout/stderr", async () => {
    const events: HostEvent[] = []
    core.subscribe((batch) => events.push(...batch))
    const { id, token } = await startSession("full-access")

    const secretValue = "ghp_VerySensitiveToken987654"
    const reqPromise = callTool(token, "secrets_request", {
      name: "GH_TOKEN",
      reason: "Authenticate API check",
      scope: "session",
    })
    const requested = await eventually(
      () => events.find((e) => e.type === "mi.secret.requested")?.data as SecretRequestPayload | undefined,
    )
    expect(requested.name).toBe("GH_TOKEN")
    expect(core.pendingSecretRequests(id)).toHaveLength(1)

    expect(core.replySecret(requested!.id, { action: "submit", value: secretValue, scope: "session" })).toBe(true)
    const reqResult = await reqPromise
    const reqText = reqResult?.result?.content?.[0]?.text ?? ""
    expect(reqText).toContain('Stored secret "GH_TOKEN"')
    expect(reqText).not.toContain(secretValue)

    const listed = await callTool(token, "secrets_list")
    const listText = listed?.result?.content?.[0]?.text ?? ""
    expect(listText).toContain("GH_TOKEN")
    expect(listText).not.toContain(secretValue)

    // Even if a command tries to echo the secret to stdout or stderr, Mi scrubs it completely.
    const execRes = await callTool(token, "secrets_exec", {
      command: 'printf "out=%s\\n" "$GH_TOKEN"; printf "err=%s\\n" "$GH_TOKEN" >&2',
      secrets: ["GH_TOKEN"],
    })
    const execText = execRes?.result?.content?.[0]?.text ?? ""
    expect(execText).toContain("exit_code: 0")
    expect(execText).toContain("out=[REDACTED:GH_TOKEN]")
    expect(execText).toContain("err=[REDACTED:GH_TOKEN]")
    expect(execText).not.toContain(secretValue)

    // Deleting the session wipes the vault immediately.
    await core.delete(id)
    expect(core.secrets.list(id)).toEqual([])
  })

  test("secrets_write_env writes mode 0600 file preserving other entries and refuses path traversal", async () => {
    const { id, token } = await startSession("full-access")
    const envFile = path.join(project, ".env.local")
    writeFileSync(envFile, "EXISTING=keep_me\nAPI_KEY=old\n")
    core.secretSet(id, { name: "API_KEY", value: "super-secret-value-42", scope: "session" })

    const writeRes = await callTool(token, "secrets_write_env", {
      path: ".env.local",
      secrets: ["API_KEY"],
    })
    const text = writeRes?.result?.content?.[0]?.text ?? ""
    expect(text).toContain("Wrote 1 secret key(s)")
    expect(text).not.toContain("super-secret-value-42")

    const disk = readFileSync(envFile, "utf8")
    expect(disk).toContain("EXISTING=keep_me")
    expect(disk).toContain("API_KEY=super-secret-value-42")
    expect(statSync(envFile).mode & 0o777).toBe(0o600)

    const traversal = await callTool(token, "secrets_write_env", {
      path: "../escaped.env",
      secrets: ["API_KEY"],
    })
    expect(traversal?.result?.isError).toBe(true)
    expect(traversal?.result?.content?.[0]?.text).toContain("Refusing to write secrets outside session directory")
  })

  test("secrets_write_env refuses live symlinks, dangling symlinks, and symlinked directories pointing outside session dir", async () => {
    const { id, token } = await startSession("full-access")
    core.secretSet(id, { name: "API_KEY", value: "top-secret-symlink-val", scope: "session" })

    const outsideLive = path.join(root, "outside-live.env")
    writeFileSync(outsideLive, "ORIGINAL=1\n")
    symlinkSync(outsideLive, path.join(project, "live-link.env"))

    const outsideDangling = path.join(root, "outside-dangling.env")
    symlinkSync(outsideDangling, path.join(project, "dangling-link.env"))

    const outsideDir = path.join(root, "outside-dir")
    mkdirSync(outsideDir, { recursive: true })
    symlinkSync(outsideDir, path.join(project, "dir-link"))

    symlinkSync("../relative-escape.env", path.join(project, "rel-link.env"))

    for (const badPath of ["live-link.env", "dangling-link.env", "dir-link/nested/.env", "rel-link.env"]) {
      const res = await callTool(token, "secrets_write_env", { path: badPath, secrets: ["API_KEY"] })
      expect(res?.result?.isError).toBe(true)
      expect(res?.result?.content?.[0]?.text).toContain("Refusing to write secrets outside session directory")
    }

    expect(readFileSync(outsideLive, "utf8")).toBe("ORIGINAL=1\n")
    expect(existsSync(outsideDangling)).toBe(false)
    expect(existsSync(path.join(outsideDir, "nested", ".env"))).toBe(false)
    expect(existsSync(path.join(root, "relative-escape.env"))).toBe(false)
  })

  test("secrets_http percent-encodes URL query placeholders and scrubs secrets with spaces and + / = \" & across decoded query params, trimmed JSON headers, and Authorization", async () => {
    const receivedQueries: Array<string | null> = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        const q = url.searchParams.get("q")
        receivedQueries.push(q)
        return Response.json({
          rawUrl: request.url,
          search: url.search,
          q,
          xSecret: request.headers.get("x-secret"),
          auth: request.headers.get("authorization"),
        })
      },
    })
    try {
      const { id, token } = await startSession("full-access")
      const tricky = '  tok+a/b="c&d  '
      core.secretSet(id, { name: "TRICKY", value: tricky, scope: "session" })
      const res = await callTool(token, "secrets_http", {
        url: `http://127.0.0.1:${server.port}/echo?q={{secret:TRICKY}}&end=1`,
        method: "GET",
        headers: {
          "X-Secret": "{{secret:TRICKY}}",
          Authorization: "Bearer {{secret:TRICKY}}",
        },
        secrets: ["TRICKY"],
      })
      const text = res?.result?.content?.[0]?.text ?? ""
      expect(receivedQueries).toEqual([tricky])
      expect(text).toContain("status: 200")
      expect(text).toContain("[REDACTED:TRICKY]")
      for (const fragment of ["tok+a/b", "tok a/b", 'a/b="c', "a/b=%22c", tricky.trim()]) {
        expect(text).not.toContain(fragment)
      }
    } finally {
      server.stop(true)
    }
  })

  test("secrets_http substitutes {{secret:NAME}} and scrubs any echoed secret from responses", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const auth = request.headers.get("authorization") ?? ""
        return new Response(`received=${auth}`, { status: 200 })
      },
    })
    try {
      const { id, token } = await startSession("full-access")
      core.secretSet(id, { name: "API_TOKEN", value: "tok_live_secret_999", scope: "session" })
      const res = await callTool(token, "secrets_http", {
        url: `http://127.0.0.1:${server.port}/check`,
        method: "GET",
        headers: { Authorization: "Bearer {{secret:API_TOKEN}}" },
        secrets: ["API_TOKEN"],
      })
      const text = res?.result?.content?.[0]?.text ?? ""
      expect(text).toContain("status: 200")
      expect(text).toContain("received=Bearer [REDACTED:API_TOKEN]")
      expect(text).not.toContain("tok_live_secret_999")
    } finally {
      server.stop(true)
    }
  })
})
