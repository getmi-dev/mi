import { describe, expect, test } from "bun:test"
import { harnessStatusText, needsCheck, type Harness } from "../../src/util/harness"

const harness = (patch: Partial<Harness>): Harness => ({
  id: "antigravity",
  name: "Antigravity",
  status: "ready",
  models: 0,
  ...patch,
})

describe("harness status", () => {
  test("reads as the dialog shows it", () => {
    expect(harnessStatusText(harness({ status: "signed-in", account: "a@b.c", plan: "Pro" }))).toBe("Signed in as a@b.c")
    expect(harnessStatusText(harness({ status: "signed-in", plan: "Claude Max" }))).toBe("Signed in · Claude Max")
    expect(harnessStatusText(harness({ status: "signed-out" }))).toBe("Not signed in")
    expect(harnessStatusText(harness({ status: "not-installed" }))).toBe("Not installed")
    expect(harnessStatusText(harness({ status: "disabled" }))).toBe("Disabled")
    expect(harnessStatusText(harness({ status: "warning", models: 1, message: "Could not start" }))).toBe("Could not start")
    expect(harnessStatusText(harness({ status: "ready", models: 3 }))).toBe("Ready")
    expect(harnessStatusText(harness({ status: "idle", idle: { status: "ready", checkedAt: null, checking: true } }))).toBe(
      "Checking…",
    )
    expect(harnessStatusText(harness({ status: "idle", idle: { status: "ready", checkedAt: null, checking: false } }))).toBe(
      "Not checked yet",
    )
  })

  test("the model picker checks idle harnesses with no loaded models", () => {
    expect(needsCheck(harness({ status: "idle", idle: { status: "ready", checkedAt: null, checking: false } }))).toBe(true)
    expect(needsCheck(harness({ status: "idle", idle: { status: "ready", checkedAt: null, checking: true } }))).toBe(false)
    expect(
      needsCheck(harness({ status: "idle", idle: { status: "ready", checkedAt: "2026-01-01T00:00:00.000Z", checking: false } })),
    ).toBe(false)
    expect(needsCheck(harness({ status: "idle", models: 2, idle: { status: "ready", checkedAt: null, checking: false } }))).toBe(
      false,
    )
    expect(needsCheck(harness({ status: "ready", models: 0 }))).toBe(false)
  })
})
