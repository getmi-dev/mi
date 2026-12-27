// The TUI's Harnesses dialog, through OpenCode's generic RPC route: `POST /api/rpc/mi.harness/<method>` with
// `{ input }`, answered with `{ output }`. Each harness signs in with its own CLI (`claude`, `codex login`…), so the
// dialog shows status and how to sign in; checking a harness starts its CLI without sending a prompt.
import type { HarnessEntry } from "@mi-code/core"
import type { Context, Handler } from "../context"
import { badRequest, body, decodeSegment, json, notFound } from "../http"

export const RPC_ID = "mi.harness"
export const UPDATED_EVENT = `rpc.${RPC_ID}.updated`
const PATH = `/api/rpc/${RPC_ID}/`

/** How to sign each harness in from a terminal. */
const SIGN_IN: Record<string, string> = {
  claude: "Run `claude` and sign in with /login.",
  codex: "Run `codex login`.",
  antigravity: "Run `agy` and sign in with Google.",
  copilot: "Run `copilot login`.",
  opencode: "Run `opencode auth login` to connect a provider.",
  pi: "Run `pi auth login` or set a provider API key.",
  cursor: "Run `cursor-agent login` (or set CURSOR_API_KEY).",
  muse: "Run `muse login`.",
  kiro: "Run `kiro-cli login` (or set KIRO_API_KEY).",
  fx: "Run `fx login`.",
}

const inflightByContext = new WeakMap<Context, Map<string, Promise<void>>>()

function inflightFor(context: Context): Map<string, Promise<void>> {
  let map = inflightByContext.get(context)
  if (!map) {
    map = new Map()
    inflightByContext.set(context, map)
  }
  return map
}

export function harnessView(entry: HarnessEntry, checking = false) {
  const status = entry.status.checkedAt ? entry.status : undefined
  const baseState = !status
    ? entry.status.installed
      ? "idle"
      : "not-installed"
    : !status.installed
      ? "not-installed"
      : status.problem
        ? "error"
        : status.signedIn === false
          ? "signed-out"
          : status.warning
            ? "warning"
            : status.signedIn
              ? "signed-in"
              : "ready"
  const state = checking ? "idle" : baseState
  const idle =
    state === "idle"
      ? {
          status: baseState === "idle" ? "ready" : baseState,
          checkedAt: status?.checkedAt ? new Date(status.checkedAt).toISOString() : null,
          checking,
        }
      : undefined
  return {
    id: entry.id,
    name: entry.name,
    status: state,
    ...(status?.signedIn ? { signedIn: true } : {}),
    ...(status?.account ? { account: status.account } : {}),
    ...(status?.plan ? { plan: status.plan } : {}),
    ...(status?.problem || baseState === "signed-out"
      ? { message: status?.problem ?? SIGN_IN[entry.id] }
      : status?.warning
        ? { message: status.warning }
        : {}),
    models: entry.status.models.length,
    canSignIn: false,
    canSignOut: false,
    methods: [],
    signIn: null,
    ...(idle ? { idle } : {}),
  }
}

export const harness: Handler = async (context, route) => {
  if (route.method !== "POST" || !route.pathname.startsWith(PATH)) return undefined
  const method = decodeSegment(route.pathname.slice(PATH.length))
  const input = (await body<{ input?: { id?: unknown } }>(route.request)).input ?? {}
  const inflight = inflightFor(context)
  const output = async () => {
    switch (method) {
      case "list":
        return { harnesses: (await context.harnesses()).map((entry) => harnessView(entry, inflight.has(entry.id))) }
      case "refresh": {
        const all = await context.harnesses()
        const id = input.id !== undefined ? required(input.id) : undefined
        const targets = id ? all.filter((entry) => entry.id === id) : all.filter((entry) => entry.status.installed)
        // In the background: each result arrives as an update event.
        for (const entry of targets) void check(context, entry)
        return { harnesses: all.map((entry) => harnessView(entry, inflight.has(entry.id))) }
      }
      case "get": {
        const id = required(input.id)
        const entry = (await context.harnesses()).find((item) => item.id === id)
        if (!entry) throw notFound("HarnessNotFoundError", `No harness ${id}`)
        return harnessView(entry, inflight.has(entry.id))
      }
      case "signIn": {
        const id = required(input.id)
        return harnessView(await context.host.call("harness.check", { id }))
      }
      case "signOut":
      case "respond":
      case "complete":
      case "cancel":
        throw badRequest(`Sign in and out with the harness's own CLI. ${SIGN_IN[required(input.id)] ?? ""}`.trim())
    }
    throw badRequest(`Unknown harness method ${method}`)
  }
  return json({ output: await output() })
}

function check(context: Context, entry: HarnessEntry): Promise<void> {
  const inflight = inflightFor(context)
  const existing = inflight.get(entry.id)
  if (existing) return existing

  const run = (async () => {
    try {
      const updated = await context.host.call("harness.check", { id: entry.id })
      inflight.delete(entry.id)
      context.events.emit({
        type: UPDATED_EVENT,
        data: { harness: harnessView(updated, false) },
        location: { directory: context.directory },
      })
    } catch (error) {
      inflight.delete(entry.id)
      context.log("harness check failed", { id: entry.id, error: String(error) })
      context.events.emit({
        type: UPDATED_EVENT,
        data: { harness: harnessView(entry, false) },
        location: { directory: context.directory },
      })
    }
  })()

  inflight.set(entry.id, run)
  context.events.emit({
    type: UPDATED_EVENT,
    data: { harness: harnessView(entry, true) },
    location: { directory: context.directory },
  })
  return run
}

function required(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw badRequest("id is required")
  return value.trim()
}
