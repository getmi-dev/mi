import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Query } from "@anthropic-ai/claude-agent-sdk"
import { Core } from "../src/core"
import type { Driver, DriverHost, DriverSession, HarnessStatus, StartInput, UsageWindow } from "../src/driver"
import { ClaudeDriver, parseClaudeUsageLimits } from "../src/drivers/claude"
import { CodexDriver, codexLimitWindows } from "../src/drivers/codex"
import { LimitsCache, openWindows } from "../src/drivers/usage-limits"
import { createTestHost, ScriptedRpcServer, settle } from "./driver-testkit"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.sig`
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("usage-limits shared helpers", () => {
  test("openWindows resets elapsed windows to 0% and keeps active or reset-less windows", () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    const result = openWindows(
      [
        { id: "elapsed", label: "5-hour limit", usedPercent: 85, resetsAt: now - 1_000 },
        { id: "boundary", label: "Boundary", usedPercent: 40, resetsAt: now },
        { id: "active", label: "Weekly limit", usedPercent: 60, resetsAt: now + 60_000 },
        { id: "no-reset", label: "Spend limit", usedPercent: 25 },
      ],
      now,
    )

    expect(result).toEqual([
      { id: "elapsed", label: "5-hour limit", usedPercent: 0 },
      { id: "boundary", label: "Boundary", usedPercent: 0 },
      { id: "active", label: "Weekly limit", usedPercent: 60, resetsAt: now + 60_000 },
      { id: "no-reset", label: "Spend limit", usedPercent: 25 },
    ])
  })

  test("LimitsCache reuses fresh entries within TTL and refetches after TTL or on force", async () => {
    let now = 100_000
    let probes = 0
    const cache = new LimitsCache(15_000)
    const probe = async () => ({
      ok: true as const,
      windows: [{ id: "five_hour", label: "5-hour limit", usedPercent: ++probes * 10 }],
    })

    const first = await cache.run("acct-1", { now: () => now }, probe)
    now += 5_000
    const cached = await cache.run("acct-1", { now: () => now }, probe)
    const forced = await cache.run("acct-1", { force: true, now: () => now }, probe)
    now += 15_000
    const expired = await cache.run("acct-1", { now: () => now }, probe)

    expect({ probes, first, cached, forced, expired }).toEqual({
      probes: 3,
      first: [{ id: "five_hour", label: "5-hour limit", usedPercent: 10 }],
      cached: [{ id: "five_hour", label: "5-hour limit", usedPercent: 10 }],
      forced: [{ id: "five_hour", label: "5-hour limit", usedPercent: 20 }],
      expired: [{ id: "five_hour", label: "5-hour limit", usedPercent: 30 }],
    })
  })

  test("LimitsCache deduplicates concurrent probes for the same account", async () => {
    let probes = 0
    const cache = new LimitsCache(15_000)
    const probe = async () => {
      probes++
      await settle(15)
      return { ok: true as const, windows: [{ id: "five_hour", label: "5-hour limit", usedPercent: 42 }] }
    }

    const [a, b] = await Promise.all([cache.run("acct-1", { now: () => 10_000 }, probe), cache.run("acct-1", { now: () => 10_000 }, probe)])

    expect({ probes, a, b }).toEqual({
      probes: 1,
      a: [{ id: "five_hour", label: "5-hour limit", usedPercent: 42 }],
      b: [{ id: "five_hour", label: "5-hour limit", usedPercent: 42 }],
    })
  })

  test("LimitsCache falls back to kept limits with elapsed windows reset, isolated per account", async () => {
    let now = 10_000
    const cache = new LimitsCache(15_000)
    await cache.run("acct-1", { now: () => now }, async () => ({
      ok: true,
      windows: [
        { id: "five_hour", label: "5-hour limit", usedPercent: 88, resetsAt: 20_000 },
        { id: "seven_day", label: "Weekly limit", usedPercent: 35, resetsAt: 500_000 },
      ],
    }))

    now = 30_000
    const sameAccountFallback = await cache.run("acct-1", { now: () => now }, async () => ({ ok: false }))
    const otherAccountFallback = await cache.run("acct-2", { now: () => now }, async () => ({ ok: false }))

    expect({ sameAccountFallback, otherAccountFallback }).toEqual({
      sameAccountFallback: [
        { id: "five_hour", label: "5-hour limit", usedPercent: 0 },
        { id: "seven_day", label: "Weekly limit", usedPercent: 35, resetsAt: 500_000 },
      ],
      otherAccountFallback: undefined,
    })
  })

  test("LimitsCache treats backward clock steps as stale", async () => {
    let now = 50_000
    let probes = 0
    const cache = new LimitsCache(15_000)
    await cache.run("acct-1", { now: () => now }, async () => ({
      ok: true,
      windows: [{ id: "five_hour", label: "5-hour limit", usedPercent: ++probes * 10 }],
    }))

    now = 40_000
    const afterClockBack = await cache.run("acct-1", { now: () => now }, async () => ({
      ok: true,
      windows: [{ id: "five_hour", label: "5-hour limit", usedPercent: ++probes * 10 }],
    }))

    expect({ probes, afterClockBack }).toEqual({
      probes: 2,
      afterClockBack: [{ id: "five_hour", label: "5-hour limit", usedPercent: 20 }],
    })
  })
})

describe("Claude usage scraper", () => {
  test("parseClaudeUsageLimits parses 5h, 7d, model-scoped limits[], excludes oauth_apps, and keeps 0-100 scale", () => {
    const resetsFive = "2026-12-28T15:00:00Z"
    const resetsWeek = "2027-01-03T00:00:00Z"
    const windows = parseClaudeUsageLimits({
      five_hour: { utilization: 0.6, resets_at: resetsFive },
      seven_day: { utilization: "42.4%", resets_at: resetsWeek },
      seven_day_oauth_apps: { utilization: 99, resets_at: resetsWeek },
      seven_day_opus: { utilization: 77, resets_at: resetsWeek },
      limits: [
        { scope: { model: { id: "claude-opus-4-6", display_name: "Opus 4.6" } }, kind: "weekly_scoped", percent: 55.2, resets_at: resetsWeek },
        { scope: { model: { id: "claude-opus-4-6", display_name: "Opus 4.6" } }, kind: "weekly_scoped", percent: 90, resets_at: resetsWeek },
        { scope: { model: { id: "claude-sonnet-4-6", display_name: "Sonnet" } }, kind: "five_hour_scoped", percent: 12, resets_at: resetsFive },
        { scope: { model: { id: "bad" } }, kind: "weekly_scoped", percent: -5 },
      ],
    })

    expect(windows).toEqual([
      { id: "five_hour", label: "5-hour limit", usedPercent: 1, resetsAt: Date.parse(resetsFive) },
      { id: "seven_day", label: "Weekly limit", usedPercent: 42, resetsAt: Date.parse(resetsWeek) },
      { id: "scoped:claude-opus-4-6:weekly_scoped", label: "Opus 4.6 Weekly", usedPercent: 55, resetsAt: Date.parse(resetsWeek) },
      { id: "scoped:claude-sonnet-4-6:five_hour_scoped", label: "Sonnet Session", usedPercent: 12, resetsAt: Date.parse(resetsFive) },
    ])
  })

  test("parseClaudeUsageLimits falls back to legacy seven_day_opus and seven_day_sonnet when limits[] is absent", () => {
    const windows = parseClaudeUsageLimits({
      five_hour: { utilization: 10 },
      seven_day_opus: { utilization: 25 },
      seven_day_sonnet: { utilization: 15 },
    })

    expect(windows).toEqual([
      { id: "five_hour", label: "5-hour limit", usedPercent: 10 },
      { id: "seven_day_opus", label: "Weekly Opus limit", usedPercent: 25 },
      { id: "seven_day_sonnet", label: "Weekly Sonnet limit", usedPercent: 15 },
    ])
  })

  test("ClaudeDriver.limits queries Anthropic OAuth endpoint with manual redirects and falls back on 429 and lapsed tokens", async () => {
    const dir = makeTempDir("mi-claude-oauth-")
    let now = Date.UTC(2026, 11, 28, 10, 0, 0)
    const writeCreds = (expiresAt: number) =>
      writeFileSync(
        path.join(dir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "tok_live",
            refreshToken: "ref_1",
            expiresAt,
            subscriptionType: "max",
            rateLimitTier: "default_claude_max_5x",
          },
        }),
      )
    writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "uuid-a" } }))
    writeCreds(now + 60_000)

    const requests: Array<{ url: string; auth: string | null; beta: string | null; redirect: string | undefined }> = []
    let status = 200
    const driver = new ClaudeDriver({
      executable: () => "/usr/bin/claude",
      configDir: () => dir,
      now: () => now,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        requests.push({
          url: String(input),
          auth: headers.get("authorization"),
          beta: headers.get("anthropic-beta"),
          redirect: init?.redirect,
        })
        if (status !== 200) return new Response("rate limited", { status })
        return Response.json({
          five_hour: { utilization: 34, resets_at: now + 30_000 },
          seven_day: { utilization: 18, resets_at: now + 3_600_000 },
        })
      }) as typeof fetch,
    })

    const initial = await driver.limits()
    now += 20_000
    status = 429
    const on429 = await driver.limits()
    // Token lapses and the 5-hour window has reset: no fetch should fire and 5h reads 0%.
    now += 50_000
    writeCreds(now - 1_000)
    const onLapsed = await driver.limits()

    expect({ requests, initial, on429, onLapsed }).toEqual({
      requests: [
        { url: "https://api.anthropic.com/api/oauth/usage", auth: "Bearer tok_live", beta: "oauth-2025-04-20", redirect: "manual" },
        { url: "https://api.anthropic.com/api/oauth/usage", auth: "Bearer tok_live", beta: "oauth-2025-04-20", redirect: "manual" },
      ],
      initial: [
        { id: "five_hour", label: "5-hour limit", usedPercent: 34, resetsAt: Date.UTC(2026, 11, 28, 10, 0, 30) },
        { id: "seven_day", label: "Weekly limit", usedPercent: 18, resetsAt: Date.UTC(2026, 11, 28, 11, 0, 0) },
      ],
      on429: [
        { id: "five_hour", label: "5-hour limit", usedPercent: 34, resetsAt: Date.UTC(2026, 11, 28, 10, 0, 30) },
        { id: "seven_day", label: "Weekly limit", usedPercent: 18, resetsAt: Date.UTC(2026, 11, 28, 11, 0, 0) },
      ],
      onLapsed: [
        { id: "five_hour", label: "5-hour limit", usedPercent: 0 },
        { id: "seven_day", label: "Weekly limit", usedPercent: 18, resetsAt: Date.UTC(2026, 11, 28, 11, 0, 0) },
      ],
    })
  })

  test("ClaudeDriver.status populates OAuth limits and prefers refreshed profile multiplier tier for plan label", async () => {
    const dir = makeTempDir("mi-claude-probe-")
    const now = Date.UTC(2026, 11, 28, 10, 0, 0)
    writeFileSync(
      path.join(dir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "tok_probe",
          expiresAt: now + 60_000,
          subscriptionType: "team",
          rateLimitTier: "default_claude_max_5x",
        },
      }),
    )
    writeFileSync(
      path.join(dir, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: "uuid-team", userRateLimitTier: "default_claude_max_20x" } }),
    )

    const driver = new ClaudeDriver({
      executable: () => "/usr/bin/claude",
      configDir: () => dir,
      now: () => now,
      fetch: (async () => Response.json({ five_hour: { utilization: 22 } })) as unknown as typeof fetch,
      query: (() =>
        ({
          initializationResult: async () => ({
            account: { email: "dev@example.com", subscriptionType: "team" },
            models: [{ value: "sonnet", displayName: "Sonnet" }],
            commands: [],
          }),
          close() {},
        }) as unknown as Query) as never,
    })

    const result = await driver.status({ refresh: true })

    expect({ plan: result.plan, limits: result.limits }).toEqual({
      plan: "Team 20x",
      limits: [{ id: "five_hour", label: "5-hour limit", usedPercent: 22 }],
    })
  })
})

describe("Codex usage scraper", () => {
  test("codexLimitWindows maps multi-bucket rateLimitsByLimitId (general first) and finite individualLimit spend cap", () => {
    const windows = codexLimitWindows({
      ordinaryUsageAllowed: true,
      accountId: "acc_1",
      rateLimitResetCredits: null,
      rateLimitUpsell: null,
      rateLimits: {
        limitId: "codex",
        limitName: null,
        normalModelSlug: null,
        primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: 1_800_000_000 },
        secondary: null,
        credits: null,
        individualLimit: null,
        spendControlReached: null,
        planType: "pro",
        rateLimitReachedType: null,
      },
      rateLimitsByLimitId: {
        spark: {
          limitId: "spark",
          limitName: "GPT-5.3-Codex-Spark",
          normalModelSlug: null,
          primary: { usedPercent: 64.4, windowDurationMins: 300, resetsAt: 1_800_000_100 },
          secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
          credits: null,
          individualLimit: null,
          spendControlReached: null,
          planType: "pro",
          rateLimitReachedType: null,
        },
        codex: {
          limitId: "codex",
          limitName: "Codex",
          normalModelSlug: null,
          primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: 1_800_000_000 },
          secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1_800_600_000 },
          credits: null,
          individualLimit: { unit: "usd" as never, limit: "200", used: "50", remainingPercent: 75, resetsAt: 1_801_000_000 },
          spendControlReached: false,
          planType: "pro",
          rateLimitReachedType: null,
        },
      },
    })

    expect(windows).toEqual([
      { id: "primary", label: "5-hour limit", usedPercent: 15, resetsAt: 1_800_000_000_000 },
      { id: "secondary", label: "Weekly limit", usedPercent: 40, resetsAt: 1_800_600_000_000 },
      { id: "spark:primary", label: "GPT-5.3-Codex-Spark Session", usedPercent: 64, resetsAt: 1_800_000_100_000 },
      { id: "spark:secondary", label: "GPT-5.3-Codex-Spark Weekly", usedPercent: 20, resetsAt: 1_800_500_000_000 },
      { id: "spend_limit", label: "Spend limit", usedPercent: 25, resetsAt: 1_801_000_000_000 },
    ])
  })

  test("codexLimitWindows ignores unlimited individualLimit caps", () => {
    const windows = codexLimitWindows({
      ordinaryUsageAllowed: true,
      accountId: null,
      rateLimitResetCredits: null,
      rateLimitUpsell: null,
      rateLimitsByLimitId: null,
      rateLimits: {
        limitId: null,
        limitName: null,
        normalModelSlug: null,
        primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: null },
        secondary: null,
        credits: null,
        individualLimit: { unit: "usd" as never, limit: "unlimited", used: "10", remainingPercent: 100, resetsAt: 1_801_000_000 },
        spendControlReached: false,
        planType: "team",
        rateLimitReachedType: null,
      },
    })

    expect(windows).toEqual([{ id: "primary", label: "5-hour limit", usedPercent: 30 }])
  })

  test("CodexDriver.limits skips spawning app-server for missing or API-key auth and spawns for keyring or ChatGPT auth", async () => {
    let connects = 0
    const makeDriver = (home: string) =>
      new CodexDriver({
        executable: () => "/bin/codex",
        codexHome: () => home,
        connect: (handlers) => {
          connects++
          return new ScriptedRpcServer(handlers as ConstructorParameters<typeof ScriptedRpcServer>[0], (method) => {
            if (method === "account/rateLimits/read") {
              return {
                rateLimits: { primary: { usedPercent: 19, windowDurationMins: 300, resetsAt: null }, secondary: null },
                rateLimitsByLimitId: null,
              }
            }
            return {}
          })
        },
      })

    const emptyHome = makeTempDir("mi-codex-empty-")
    const apiKeyHome = makeTempDir("mi-codex-apikey-")
    writeFileSync(path.join(apiKeyHome, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-test" }))

    const keyringHome = makeTempDir("mi-codex-keyring-")
    writeFileSync(path.join(keyringHome, "config.toml"), 'cli_auth_credentials_store = "keyring"\n')

    const chatgptHome = makeTempDir("mi-codex-chatgpt-")
    writeFileSync(
      path.join(chatgptHome, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          account_id: "ws-1",
          id_token: makeJwt({ "https://api.openai.com/auth": { chatgpt_user_id: "usr-1" } }),
        },
      }),
    )

    const emptyLimits = await makeDriver(emptyHome).limits()
    const apiKeyLimits = await makeDriver(apiKeyHome).limits()
    const keyringLimits = await makeDriver(keyringHome).limits()
    const chatgptLimits = await makeDriver(chatgptHome).limits()

    expect({ connects, emptyLimits, apiKeyLimits, keyringLimits, chatgptLimits }).toEqual({
      connects: 2,
      emptyLimits: [],
      apiKeyLimits: [],
      keyringLimits: [{ id: "primary", label: "5-hour limit", usedPercent: 19 }],
      chatgptLimits: [{ id: "primary", label: "5-hour limit", usedPercent: 19 }],
    })
  })

  test("CodexDriver.status maps readable plan names and falls back to bucket planType", async () => {
    const driver = new CodexDriver({
      executable: () => "/bin/codex",
      connect: (handlers) =>
        new ScriptedRpcServer(handlers as ConstructorParameters<typeof ScriptedRpcServer>[0], (method) => {
          if (method === "account/read") return { account: { type: "chatgpt", email: "dev@example.com", planType: null }, requiresOpenaiAuth: true }
          if (method === "model/list") return { data: [], nextCursor: null }
          if (method === "account/rateLimits/read") {
            return {
              rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: null }, secondary: null, planType: "prolite" },
              rateLimitsByLimitId: null,
            }
          }
          return {}
        }),
    })

    const status = await driver.status({ refresh: true })

    expect({ plan: status.plan, limits: status.limits }).toEqual({
      plan: "Pro 100",
      limits: [{ id: "primary", label: "5-hour limit", usedPercent: 12 }],
    })
  })

  test("CodexSession forwards multi-bucket account/rateLimits/updated notifications", async () => {
    let server!: ScriptedRpcServer
    const driver = new CodexDriver({
      executable: () => "/bin/codex",
      connect: (handlers) => {
        server = new ScriptedRpcServer(handlers as ConstructorParameters<typeof ScriptedRpcServer>[0], (method) => {
          if (method === "thread/start") return { thread: { id: "th1" } }
          if (method === "turn/start") return { turn: { id: "turn1" } }
          return {}
        })
        return server
      },
    })
    const { host, events } = createTestHost()
    const session = driver.start({ directory: "/p", model: "gpt-5", agent: "build", access: "project" }, host)
    await session.prompt({ id: "m1", text: "hi", files: [] })

    server.emit("account/rateLimits/updated", {
      rateLimits: {
        limitId: "codex",
        limitName: "Codex",
        primary: { usedPercent: 52, windowDurationMins: 300, resetsAt: null },
        secondary: null,
        individualLimit: { unit: "usd", limit: "100", used: "40", remainingPercent: 60, resetsAt: 0 },
      },
    })
    await session.close()

    expect(events.filter((event) => event.type === "limits")).toEqual([
      {
        type: "limits",
        windows: [
          { id: "primary", label: "5-hour limit", usedPercent: 52 },
          { id: "spend_limit", label: "Spend limit", usedPercent: 40 },
        ],
      },
    ])
  })
})

describe("Core limits refresh and preservation", () => {
  test("Core.refreshLimits updates statuses, normalizes elapsed windows, and emits provider.updated only on change", async () => {
    const dir = makeTempDir("mi-core-limits-")
    let currentWindows: ReadonlyArray<UsageWindow> | undefined = [
      { id: "five_hour", label: "5-hour limit", usedPercent: 90, resetsAt: Date.now() - 10_000 },
      { id: "seven_day", label: "Weekly limit", usedPercent: 30, resetsAt: Date.now() + 3_600_000 },
    ]
    const stubDriver: Driver = {
      id: "stub",
      name: "Stub",
      known: () => ({ installed: true, models: [{ id: "m1", name: "M1" }], checkedAt: 0 }),
      status: async () => ({ installed: true, signedIn: true, account: "a@b.c", models: [{ id: "m1", name: "M1" }], checkedAt: Date.now() }),
      limits: async () => currentWindows,
      start: (_input: StartInput, _host: DriverHost): DriverSession => {
        throw new Error("unused")
      },
    }
    const core = new Core({ dataDir: dir, configFile: path.join(dir, "config.json"), log: () => {}, drivers: [stubDriver] })
    const providerEvents: number[] = []
    core.subscribe((events) => {
      for (const event of events) if (event.type === "provider.updated") providerEvents.push(1)
    })

    const first = await core.refreshLimits()
    await core.refreshLimits()
    // Full harness check returning limits: undefined for the same signed-in account preserves kept limits.
    const checked = await core.checkHarness("stub")
    await core.close()

    expect({
      firstLimits: first[0]?.status.limits,
      checkedLimits: checked.status.limits,
      refreshEmissions: providerEvents.length,
    }).toEqual({
      firstLimits: [
        { id: "five_hour", label: "5-hour limit", usedPercent: 0 },
        { id: "seven_day", label: "Weekly limit", usedPercent: 30, resetsAt: currentWindows[1]!.resetsAt },
      ],
      checkedLimits: [
        { id: "five_hour", label: "5-hour limit", usedPercent: 0 },
        { id: "seven_day", label: "Weekly limit", usedPercent: 30, resetsAt: currentWindows[1]!.resetsAt },
      ],
      // One from first refreshLimits (second was unchanged), plus one from checkHarness.
      refreshEmissions: 2,
    })
  })
})
