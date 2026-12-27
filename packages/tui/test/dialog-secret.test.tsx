/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { DialogSecretRequest, DialogSecrets, type SecretMetadata, type SecretRequestPayload } from "../src/component/dialog-secret"
import { ConfigProvider } from "../src/config"
import { ClientProvider } from "../src/context/client"
import { Keymap } from "../src/context/keymap"
import { ThemeProvider } from "../src/context/theme"
import { DialogProvider } from "../src/ui/dialog"
import { ToastProvider } from "../src/ui/toast"
import { emptyThemeSource, tmpdir } from "./fixture/fixture"
import { TestTuiContexts } from "./fixture/tui-environment"
import { createTuiResolvedConfig } from "./fixture/tui-runtime"

function makeClientApi(
  calls: Array<{ rpcID: string; method: string; input: unknown }>,
  listOutput: SecretMetadata[] = [],
) {
  return {
    rpc: {
      call: async (req: { rpcID: string; method: string; input: unknown }) => {
        calls.push(req)
        if (req.method === "secret.list") return { output: listOutput }
        return { output: { ok: true } }
      },
    },
    event: {
      subscribe: async () => new ReadableStream(),
    },
  } as never
}

async function renderSecretRequest(request: SecretRequestPayload) {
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
                    <DialogSecretRequest request={request} onDone={() => (done = true)} />
                  </DialogProvider>
                </ClientProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 72, height: 22, kittyKeyboard: true },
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

test("DialogSecretRequest masks input, supports peek and scope cycling, and submits via secret.reply", async () => {
  const ctx = await renderSecretRequest({
    id: "sec_1",
    sessionID: "ses_1",
    name: "STRIPE_API_KEY",
    kind: "secret",
    reason: "Run billing integration tests",
    suggestedScope: "session",
    harness: "antigravity",
  })
  try {
    await ctx.app.renderOnce()
    const initial = ctx.app.captureCharFrame()
    expect(initial).toContain("Secret › STRIPE_API_KEY")
    expect(initial).toContain("antigravity · Run billing integration tests")
    expect(initial).toContain("scope tab")
    expect(initial).toContain("peek ctrl+r")
    expect(initial).toContain("save enter")
    expect(initial).not.toContain("Blind vault")

    await ctx.app.mockInput.typeText("sk_live_123")
    await ctx.app.renderOnce()
    const masked = ctx.app.captureCharFrame()
    expect(masked).not.toContain("sk_live_123")
    expect(masked).toContain("•••••••••••")

    ctx.app.mockInput.pressKey("r", { ctrl: true })
    await ctx.app.renderOnce()
    const revealed = ctx.app.captureCharFrame()
    expect(revealed).toContain("sk_live_123")
    expect(revealed).toContain("hide ctrl+r")

    ctx.app.mockInput.pressTab()
    await ctx.app.renderOnce()
    ctx.app.mockInput.pressEnter()
    await ctx.app.renderOnce()

    expect(ctx.calls).toEqual([
      {
        rpcID: "mi.host",
        method: "secret.reply",
        input: { id: "sec_1", reply: { action: "submit", value: "sk_live_123", scope: "once" } },
      },
    ])
    expect(ctx.isDone()).toBe(true)
  } finally {
    await ctx.cleanup()
  }
})

test("DialogSecretRequest login collects username and masked password", async () => {
  const ctx = await renderSecretRequest({
    id: "sec_2",
    sessionID: "ses_1",
    name: "STAGING_DB",
    kind: "login",
    reason: "Connect to staging database",
    suggestedScope: "10m",
  })
  try {
    await ctx.app.renderOnce()
    const initial = ctx.app.captureCharFrame()
    expect(initial).toContain("Login › STAGING_DB")
    expect(initial).toContain("Username")
    expect(initial).toContain("Password")
    // On Username field, Tab switches fields rather than scope.
    expect(initial).toContain("next field tab")
    expect(initial).not.toContain("scope tab")

    await ctx.app.mockInput.typeText("deploy")
    ctx.app.mockInput.pressTab()
    await ctx.app.renderOnce()
    // On Password field, Tab cycles scope.
    const onPassword = ctx.app.captureCharFrame()
    expect(onPassword).toContain("scope tab")
    expect(onPassword).toContain("save enter")

    await ctx.app.mockInput.typeText("s3cr3t")
    await ctx.app.renderOnce()

    const typed = ctx.app.captureCharFrame()
    expect(typed).toContain("deploy")
    expect(typed).not.toContain("s3cr3t")
    expect(typed).toContain("••••••")

    ctx.app.mockInput.pressEnter()
    await ctx.app.renderOnce()

    expect(ctx.calls).toEqual([
      {
        rpcID: "mi.host",
        method: "secret.reply",
        input: { id: "sec_2", reply: { action: "submit", username: "deploy", value: "s3cr3t", scope: "10m" } },
      },
    ])
    expect(ctx.isDone()).toBe(true)
  } finally {
    await ctx.cleanup()
  }
})

test("DialogSecretRequest cancels on Escape", async () => {
  const ctx = await renderSecretRequest({
    id: "sec_3",
    sessionID: "ses_1",
    name: "API_TOKEN",
    kind: "secret",
    reason: "Verify auth",
    suggestedScope: "session",
  })
  try {
    await ctx.app.renderOnce()
    ctx.app.mockInput.pressEscape()
    await ctx.app.renderOnce()

    expect(ctx.calls).toEqual([
      {
        rpcID: "mi.host",
        method: "secret.reply",
        input: { id: "sec_3", reply: { action: "cancel" } },
      },
    ])
    expect(ctx.isDone()).toBe(true)
  } finally {
    await ctx.cleanup()
  }
})

test("DialogSecrets lists session secrets and shows footer actions", async () => {
  const calls: Array<{ rpcID: string; method: string; input: unknown }> = []
  const temporary = await tmpdir()
  const app = await testRender(
    () => (
      <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <ClientProvider
                  api={makeClientApi(calls, [
                    { name: "OPENAI_KEY", kind: "secret", scope: "session", createdAt: Date.now(), hasUsername: false },
                  ])}
                >
                  <DialogProvider>
                    <DialogSecrets sessionID="ses_1" />
                  </DialogProvider>
                </ClientProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 72, height: 18, kittyKeyboard: true },
  )
  try {
    await app.renderOnce()
    await Bun.sleep(20)
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Secrets")
    expect(frame).toContain("OPENAI_KEY")
    expect(frame).toContain("delete d")
    expect(frame).toContain("add a")

    // Add first secret with non-default scope ("once").
    app.mockInput.pressKey("a")
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("next field tab")
    await app.mockInput.typeText("FIRST_KEY")
    app.mockInput.pressTab()
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("scope tab")
    await app.mockInput.typeText("val1")
    app.mockInput.pressTab() // cycles scope session -> once
    await app.renderOnce()
    app.mockInput.pressEnter()
    await app.renderOnce()
    await Bun.sleep(20)
    await app.renderOnce()

    // Reopen Add (`a`) and save without changing scope -> must default back to "session".
    app.mockInput.pressKey("a")
    await app.renderOnce()
    await app.mockInput.typeText("SECOND_KEY")
    app.mockInput.pressTab()
    await app.renderOnce()
    await app.mockInput.typeText("val2")
    app.mockInput.pressEnter()
    await app.renderOnce()
    await Bun.sleep(20)

    const sets = calls.filter((c) => c.method === "secret.set").map((c) => c.input)
    expect(sets).toEqual([
      { session: "ses_1", name: "FIRST_KEY", value: "val1", scope: "once" },
      { session: "ses_1", name: "SECOND_KEY", value: "val2", scope: "session" },
    ])
  } finally {
    app.renderer.destroy()
    await temporary[Symbol.asyncDispose]()
  }
})
