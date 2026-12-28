/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { MiEvent as OpenCodeEvent } from "../../src/client"
import { testRender } from "@opentui/solid"
import { ConfigProvider } from "../../src/config"
import { ClientProvider, useClient } from "../../src/context/client"
import { DataProvider, useData } from "../../src/context/data"
import { LocationProvider } from "../../src/context/location"
import { RouteProvider, useRoute } from "../../src/context/route"
import { TuiAppProvider } from "../../src/context/runtime"
import { SessionStateProvider, useSessionState } from "../../src/context/session-state"
import { StorageProvider } from "../../src/context/storage"
import { createApi, createEventStream, createFetch, directory, json } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"
import { tmpdir } from "../fixture/fixture"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { until } from "../fixture/turn"

async function renderSessionState(
  initialSessionID: string,
  options?: {
    sessionParents?: Record<string, string>
    sessionTimes?: Record<string, { idle?: number; viewed?: number }>
    viewFailures?: number
  },
) {
  const temporary = await tmpdir()
  const events = createEventStream()
  const views: string[] = []
  const viewWatermarks: number[] = []
  const sessionTimes = Object.fromEntries(
    Object.entries(options?.sessionTimes ?? {}).map(([sessionID, time]) => [sessionID, { ...time }]),
  )
  const calls = createFetch(async (url, request) => {
    if (url.pathname === "/api/location") {
      return json({
        directory,
        project: { id: "project", directory, canonical: directory },
      })
    }
    if (url.pathname === "/api/session" && url.searchParams.has("parentID")) {
      const parentID = url.searchParams.get("parentID")
      const children = Object.entries(options?.sessionParents ?? {})
        .filter(([, parent]) => parent === parentID)
        .map(([sessionID]) => sessionInfo(sessionID))
      return json({ data: children, cursor: {} })
    }
    const viewed = url.pathname.match(/^\/api\/session\/([^/]+)\/view$/)?.[1]
    if (viewed && request.method === "POST") {
      views.push(viewed)
      const payload = (await request.json()) as { idle: number }
      viewWatermarks.push(payload.idle)
      if (views.length <= (options?.viewFailures ?? 0)) return new Response(null, { status: 503 })
      const time = (sessionTimes[viewed] ??= {})
      time.viewed = Math.min(payload.idle, time.idle ?? payload.idle)
      return new Response(null, { status: 204 })
    }
    const sessionID = url.pathname.match(/^\/api\/session\/([^/]+)$/)?.[1]
    if (!sessionID) return undefined
    return json({ data: sessionInfo(sessionID) })
  }, events)

  function sessionInfo(sessionID: string) {
    return {
      id: sessionID,
      parentID: options?.sessionParents?.[sessionID],
      title: `Title ${sessionID}`,
      projectID: "project",
      location: { directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, updated: 0, ...sessionTimes[sessionID] },
    }
  }

  let state!: ReturnType<typeof useSessionState>
  let route!: ReturnType<typeof useRoute>
  let data!: ReturnType<typeof useData>
  let client!: ReturnType<typeof useClient>

  function Probe() {
    state = useSessionState()
    route = useRoute()
    data = useData()
    client = useClient()
    return <box />
  }

  const app = await testRender(
    () => (
      <TestTuiContexts paths={{ state: temporary.path }}>
        <TuiAppProvider value={{ name: "test", version: "test", channel: "test" }}>
          <StorageProvider>
            <ConfigProvider config={createTuiResolvedConfig()}>
              <RouteProvider initialRoute={{ type: "session", sessionID: initialSessionID }}>
                <ClientProvider api={createApi(calls.fetch)}>
                  <DataProvider directory={directory}>
                    <LocationProvider>
                      <SessionStateProvider>
                        <Probe />
                      </SessionStateProvider>
                    </LocationProvider>
                  </DataProvider>
                </ClientProvider>
              </RouteProvider>
            </ConfigProvider>
          </StorageProvider>
        </TuiAppProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 24 },
  )

  return {
    app,
    get state() {
      return state
    },
    get route() {
      return route
    },
    get data() {
      return data
    },
    get client() {
      return client
    },
    views,
    viewWatermarks,
    emit(event: OpenCodeEvent) {
      events.emit({ ...event, location: { directory } })
    },
    async [Symbol.asyncDispose]() {
      app.renderer.destroy()
      await temporary[Symbol.asyncDispose]()
    },
  }
}

test("keeps scroll anchors independent for parent and subagent sessions and clears them on delete", async () => {
  await using ctx = await renderSessionState("ses_parent", {
    sessionParents: { ses_child: "ses_parent" },
  })
  await ctx.data.session.sync("ses_parent", { children: true })
  const parentAnchor = { target: { type: "part" as const, ref: { messageID: "msg_1", partID: "message" } }, screenY: 4 }
  const childAnchor = { target: { type: "part" as const, ref: { messageID: "msg_2", partID: "message" } }, screenY: 9 }

  ctx.state.setScrollAnchor("ses_parent", parentAnchor)
  ctx.state.setScrollAnchor("ses_child", childAnchor)
  ctx.state.setGroupExpanded("ses_parent", "grp_1", true)

  expect(ctx.state.scrollAnchor("ses_parent")).toEqual(parentAnchor)
  expect(ctx.state.scrollAnchor("ses_child")).toEqual(childAnchor)
  expect(ctx.state.groupExpanded("ses_parent", "grp_1")).toBe(true)

  ctx.emit({
    id: "evt_del",
    created: 1,
    durable: { aggregateID: "ses_parent", seq: 1, version: 2 },
    type: "session.deleted",
    data: { sessionID: "ses_parent" },
  })
  await until(() => ctx.route.data.type === "home")
  expect(ctx.state.scrollAnchor("ses_parent")).toBeUndefined()
  expect(ctx.state.scrollAnchor("ses_child")).toBeUndefined()
  expect(ctx.state.groupExpanded("ses_parent", "grp_1")).toBeUndefined()
})

test("acknowledges viewed unread sessions only while focused and retries failures", async () => {
  await using ctx = await renderSessionState("ses_unread", {
    sessionTimes: { ses_unread: { idle: 500 } },
    viewFailures: 1,
  })
  await ctx.data.session.sync("ses_unread")
  await ctx.app.renderOnce()
  expect(ctx.views).toEqual([])

  ctx.app.renderer.emit("focus")
  await until(() => ctx.views.length === 2)
  expect(ctx.views).toEqual(["ses_unread", "ses_unread"])
  expect(ctx.viewWatermarks).toEqual([500, 500])
})

test("reports permission and question attention across a session family", async () => {
  await using ctx = await renderSessionState("ses_root", {
    sessionParents: { ses_sub: "ses_root" },
  })
  await until(() => ctx.client.connection.status() === "connected")
  await ctx.data.session.sync("ses_root", { children: true })
  expect(ctx.state.status("ses_root").attention).toBe(false)

  ctx.emit({
    id: "evt_form",
    created: 1,
    type: "form.created",
    data: {
      form: {
        id: "frm_1",
        sessionID: "ses_sub",
        title: "Need input",
        fields: [{ key: "target", type: "string", title: "Target" }],
      },
    },
  })
  await until(() => ctx.state.status("ses_root").attention === "question")

  ctx.emit({
    id: "evt_perm",
    created: 2,
    type: "permission.asked",
    data: {
      id: "per_1",
      sessionID: "ses_sub",
      action: "shell",
      resources: ["rm -rf"],
    },
  })
  await until(() => ctx.state.status("ses_root").attention === "permission")
})
