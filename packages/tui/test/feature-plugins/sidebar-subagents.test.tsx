/** @jsxImportSource @opentui/solid */
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { expect, test } from "bun:test"
import { SidebarSubagents } from "../../src/feature-plugins/sidebar/subagents"

test("sidebar SUBAGENTS shows stopped instead of done for interrupted subagents", async () => {
  const color = RGBA.fromInts(200, 200, 200)
  const parent = {
    id: "ses_parent",
    title: "Parent",
    projectID: "proj_1",
    location: { directory: "/workspace" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  }
  const sessions = [
    parent,
    { ...parent, id: "ses_live", parentID: parent.id, agent: "worker-live", title: "Live" },
    { ...parent, id: "ses_stopped", parentID: parent.id, agent: "worker-stopped", title: "Stopped", outcome: "interrupted" },
    { ...parent, id: "ses_done", parentID: parent.id, agent: "worker-done", title: "Done", outcome: "completed" },
  ]
  const context = {
    theme: {
      text: {
        base: color,
        muted: color,
        feedback: { success: { base: color }, warning: { base: color } },
      },
      hue: { accent: { 200: color } },
      background: { raised: { high: color } },
    },
    data: {
      session: {
        list: () => sessions,
        status: (id: string) => (id === "ses_live" ? "running" : "idle"),
      },
    },
  } as unknown as Context

  const app = await testRender(
    () => (
      <box width={36} flexDirection="column">
        <SidebarSubagents context={context} sessionID={parent.id} onOpen={() => {}} />
      </box>
    ),
    { width: 36, height: 10 },
  )
  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("SUBAGENTS")
    expect(frame).toMatch(/worker-live\s+live/)
    expect(frame).toMatch(/worker-stopped\s+stopped/)
    expect(frame).toMatch(/worker-done\s+done/)
  } finally {
    app.renderer.destroy()
  }
})
