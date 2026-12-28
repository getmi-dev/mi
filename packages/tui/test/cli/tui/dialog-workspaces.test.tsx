/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { onMount } from "solid-js"
import { DialogWorkspaces, type WorktreeCleanup, type WorktreeItem } from "../../../src/component/dialog-workspaces"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider } from "../../../src/context/client"
import { DataProvider } from "../../../src/context/data"
import { Keymap } from "../../../src/context/keymap"
import { LocationProvider } from "../../../src/context/location"
import { RouteProvider, useRoute } from "../../../src/context/route"
import { ThemeProvider } from "../../../src/context/theme"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { ToastProvider, useToast } from "../../../src/ui/toast"
import { SessionLocationMissing } from "../../../src/routes/session/location-missing"
import { emptyThemeSource } from "../../fixture/fixture"
import { createApi, createEventStream, createFetch, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

const main = "/tmp/opencode/main"
const wtClean = "/tmp/opencode/trees/clean"
const wtDirty = "/tmp/opencode/trees/dirty"
const wtMerged = "/tmp/opencode/trees/merged"

test("lists tracked/linked worktrees with status badges and omits create/move actions", async () => {
  const fixture = await renderWorktrees({
    worktrees: [
      { directory: wtClean, repo: main, branch: "mi/clean", managed: true, dirty: false, unpushed: false, merged: false, busy: false },
      { directory: wtDirty, repo: main, branch: "mi/dirty", managed: true, dirty: true, unpushed: true, merged: false, busy: true },
      { directory: wtMerged, repo: main, branch: "mi/merged", managed: true, dirty: false, unpushed: false, merged: true, busy: false },
    ],
  })
  try {
    const frame = await fixture.app.waitForFrame((f) => f.includes("mi/clean") && f.includes("mi/dirty") && f.includes("mi/merged"))
    expect(frame).toContain("clean")
    expect(frame).toContain("active · dirty · unpushed")
    expect(frame).toContain("merged")
    expect(frame).toContain("delete ctrl+d")
    expect(frame).toContain("refresh ctrl+r")
    expect(frame).not.toContain("new ctrl+a")
    expect(frame).not.toContain("move ctrl+g")

    // Pressing Enter on a worktree row does not switch or navigate away.
    fixture.app.mockInput.pressEnter()
    await fixture.app.renderOnce()
    expect(fixture.route.data).toEqual({ type: "session", sessionID: "ses_1" })
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("double ctrl+d deletes a clean worktree and dirty worktree prompts file changes before force delete", async () => {
  const fixture = await renderWorktrees({
    worktrees: [
      { directory: wtClean, repo: main, branch: "mi/clean", managed: true, dirty: false, unpushed: false, merged: false, busy: false },
      { directory: wtDirty, repo: main, branch: "mi/dirty", managed: true, dirty: true, unpushed: false, merged: false, busy: false },
    ],
    dirtyDirectories: new Set([wtDirty]),
  })
  try {
    await fixture.app.waitForFrame((f) => f.includes("mi/clean") && f.includes("mi/dirty"))
    await fixture.app.waitFor(() => fixture.app.renderer.currentFocusedEditor instanceof InputRenderable)

    // Delete clean worktree via ctrl+d twice.
    await fixture.app.mockInput.typeText("clean")
    await fixture.app.waitForFrame((f) => f.includes("mi/clean") && !f.includes("mi/dirty"))
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    await fixture.app.waitForFrame((f) => f.includes("again to confirm"))
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    await fixture.app.waitFor(() => fixture.removals.length === 1)
    expect(fixture.removals[0]).toEqual({ projectID: "proj_test", directory: wtClean, force: false })

    // Clear filter and delete dirty worktree -> shows file-changes confirmation before force delete.
    fixture.app.mockInput.pressKey("c", { ctrl: true })
    await fixture.app.waitForFrame((f) => f.includes("mi/dirty"))
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    await fixture.app.waitForFrame((f) => f.includes("again to confirm"))
    fixture.app.mockInput.pressKey("d", { ctrl: true })
    const changesFrame = await fixture.app.waitForFrame((f) => f.includes("Delete worktree?") && f.includes("wip.ts"))
    expect(changesFrame).toContain("wip.ts")
    fixture.app.mockInput.pressKey("d")
    await fixture.app.waitFor(() => fixture.removals.length === 3)
    expect(fixture.removals[1]).toEqual({ projectID: "proj_test", directory: wtDirty, force: false })
    expect(fixture.removals[2]).toEqual({ projectID: "proj_test", directory: wtDirty, force: true })
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("bulk Clean up row previews and applies manual cleanup, and ctrl+r refreshes", async () => {
  const fixture = await renderWorktrees({
    worktrees: [
      { directory: wtMerged, repo: main, branch: "mi/merged", managed: true, dirty: false, unpushed: false, merged: true, busy: false },
    ],
    manualCleanup: {
      remove: [{ directory: wtMerged, branch: "mi/merged", reason: "merged", deleteBranch: true }],
      kept: [{ directory: wtDirty, reason: "dirty" }],
      removed: [],
      failed: [],
    },
  })
  try {
    const frame = await fixture.app.waitForFrame((f) => f.includes("Clean up 1 worktree"))
    expect(frame).toContain("mi/merged")

    // Refresh via ctrl+r.
    fixture.app.mockInput.pressKey("r", { ctrl: true })
    await fixture.app.waitFor(() => fixture.refreshes.length === 1)
    expect(fixture.refreshes).toEqual([{ projectID: "proj_test" }])

    // Select Clean up row and confirm.
    await fixture.app.waitFor(() => fixture.app.renderer.currentFocusedEditor instanceof InputRenderable)
    await fixture.app.mockInput.typeText("Clean up")
    await fixture.app.waitForFrame((f) => f.includes("Clean up 1 worktree") && !f.includes("mi/merged"))
    fixture.app.mockInput.pressEnter()
    const confirmFrame = await fixture.app.waitForFrame((f) => f.includes("Remove 1 worktree?") && f.includes("Kept:"))
    expect(confirmFrame).toContain("uncommitted changes")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitFor(() =>
      fixture.cleanups.some((item) => item.apply === true && item.manual === true),
    )
    expect(fixture.toast.currentToast?.message).toBe("Removed 1 worktree")
  } finally {
    fixture.app.renderer.destroy()
  }
})

test("SessionLocationMissing returns home without worktree creation or session move", async () => {
  const fixture = await renderWorktrees({ worktrees: [], showMissingLocation: true })
  try {
    const frame = await fixture.app.waitForFrame((f) => f.includes("Session location unavailable"))
    expect(frame).toContain("Return home")
    fixture.app.mockInput.pressEnter()
    await fixture.app.waitFor(() => fixture.route.data.type === "home")
    expect(fixture.route.data).toEqual({ type: "home" })
  } finally {
    fixture.app.renderer.destroy()
  }
})

async function renderWorktrees(input: {
  worktrees: WorktreeItem[]
  dirtyDirectories?: Set<string>
  manualCleanup?: WorktreeCleanup
  showMissingLocation?: boolean
}) {
  let items = [...input.worktrees]
  const removals: Array<{ projectID?: string; directory?: string; force?: boolean }> = []
  const refreshes: unknown[] = []
  const cleanups: Array<{ apply?: boolean; manual?: boolean }> = []

  const calls = createFetch(async (url, request) => {
    if (url.pathname === "/api/location") {
      return json({ directory: main, project: { id: "proj_test", directory: main, canonical: main } })
    }
    if (url.pathname === "/api/rpc/mi.worktree/list") {
      return json({ output: items })
    }
    if (url.pathname === "/api/rpc/mi.worktree/cleanup") {
      const payload = (await request.json()) as { input?: { apply?: boolean; manual?: boolean } }
      const args = payload.input ?? {}
      cleanups.push(args)
      if (args.manual && !args.apply && input.manualCleanup) {
        return json({ output: input.manualCleanup })
      }
      if (args.manual && args.apply && input.manualCleanup) {
        const removed = input.manualCleanup.remove.map((item) => item.directory)
        items = items.filter((item) => !removed.includes(item.directory))
        return json({ output: { ...input.manualCleanup, removed } })
      }
      return json({ output: { remove: [], kept: [], removed: [], failed: [] } })
    }
    if (url.pathname === "/api/worktree" && request.method === "DELETE") {
      const body = (await request.json()) as { projectID?: string; directory?: string; force?: boolean }
      removals.push(body)
      if (!body.force && body.directory && input.dirtyDirectories?.has(body.directory)) {
        return json(
          { name: "WorktreeError", data: { message: "contains modified or untracked files", forceRequired: true } },
          { status: 400 },
        )
      }
      items = items.filter((item) => item.directory !== body.directory)
      return new Response(null, { status: 204 })
    }
    if (url.pathname === "/api/worktree/refresh") {
      refreshes.push(await request.json())
      return new Response(null, { status: 204 })
    }
    if (url.pathname === "/api/vcs/status") {
      return json({
        location: { directory: wtDirty },
        data: [{ file: "wip.ts", additions: 3, deletions: 1, status: "modified" }],
      })
    }
    return undefined
  }, createEventStream())

  let route!: ReturnType<typeof useRoute>
  let toast!: ReturnType<typeof useToast>

  function Probe() {
    route = useRoute()
    toast = useToast()
    const dialog = useDialog()
    onMount(() => {
      if (!input.showMissingLocation) dialog.replace(() => <DialogWorkspaces projectID="proj_test" />)
    })
    return input.showMissingLocation ? (
      <SessionLocationMissing directory="/tmp/opencode/deleted" projectID="proj_test" sessionID="ses_1" />
    ) : null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts cwd={main}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ToastProvider>
              <RouteProvider initialRoute={{ type: "session", sessionID: "ses_1" }}>
                <ClientProvider api={createApi(calls.fetch)}>
                  <DataProvider directory={main}>
                    <LocationProvider>
                      <ThemeProvider mode="dark" source={emptyThemeSource}>
                        <DialogProvider>
                          <Probe />
                        </DialogProvider>
                      </ThemeProvider>
                    </LocationProvider>
                  </DataProvider>
                </ClientProvider>
              </RouteProvider>
            </ToastProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 30, kittyKeyboard: true, targetFps: 60 },
  )
  app.renderer.start()
  await app.waitFor(() => route !== undefined)

  return { app, route, toast, removals, refreshes, cleanups }
}
