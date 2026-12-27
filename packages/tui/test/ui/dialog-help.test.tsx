/** @jsxImportSource @opentui/solid */
import * as Open from "@opencode/util/open"
import { testRender } from "@opentui/solid"
import { expect, spyOn, test } from "bun:test"
import { onMount } from "solid-js"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { DialogHelp } from "../../src/ui/dialog-help"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const REGISTERED_COMMANDS = [
  "command.palette.show",
  "session.new",
  "session.list",
  "model.list",
  "mode.cycle",
  "effort.cycle",
  "sidebar.toggle",
  "prompt.editor",
  "prompt.queue",
  "session.interrupt",
] as const

async function renderHelp(keybinds?: Record<string, string | false>) {
  const temporary = await tmpdir()
  let dialogApi: ReturnType<typeof useDialog> | undefined

  function Harness() {
    const dialog = useDialog()
    dialogApi = dialog
    Keymap.createLayer(() => ({
      commands: REGISTERED_COMMANDS.map((id) => ({ id, run() {} })),
    }))
    onMount(() => {
      dialog.replace(() => <DialogHelp />)
    })
    return <box />
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig(keybinds ? { keybinds } : undefined)}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <DialogProvider>
                  <Harness />
                </DialogProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 32 },
  )

  return {
    app,
    get dialog() {
      if (!dialogApi) throw new Error("Dialog context missing")
      return dialogApi
    },
    async cleanup() {
      app.renderer.destroy()
      await temporary[Symbol.asyncDispose]()
    },
  }
}

test("renders dynamic shortcuts, prompt prefixes, and docs link", async () => {
  const ctx = await renderHelp({
    leader: "ctrl+space",
    "model.list": "f3",
    "sidebar.toggle": "none",
  })
  try {
    ctx.app.renderer.start()
    await ctx.app.waitForFrame((frame) => frame.includes("https://getmi.dev") && frame.includes("Prompt prefixes"))
    const frame = ctx.app.captureCharFrame()

    expect(frame).toContain("Shortcuts")
    expect(frame).toContain("ctrl+p")
    expect(frame).toContain("ctrl+space n")
    expect(frame).toContain("f3")
    expect(frame).toContain("alt+enter")
    expect(frame).not.toContain("Toggle status bar")

    expect(frame).toContain("Prompt prefixes")
    expect(frame).toContain("Slash commands & skills")
    expect(frame).toContain("Mention file, subagent, or skill")
    expect(frame).toContain("Run shell command ($SHELL -c)")

    expect(frame).toContain("Docs")
    expect(frame).toContain("https://getmi.dev")
    expect(frame).toContain("open docs d")
    expect(frame).toContain("close enter")
  } finally {
    await ctx.cleanup()
  }
})

test("opens docs with d and closes with enter", async () => {
  using urlSpy = spyOn(Open, "openUrl").mockResolvedValue(undefined as never)
  const ctx = await renderHelp()
  try {
    ctx.app.renderer.start()
    await ctx.app.waitForFrame((frame) => frame.includes("https://getmi.dev"))

    ctx.app.mockInput.pressKey("d")
    await Bun.sleep(10)
    expect(urlSpy.mock.calls).toEqual([["https://getmi.dev"]])
    expect(ctx.dialog.stack).toHaveLength(1)

    ctx.app.mockInput.pressEnter()
    await ctx.app.waitForFrame((frame) => !frame.includes("Prompt prefixes"))
    expect(ctx.dialog.stack).toHaveLength(0)
  } finally {
    await ctx.cleanup()
  }
})
