/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { DialogSudoRequest, type SudoRequestPayload } from "../src/component/dialog-sudo"
import { ConfigProvider } from "../src/config"
import { ClientProvider } from "../src/context/client"
import { Keymap } from "../src/context/keymap"
import { ThemeProvider } from "../src/context/theme"
import { DialogProvider } from "../src/ui/dialog"
import { ToastProvider } from "../src/ui/toast"
import { emptyThemeSource, tmpdir } from "./fixture/fixture"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

function makeClientApi(calls: Array<{ rpcID: string; method: string; input: unknown }>) {
  return {
    rpc: {
      call: async (req: { rpcID: string; method: string; input: unknown }) => {
        calls.push(req)
        return { output: { ok: true } }
      },
    },
    event: {
      subscribe: async () => new ReadableStream(),
    },
  } as never
}

async function renderSudoDialog(request: SudoRequestPayload) {
  const calls: Array<{ rpcID: string; method: string; input: unknown }> = []
  let done = false
  const temporary = await tmpdir()
  const app = await testRender(
    () => (
      <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <ClientProvider api={makeClientApi(calls)}>
                  <DialogProvider>
                    <DialogSudoRequest request={request} onDone={() => (done = true)} />
                  </DialogProvider>
                </ClientProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 22, kittyKeyboard: true },
  )
  return {
    app,
    calls,
    isDone: () => done,
    async cleanup() {
      app.renderer.destroy()
      await temporary[Symbol.asyncDispose]()
    },
  }
}

test("DialogSudoRequest masks typed password and submits it via sudo.reply", async () => {
  const ctx = await renderSudoDialog({
    id: "sud_1",
    sessionID: "ses_1",
    source: "tool",
    command: "systemctl restart nginx",
    reason: "Apply updated reverse proxy config",
    cwd: "/srv/app",
    harness: "claude",
    authenticated: false,
  })
  try {
    await ctx.app.renderOnce()
    const initial = ctx.app.captureCharFrame()
    expect(initial).toContain("Sudo password required")
    expect(initial).toContain("$ sudo systemctl restart nginx")
    expect(initial).toContain("Apply updated reverse proxy config")

    await ctx.app.mockInput.typeText("hunter2")
    await ctx.app.renderOnce()
    const typed = ctx.app.captureCharFrame()
    expect(typed).not.toContain("hunter2")
    expect(typed).toContain("•••••••")

    ctx.app.mockInput.pressEnter()
    await ctx.app.renderOnce()

    expect(ctx.calls).toEqual([
      {
        rpcID: "mi.host",
        method: "sudo.reply",
        input: { id: "sud_1", reply: { action: "approve", password: "hunter2" } },
      },
    ])
    expect(ctx.isDone()).toBe(true)
  } finally {
    await ctx.cleanup()
  }
})

test("DialogSudoRequest approves immediately on Enter when sudo ticket is already active", async () => {
  const ctx = await renderSudoDialog({
    id: "sud_2",
    sessionID: "ses_1",
    source: "tool",
    command: "apt-get update",
    cwd: "/srv/app",
    harness: "codex",
    authenticated: true,
  })
  try {
    await ctx.app.renderOnce()
    const frame = ctx.app.captureCharFrame()
    expect(frame).toContain("Confirm sudo command")
    expect(frame).toContain("Sudo ticket is active")
    expect(frame).toContain("$ sudo apt-get update")

    ctx.app.mockInput.pressEnter()
    await ctx.app.renderOnce()

    expect(ctx.calls).toEqual([
      {
        rpcID: "mi.host",
        method: "sudo.reply",
        input: { id: "sud_2", reply: { action: "approve" } },
      },
    ])
    expect(ctx.isDone()).toBe(true)
  } finally {
    await ctx.cleanup()
  }
})

test("DialogSudoRequest sends cancel reply on Escape", async () => {
  const ctx = await renderSudoDialog({
    id: "sud_3",
    sessionID: "ses_1",
    source: "askpass",
    command: "sudo id",
    authenticated: false,
  })
  try {
    await ctx.app.renderOnce()
    ctx.app.mockInput.pressEscape()
    await ctx.app.renderOnce()

    expect(ctx.calls).toEqual([
      {
        rpcID: "mi.host",
        method: "sudo.reply",
        input: { id: "sud_3", reply: { action: "cancel" } },
      },
    ])
    expect(ctx.isDone()).toBe(true)
  } finally {
    await ctx.cleanup()
  }
})
