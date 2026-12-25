// Mi: harness status and refresh. The bridge answers `mi.harness` calls on OpenCode's generic RPC route and reports
// check updates as `rpc.mi.harness.updated` events. Shapes mirror packages/bridge/src/routes/harness.ts.
import type { OpenCodeClient } from "@opencode/client"

export const HARNESS_UPDATED = "rpc.mi.harness.updated"

/** "idle": Mi keeps the harness off until a session uses it; `idle` holds its last checked status. */
export type HarnessStatus =
  | "not-installed"
  | "disabled"
  | "signed-in"
  | "signed-out"
  | "error"
  | "warning"
  | "ready"
  | "idle"

export type Harness = {
  id: string
  name: string
  status: HarnessStatus
  account?: string
  plan?: string
  message?: string
  models: number
  idle?: { status: HarnessStatus; checkedAt: string | null; checking: boolean }
}

/** When an idle harness was checked: the time today, else the date. */
function checkedTime(iso: string, now = new Date()) {
  const date = new Date(iso)
  const pad = (value: number) => String(value).padStart(2, "0")
  return date.toDateString() === now.toDateString()
    ? `${pad(date.getHours())}:${pad(date.getMinutes())}`
    : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** One line for the harness list. */
export function harnessStatusText(harness: Harness): string {
  switch (harness.status) {
    case "idle": {
      const idle = harness.idle
      if (idle?.checking) return "Checking…"
      if (!idle?.checkedAt) return "Not checked yet"
      const last = harnessStatusText({ ...harness, status: idle.status, idle: undefined })
      return `${last} · not checked since ${checkedTime(idle.checkedAt)}`
    }
    case "not-installed":
      return "Not installed"
    case "disabled":
      return "Disabled"
    case "signed-in":
      return harness.account ? `Signed in as ${harness.account}` : harness.plan ? `Signed in · ${harness.plan}` : "Signed in"
    case "signed-out":
      return "Not signed in"
    case "error":
      return harness.message ?? "Not available"
    case "warning":
      return harness.message ?? "Not ready"
    case "ready":
      return harness.models > 0 ? "Ready" : (harness.message ?? "Checking…")
  }
}

/** An idle harness the model picker has no models of yet, so it checks it. */
export const needsCheck = (harness: Harness) =>
  harness.status === "idle" && harness.models === 0 && !harness.idle?.checking && !harness.idle?.checkedAt

export function harnessApi(api: OpenCodeClient) {
  const call = async <T>(method: string, input: Record<string, unknown> = {}) =>
    (await api.rpc.call({ rpcID: "mi.harness", method, input: input as never })).output as T
  return {
    list: () => call<{ harnesses: Harness[] }>("list").then((result) => result.harnesses),
    /** Checks idle harnesses (one, or every installed one) in the background; changes arrive as harness/provider updates. */
    refresh: (id?: string) => call<{ harnesses: Harness[] }>("refresh", id ? { id } : {}).then((result) => result.harnesses),
    get: (id: string) => call<Harness>("get", { id }),
  }
}
