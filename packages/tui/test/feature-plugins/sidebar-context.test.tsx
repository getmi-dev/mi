/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { SidebarContext } from "../../src/feature-plugins/sidebar/context"

function context(options?: { cost?: number; tokens?: number }) {
  const color = RGBA.fromInts(200, 200, 200)
  return {
    theme: { text: { base: color, muted: color } },
    data: {
      session: {
        get: () => ({ location: { directory: "/workspace" } }),
        cost: () => options?.cost ?? 0,
        message: {
          list: () =>
            options?.tokens
              ? [
                  {
                    id: "message",
                    type: "assistant",
                    model: { providerID: "provider", id: "model" },
                    tokens: {
                      input: options.tokens,
                      output: 0,
                      reasoning: 0,
                      cache: { read: 0, write: 0 },
                    },
                  },
                ]
              : [],
        },
      },
      location: {
        model: { list: () => [] },
      },
    },
  } as unknown as Context
}

test("sidebar omits context before usage is available", async () => {
  const app = await testRender(() => <SidebarContext context={context()} sessionID="session" />, {
    width: 42,
    height: 8,
  })

  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("CONTEXT")
    expect(app.captureCharFrame()).not.toContain("Not measured")
  } finally {
    app.renderer.destroy()
  }
})

test("sidebar shows available context usage", async () => {
  const app = await testRender(() => <SidebarContext context={context({ tokens: 1234 })} sessionID="session" />, {
    width: 26,
    height: 8,
  })

  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("CONTEXT")
    expect(app.captureCharFrame()).toContain("1.2K")
  } finally {
    app.renderer.destroy()
  }
})

test("sidebar shows compact context meter bar and cost when model limit is known", async () => {
  const color = RGBA.fromInts(200, 200, 200)
  const ctx = {
    theme: {
      text: { base: color, muted: color },
      border: { base: color },
      hue: { accent: { 200: color } },
    },
    data: {
      session: {
        get: () => ({ location: { directory: "/workspace" } }),
        cost: () => 0.14,
        message: {
          list: () => [
            {
              id: "message",
              type: "assistant",
              model: { providerID: "provider", id: "model" },
              tokens: {
                input: 18420,
                output: 0,
                reasoning: 0,
                cache: { read: 0, write: 0 },
              },
            },
          ],
        },
      },
      location: {
        model: { list: () => [{ providerID: "provider", id: "model", limit: { context: 200000 } }] },
      },
    },
  } as unknown as Context

  const app = await testRender(() => <SidebarContext context={ctx} sessionID="session" />, {
    width: 26,
    height: 4,
  })

  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("CONTEXT")
    expect(frame).toContain("9%")
    expect(frame).toContain("18.4K tokens")
    expect(frame).toContain("$0.14")
    expect(frame).toContain("━")
    expect(frame).toContain("─")
  } finally {
    app.renderer.destroy()
  }
})
