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
  signedIn?: boolean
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

function signedInText(harness: Harness): string | undefined {
  if (harness.account) return `Signed in as ${harness.account}`
  if (harness.plan) return `Signed in · ${harness.plan}`
  if (harness.signedIn || harness.status === "signed-in") return "Signed in"
  return undefined
}

/** Truncates at a word boundary so warning notes never clip awkwardly mid-word. */
export function truncateWords(text: string, maxLength: number): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (maxLength <= 0) return ""
  if (clean.length <= maxLength) return clean
  if (maxLength === 1) return "…"
  const slice = clean.slice(0, maxLength - 1)
  const space = slice.lastIndexOf(" ")
  const cut = space > 0 ? slice.slice(0, space).replace(/[.,;:·-]+$/, "") : slice
  return `${cut || slice}…`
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
      return signedInText(harness) ?? "Signed in"
    case "signed-out":
      return "Not signed in"
    case "error":
      return harness.message ?? "Not available"
    case "warning": {
      const signed = signedInText(harness)
      if (signed && harness.message) return `${signed} · ${harness.message}`
      if (signed) return signed
      return harness.message ?? "Not ready"
    }
    case "ready":
      return harness.models > 0 ? "Ready" : (harness.message ?? "Checking…")
  }
}

/** Row description and optional wrapped detail for `/harnesses`, keeping status visible alongside truncated warnings. */
export function harnessRowDisplay(
  harness: Harness,
  maxWidth: number,
): { description: string; detail?: string } {
  const full = harnessStatusText(harness)
  if (full.length <= maxWidth) return { description: full }

  const effectiveStatus = harness.status === "idle" ? harness.idle?.status : harness.status
  if (effectiveStatus === "warning" && harness.message) {
    const signed = signedInText(harness)
    if (signed) {
      const separator = " · "
      const remaining = maxWidth - signed.length - separator.length
      if (remaining >= 10) {
        return {
          description: `${signed}${separator}${truncateWords(harness.message, remaining)}`,
          detail: harness.message,
        }
      }
      return {
        description: truncateWords(signed, maxWidth),
        detail: harness.message,
      }
    }
  }

  return {
    description: truncateWords(full, maxWidth),
    detail: harness.message ?? full,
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
