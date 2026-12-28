// Wire types and runtime discovery shared between `mi host` and every TUI window's HostClient.
// Kept dependency-free so TUI windows don't pull Core, SQLite, or harness SDKs into memory on import.
import { readFileSync } from "node:fs"
import path from "node:path"
import type { Method } from "./methods"

/** Where a running host listens; written once it is ready, removed when it stops. */
export interface HostRuntime {
  readonly protocol: number
  readonly build: string
  readonly pid: number
  readonly port: number
  readonly token: string
}

/** Bumped when methods or events change incompatibly. */
export const PROTOCOL = 2

export const runtimeFile = (dataDir: string) => path.join(dataDir, "host.json")

export function readRuntime(dataDir: string): HostRuntime | undefined {
  try {
    const value = JSON.parse(readFileSync(runtimeFile(dataDir), "utf8")) as HostRuntime
    return typeof value.port === "number" && typeof value.token === "string" ? value : undefined
  } catch {
    return undefined
  }
}

export interface Request {
  readonly id: number
  readonly method: Method
  readonly params?: unknown
}

export type Reply =
  | { readonly id: number; readonly result: unknown }
  | { readonly id: number; readonly error: { readonly message: string; readonly tag?: string; readonly status: 400 | 404 } }

/** High-frequency / large-payload transcript events only needed by windows watching that session. */
export const TRANSCRIPT_EVENTS = new Set([
  "session.message.created",
  "session.message.updated",
  "session.message.deleted",
  "session.message.part.updated",
  "session.message.part.removed",
  "session.text.started",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.started",
  "session.reasoning.delta",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.input.delta",
  "session.tool.called",
  "session.tool.started",
  "session.tool.progress",
  "session.tool.updated",
  "session.tool.success",
  "session.tool.failed",
  "session.tool.error",
  "session.step.started",
  "session.step.ended",
  "session.step.finished",
  "session.shell.started",
  "session.shell.output",
  "session.shell.finished",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.dequeued",
  "session.inbox.cancelled",
  "session.inbox.updated",
  "session.todo.updated",
])

export function eventSessionId(event: { readonly data?: unknown }): string | undefined {
  const data = event.data as { sessionID?: unknown } | undefined
  return typeof data?.sessionID === "string" ? data.sessionID : undefined
}

const DEV_TS_RE = /^dev-(\d+)$/
const isDevBuild = (value: string) => value === "dev" || DEV_TS_RE.test(value)

/**
 * Decides whether a connecting client should retire an idle host of another build.
 * Rejects older or unversioned (pre-0.2.2) callers so stale processes never kill a newer host during upgrades.
 */
export function shouldRetireHost(
  hostBuild: string,
  clientBuild: string | undefined,
  hostProtocol: number,
  clientProtocol?: number,
): boolean {
  if (clientProtocol !== undefined && clientProtocol !== hostProtocol) return clientProtocol > hostProtocol
  if (!clientBuild || clientBuild === hostBuild) return false
  try {
    return Bun.semver.order(clientBuild, hostBuild) > 0
  } catch {}
  const hostDev = DEV_TS_RE.exec(hostBuild)
  const clientDev = DEV_TS_RE.exec(clientBuild)
  if (hostDev && clientDev) return Number(clientDev[1]) > Number(hostDev[1])
  if (isDevBuild(clientBuild) !== isDevBuild(hostBuild)) return isDevBuild(clientBuild)
  return true
}
