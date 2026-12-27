// What the route modules share: the host connection, the project, and the TUI's event stream.
import path from "node:path"
import type { HarnessEntry, HostConnection, Mode } from "@mi-code/core"
import type { EventHub } from "./events"
import type { Files } from "./files"
import { decodeSegment } from "./http"

export interface Context {
  readonly host: HostConnection
  /** The directory Mi was started in: the project. */
  readonly directory: string
  /** Originating window environment variables forwarded to `!` shell commands. */
  readonly env?: Readonly<Record<string, string>>
  readonly events: EventHub
  readonly files: Files
  /** File lookup helper scoped to a specific project or worktree directory. */
  filesFor(directory: string): Files
  /** Permission mode of new sessions that don't name one. */
  readonly mode: Mode
  /** Every harness Mi offers, with its last check. */
  harnesses(): Promise<ReadonlyArray<HarnessEntry>>
  /** The harness the TUI last worked with: its commands and limits are the ones shown. */
  currentHarness(): Promise<HarnessEntry | undefined>
  useHarness(id: string): void
  /** Directory for attachments the TUI sends. */
  readonly attachmentsDir: string
  /** Where new worktrees went by default (Mi's data directory). */
  readonly worktreesDir: string
  /** The project's linked Git worktrees the bridge knows of, wherever `worktrees.location` put them. */
  readonly worktrees: Set<string>
  /** Resolves once the initial async `git worktree list` scan finishes. */
  readonly worktreesReady: Promise<void>
  /** Marks a session as active in this window so its transcript events are forwarded from the host. */
  watchSession(id: string): void
  log(message: string, extra?: unknown): void
  notify(toast: { title?: string; message: string; variant: "info" | "success" | "warning" | "error" }): void
}

export interface Route {
  readonly url: URL
  readonly request: Request
  readonly method: string
  readonly pathname: string
}

export type Handler = (context: Context, route: Route) => Promise<Response | undefined> | Response | undefined

export interface SessionRoute extends Route {
  readonly sessionID: string
  /** The path after `/api/session/:id/`, or "" for the session itself. */
  readonly rest: string
}

/** Whether `target` is equal to or inside `root` (safe even when `root === "/"`). */
export function isInside(root: string, target: string) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

/** Whether `directory` belongs to the window's project or one of its worktrees. */
export function belongsToProject(context: Pick<Context, "directory" | "worktreesDir" | "worktrees">, directory: string) {
  return (
    isInside(context.directory, directory) ||
    isInside(context.worktreesDir, directory) ||
    [...context.worktrees].some((worktree) => isInside(worktree, directory))
  )
}

/** Deterministic project ID matching `@mi-code/core`. */
export function projectId(directory: string) {
  return `proj_${Bun.hash(directory).toString(16)}`
}

/** The directory a request is about (`location[directory]`), else the window's. Catalog answers name it back. */
export function requestedDirectory(context: Pick<Context, "directory">, url: URL) {
  return url.searchParams.get("location[directory]") ?? url.searchParams.get("directory") ?? context.directory
}

const SESSION_PATH = /^\/api\/(?:experimental\/)?session\/([^/]+)(?:\/(.*))?$/

/** `/api/session/:id/…` and `/api/experimental/session/:id/…`. */
export function sessionRoute(route: Route): SessionRoute | undefined {
  const match = route.pathname.match(SESSION_PATH)
  if (!match || match[1] === "active" || match[1] === "stats" || match[1] === "import" || match[1] === "native") return undefined
  return { ...route, sessionID: decodeSegment(match[1]!), rest: match[2] ?? "" }
}
