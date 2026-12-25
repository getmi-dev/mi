/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { test } from "bun:test"
import { onMount } from "solid-js"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { DialogExportOptions } from "../../src/ui/dialog-export-options"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

test("arrow keys move selection through the export options", async () => {
  await using temporary = await tmpdir()
  const app = await testRender(
    () => (
      <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <DialogProvider>
                  {(() => {
                    const dialog = useDialog()
                    onMount(() => dialog.replace(() => <DialogExportOptions defaultThinking={true} />))
                    return null
                  })()}
                </DialogProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 24, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Format") && frame.includes("Tools") && frame.includes("‹ markdown ›"))
    app.mockInput.pressArrow("down")
    await app.waitForFrame((frame) => frame.includes("‹ project ›"))
    app.mockInput.pressArrow("down")
    await app.waitForFrame((frame) => frame.includes("‹ include ›"))
    app.mockInput.pressArrow("up")
    await app.waitForFrame((frame) => frame.includes("‹ project ›"))
  } finally {
    app.renderer.destroy()
  }
})
