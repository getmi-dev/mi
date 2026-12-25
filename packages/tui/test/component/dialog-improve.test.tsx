/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { DialogImprove } from "../../src/component/dialog-improve"
import { model, renderLocal } from "../fixture/local"
import { directory, json } from "../fixture/tui-client"

const BASELINE_RESPONSE = {
  report: {
    mode: "deterministic",
    sessionsAnalyzed: 8,
    turnsAnalyzed: 42,
    steeringTurnsAnalyzed: 3,
    prCommentsAnalyzed: 0,
    proposals: [
      {
        id: "perm-bun-test",
        kind: "permission",
        scope: "project",
        confidence: "measured",
        title: "Allow bun test without prompting",
        summary: "Approved bun test 6 times across 4 sessions.",
        evidence: ["6 manual approvals in 4 sessions"],
        targetPath: ".mi/permissions.json",
        content: '{"shell":{"bun test*":"allow"}}',
        source: "heuristic",
      },
    ],
  },
  text: "Baseline report",
  markdown: "# Baseline report",
}

const HYBRID_RESPONSE = {
  report: {
    mode: "hybrid",
    sessionsAnalyzed: 8,
    turnsAnalyzed: 42,
    steeringTurnsAnalyzed: 3,
    prCommentsAnalyzed: 0,
    synthesizedBy: { harness: "antigravity", model: "gemini-2.5-pro" },
    proposals: [
      {
        id: "agents-bun-test",
        kind: "agents_md",
        scope: "project",
        confidence: "measured",
        title: "Document bun test workflow in AGENTS.md",
        summary: "Replaced generic note with exact bun test verification steps.",
        evidence: ["8 sessions ran bun test after edits"],
        targetPath: "AGENTS.md",
        content: "<!-- mi-improve:agents-bun-test -->\nRun `bun test`.\n",
        source: "synthesized",
      },
    ],
  },
  text: "Hybrid report",
  markdown: "# Hybrid report",
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const ANTIGRAVITY_MODEL = {
  ...model("gemini-2.5-pro"),
  providerID: "antigravity",
  name: "Gemini 2.5 Pro",
}

const ANTIGRAVITY_PROVIDER = {
  id: "antigravity",
  name: "Antigravity",
  activation: "enabled",
  package: "antigravity",
}

test("/improve keeps proposals visible while streaming live AI refine progress, toggles output, and finishes cleanly", async () => {
  let refineRunId: string | undefined
  const refineGate = deferred<Response>()

  await using setup = await renderLocal({
    models: [ANTIGRAVITY_MODEL],
    fetch: async (url, request) => {
      if (url.pathname === "/api/provider") {
        return json({ location: { directory }, data: [ANTIGRAVITY_PROVIDER] })
      }
      if (url.pathname === "/api/rpc/mi.host/improve.run") {
        const { input } = (await request.json()) as {
          input: { runId?: string; synthesize?: boolean }
        }
        if (input.synthesize) {
          refineRunId = input.runId
          return refineGate.promise
        }
        return json({ output: BASELINE_RESPONSE })
      }
    },
  })

  setup.renderer.start()
  setup.dialog.replace(() => <DialogImprove />)
  await setup.waitForFrame((frame) => frame.includes("Allow bun test without prompting"))

  // Trigger AI refine with [w]
  setup.mockInput.pressKey("w")
  await setup.waitFor(() => Boolean(refineRunId))
  await setup.waitForFrame((frame) => frame.includes("cancel x"))

  // Baseline proposal MUST remain visible while refining!
  const initialRefineFrame = setup.captureCharFrame()
  expect(initialRefineFrame).toContain("Allow bun test without prompting")
  expect(initialRefineFrame).toContain("cancel x")

  // Emit live thinking progress
  setup.events.emit({
    type: "mi.improve.progress",
    data: {
      runId: refineRunId,
      phase: "thinking",
      message: "Thinking (Antigravity)…",
      reasoning: "Checking repeated bun test approvals across recent sessions.",
      chars: 58,
      timestamp: Date.now(),
    },
  } as never)

  await setup.waitForFrame(
    (frame) =>
      frame.includes("Thinking (Antigravity)…") &&
      frame.includes("Checking repeated bun test approvals"),
  )

  // Emit streaming proposals + tokens
  setup.events.emit({
    type: "mi.improve.progress",
    data: {
      runId: refineRunId,
      phase: "streaming",
      message: "Drafting proposals (1 found)…",
      output: '{"proposals":[{"title":"Document bun test workflow in AGENTS.md"}]}',
      detectedTitles: ["Document bun test workflow in AGENTS.md"],
      tokens: { input: 2400, output: 180 },
      chars: 140,
      timestamp: Date.now(),
    },
  } as never)

  await setup.waitForFrame(
    (frame) =>
      frame.includes("Drafting proposals (1 found)…") &&
      frame.includes("+ Document bun test workflow in AGENTS.md") &&
      frame.includes("2.4k in · 180 out"),
  )

  // Toggle live output off with [o]
  setup.mockInput.pressKey("o")
  await setup.waitForFrame((frame) => frame.includes("show output") && !frame.includes("Live stream:"))

  // Complete refinement -> transitions smoothly to hybrid proposals
  refineGate.resolve(json({ output: HYBRID_RESPONSE }))
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Improve (Refined · antigravity/gemini-2.5-pro)") &&
      frame.includes("Document bun test workflow in AGENTS.md") &&
      !frame.includes("cancel x"),
  )
})

test("/improve [x] cancels in-flight AI refinement and keeps deterministic proposals intact", async () => {
  const cancelled: string[] = []
  let refineRunId: string | undefined
  const refineGate = deferred<Response>()

  await using setup = await renderLocal({
    models: [ANTIGRAVITY_MODEL],
    fetch: async (url, request) => {
      if (url.pathname === "/api/provider") {
        return json({ location: { directory }, data: [ANTIGRAVITY_PROVIDER] })
      }
      if (url.pathname === "/api/rpc/mi.host/improve.run") {
        const { input } = (await request.json()) as {
          input: { runId?: string; synthesize?: boolean }
        }
        if (input.synthesize) {
          refineRunId = input.runId
          return refineGate.promise
        }
        return json({ output: BASELINE_RESPONSE })
      }
      if (url.pathname === "/api/rpc/mi.host/improve.cancel") {
        const { input } = (await request.json()) as { input: { runId: string } }
        cancelled.push(input.runId)
        refineGate.reject(new Error("Improve run cancelled"))
        return json({ output: { cancelled: true } })
      }
    },
  })

  setup.renderer.start()
  setup.dialog.replace(() => <DialogImprove />)
  await setup.waitForFrame((frame) => frame.includes("Allow bun test without prompting"))

  setup.mockInput.pressKey("w")
  await setup.waitFor(() => Boolean(refineRunId))
  await setup.waitForFrame((frame) => frame.includes("cancel x"))

  // Cancel with [x]
  setup.mockInput.pressKey("x")
  await setup.waitFor(() => cancelled.length === 1)
  expect(cancelled).toEqual([refineRunId!])

  await setup.waitForFrame(
    (frame) =>
      frame.includes("Allow bun test without prompting") &&
      frame.includes("On-demand AI:") &&
      !frame.includes("cancel x") &&
      !frame.includes("AI refinement failed"),
  )
})

test("/improve shows refine errors without wiping deterministic proposals", async () => {
  await using setup = await renderLocal({
    models: [ANTIGRAVITY_MODEL],
    fetch: async (url, request) => {
      if (url.pathname === "/api/provider") {
        return json({ location: { directory }, data: [ANTIGRAVITY_PROVIDER] })
      }
      if (url.pathname === "/api/rpc/mi.host/improve.run") {
        const { input } = (await request.json()) as { input: { synthesize?: boolean } }
        if (input.synthesize) {
          return new Response(JSON.stringify({ message: "quota exceeded" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          })
        }
        return json({ output: BASELINE_RESPONSE })
      }
    },
  })

  setup.renderer.start()
  setup.dialog.replace(() => <DialogImprove />)
  await setup.waitForFrame((frame) => frame.includes("Allow bun test without prompting"))

  setup.mockInput.pressKey("w")
  await setup.waitForFrame(
    (frame) =>
      frame.includes("AI refinement failed:") &&
      frame.includes("Allow bun test without prompting"),
  )
})
