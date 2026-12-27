import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

const location = { directory, project: { id: "proj_test", directory, canonical: directory } }

const model = (id: string, name: string, input: number) => ({
  id,
  modelID: id,
  providerID: "opencode",
  name,
  status: "active",
  enabled: true,
  cost: [{ input, output: input * 5, cache: { read: 0, write: 0 } }],
  capabilities: { input: ["text"], output: ["text"], reasoning: false, toolCall: true, attachment: false },
  limit: { context: 1_000_000, output: 64_000 },
  variants: [],
  time: { released: 1 },
})

test("shows what the workspace's limits leave and why a refused turn stopped", async () => {
  await using state = await tmpdir()
  const session = {
    id: "ses_usage_limits",
    projectID: "proj_test",
    location: { directory },
    title: "Usage limits",
    agent: "build",
    model: { providerID: "opencode", id: "gpt-5" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  }
  const resetsAt = "2026-11-01T00:00:00.000Z"
  // One request that fills GPT-5's context costs $4, so the $6 left won't cover three.
  const limits = {
    workspace: { id: "wrk_1", name: "Acme", usageURL: "https://opencode.ai/wrk_1/activity/overview" },
    budgets: [
      {
        id: "picked",
        limit: 50,
        spent: 44,
        scope: "each",
        per: "set",
        coverage: "models",
        models: [
          { providerID: "opencode", modelID: "gpt-5", name: "GPT-5" },
          { providerID: "opencode", modelID: "claude-opus-4.6", name: "Claude Opus 4.6" },
        ],
        vendors: [],
        picked: true,
        shared: false,
        resetsAt: Date.parse(resetsAt),
      },
    ],
  }
  await using setup = await createAppFixture({
    width: 110,
    height: 36,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "off" } },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [
            {
              id: "msg_refused",
              type: "assistant",
              agent: "build",
              model: session.model,
              content: [],
              finish: "error",
              error: {
                type: "provider.model-budget-limit",
                message: "You've reached the spend limit for this model. Switch models to keep going.",
                status: 429,
                response: {
                  body: JSON.stringify({
                    type: "error",
                    error: { type: "BudgetLimitError", message: "A budget policy for this model has been reached." },
                    metadata: { coverage: "models", resetsAt },
                  }),
                },
              },
              time: { created: 2, completed: 3 },
            },
            { id: "msg_user", type: "user", text: "Refactor the parser", time: { created: 1 } },
          ],
          cursor: {},
        })
      if ([`/api/session/${session.id}/inbox`, `/api/session/${session.id}/permission`].includes(url.pathname))
        return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider")
        return json({ location, data: [{ id: "opencode", integrationID: "opencode", name: "OpenCode" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [model("gpt-5", "GPT-5", 4), model("claude-opus-4.6", "Claude Opus 4.6", 5)],
        })
      if (url.pathname === "/api/integration")
        return json({
          location,
          data: [
            {
              id: "opencode",
              name: "OpenCode Console",
              methods: [],
              connections: [{ type: "credential", method: "oauth", id: "cred_console", label: "Acme" }],
            },
          ],
        })
      if (url.pathname === "/api/experimental/usage/limits") return json({ location, data: limits })
      return undefined
    },
  })

  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Refactor the parser"))
  // The refused turn says which limit stopped it and how to keep going, and the composer warns as the model runs low.
  await setup.waitForFrame(
    (frame) =>
      frame.includes("GPT-5 usage limit reached") &&
      frame.includes("Switch model with") &&
      /GPT-5 · OpenCode +\$6 left/.test(frame) &&
      frame.includes("Running low on GPT-5"),
  )

  await setup.mockInput.typeText("/usage")
  setup.mockInput.pressEnter()
  // Shared money would look counted twice on every row, so only the selected model shows its amount.
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Usage") &&
      /Claude Opus 4\.6 +\$6 left/.test(frame) &&
      !/GPT-5 +\$6 left/.test(frame),
  )

  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Usage › Claude Opus 4.6") &&
      frame.includes("$6 remaining") &&
      frame.includes("$44 used of $50") &&
      frame.includes("Only you · GPT-5, Claude Opus 4.6"),
  )

  // The model picker has no usage action and no per-model detail line; /usage is the way to the full list.
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Usage › Claude Opus 4.6"))
  await setup.mockInput.typeText("/models")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Search models") && frame.includes("favorite ctrl+f"))
  const picker = setup.captureCharFrame()
  expect(picker).not.toContain("usage ctrl+u")
  expect(picker).not.toContain("per 1M")
})

test.each([true, false])("/usage shows the current harness's plan limits (reported: %s)", async (reported) => {
  await using state = await tmpdir()
  const session = {
    id: "ses_harness_limits",
    projectID: "proj_test",
    location: { directory },
    title: "Harness limits",
    agent: "build",
    model: { providerID: "codex", id: "gpt-5-codex" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  }
  // The bridge reports one percent budget per harness window, keyed `<instanceId>:<windowId>`, listing its models.
  const window = (providerID: string, modelID: string, id: string, label: string, spent: number) => ({
    id: `${providerID}:${id}`,
    limit: 100,
    spent,
    scope: "each",
    per: "set",
    coverage: "models",
    models: [{ providerID, modelID, name: modelID }],
    vendors: [label.split(" · ")[0]],
    picked: false,
    shared: false,
    resetsAt: Date.parse("2026-11-01T00:00:00.000Z"),
    unit: "percent",
    label,
  })
  const limits = reported
    ? {
        workspace: { id: "mi", name: "Harness plans", usageURL: "" },
        budgets: [
          window("codex", "gpt-5-codex", "session", "Codex · Session", 88),
          window("codex", "gpt-5-codex", "weekly", "Codex · Weekly", 40),
          window("claudeAgent", "sonnet", "session", "Claude Code · Session", 10),
        ],
      }
    : null
  await using setup = await createAppFixture({
    width: 110,
    height: 36,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, sidebar: { inspector: "off" } },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (
        [
          `/api/session/${session.id}/message`,
          `/api/session/${session.id}/inbox`,
          `/api/session/${session.id}/permission`,
        ].includes(url.pathname)
      )
        return json({ data: [], cursor: {} })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider")
        return json({
          location,
          data: [
            { id: "codex", name: "Codex" },
            { id: "claudeAgent", name: "Claude Code" },
          ],
        })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { ...model("gpt-5-codex", "GPT-5 Codex", 0), providerID: "codex", cost: [] },
            { ...model("sonnet", "Claude Sonnet", 0), providerID: "claudeAgent", cost: [] },
          ],
        })
      if (url.pathname === "/api/experimental/usage/limits") return json({ location, data: limits })
      return undefined
    },
  })

  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Build · GPT-5 Codex · Codex"))
  // The prompt warns with the window closest to running out.
  if (reported) await setup.waitForFrame((frame) => /GPT-5 Codex · Codex +12% left/.test(frame))
  await setup.mockInput.typeText("/usage")
  setup.mockInput.pressEnter()
  if (!reported) {
    await setup.waitForFrame((frame) => frame.includes("None of your harnesses report plan limits."))
    return
  }
  const frame = await setup.waitForFrame(
    (frame) => /Codex · Session .*12% left/.test(frame) && /Codex · Weekly .*60% left/.test(frame),
  )
  expect(frame).toContain("Search usage")
  expect(frame).not.toContain("Search models")
  expect(frame).not.toContain("Claude Code · Session")
})
