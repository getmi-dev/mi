import { expect, test } from "bun:test"
import { createPluginContext, type MiTuiPluginContext, type Registry, type usePluginHost } from "../src/plugin/api"

type Host = ReturnType<typeof usePluginHost>

test("plugin context exposes mi.rpc and mi.onUiRequest bridge", async () => {
  const rpcCalls: Array<{ rpcID: string; method: string; input: unknown }> = []
  const listeners = new Map<string, Array<(event: unknown) => void>>()

  const host = {
    app: { version: "test", channel: "test" },
    client: {
      api: {
        rpc: {
          call: async (req: { rpcID: string; method: string; input: unknown }) => {
            rpcCalls.push(req)
            if (req.rpcID === "mi.plugin" && req.method === "db:get_profile") {
              return { output: { profile: "staging" } }
            }
            return { output: { ok: true } }
          },
        },
      },
      event: {
        on: (type: string, cb: (event: unknown) => void) => {
          const list = listeners.get(type) ?? []
          list.push(cb)
          listeners.set(type, list)
          return () => {
            const next = (listeners.get(type) ?? []).filter((fn) => fn !== cb)
            listeners.set(type, next)
          }
        },
      },
    },
    keymap: {},
    shortcuts: {},
    keymapState: {},
    sessionTabs: {},
    toast: { show() {} },
    dialog: { replace() {}, clear() {}, setSize() {}, setCentered() {} },
    route: { data: { type: "home" }, navigate() {} },
    data: { session: { root: (id: string) => id, get: () => undefined } },
  } as unknown as Host

  const owned: Array<() => Promise<void>> = []
  const registry: Registry = { has: () => false, set() {}, remove() {}, active: () => true }
  const ctx = createPluginContext({ host, id: "db", options: undefined, owned, registry }) as MiTuiPluginContext

  // 1. mi.rpc forwards to `mi.plugin` with `<pluginId>:<method>`
  const result = await ctx.mi.rpc<{ profile: string }>("get_profile", { include: true })
  expect(result).toEqual({ profile: "staging" })
  expect(rpcCalls[0]).toEqual({ rpcID: "mi.plugin", method: "db:get_profile", input: { include: true } })

  // 2. mi.onUiRequest filters by pluginId + kind and replies through `mi.host` `plugin.ui.reply`
  const seen: Array<{ sql: string }> = []
  ctx.mi.onUiRequest<{ sql: string }, { approved: boolean }>("confirm_query", (payload, controls) => {
    seen.push(payload)
    void controls.reply({ approved: true })
  })

  for (const cb of listeners.get("mi.plugin.ui.requested") ?? []) {
    // Different plugin -> ignored
    cb({ data: { id: "pui_other", sessionID: "ses_1", pluginId: "other", kind: "confirm_query", payload: { sql: "IGNORE" } } })
    // Matching plugin + kind -> handled
    cb({ data: { id: "pui_1", sessionID: "ses_1", pluginId: "db", kind: "confirm_query", payload: { sql: "SELECT 1" } } })
  }

  expect(seen).toEqual([{ sql: "SELECT 1" }])
  expect(rpcCalls[1]).toEqual({
    rpcID: "mi.host",
    method: "plugin.ui.reply",
    input: { id: "pui_1", result: { approved: true } },
  })
})
