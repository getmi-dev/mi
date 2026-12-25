/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { onMount } from "solid-js"
import { DialogStats } from "../../src/component/dialog-stats"
import { ConfigProvider } from "../../src/config"
import { ClientProvider } from "../../src/context/client"
import { DataProvider } from "../../src/context/data"
import { Keymap } from "../../src/context/keymap"
import { LocationProvider } from "../../src/context/location"
import { RouteProvider } from "../../src/context/route"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { createApi, createEventStream, createFetch } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

test("/stats shows tabbed host stats, switches sections, period and project, and copies the Markdown", async () => {
  await using temporary = await tmpdir()
  const asked: Array<{ period?: string; project?: boolean }> = []
  const copied: string[] = []
  const api = createApi(
    createFetch(async (url, request) => {
      if (url.pathname !== "/api/rpc/mi.host/stats") return undefined
      const { input } = (await request.json()) as { input: { period: string; project: boolean } }
      asked.push(input)
      const scope = `${input.period}${input.project ? " here" : ""}`
      return Response.json({
        output: {
          text: `Mi stats: ${scope}\n\nUSAGE AND SPEND`,
          markdown: `# Mi stats: ${scope}`,
          tabs: {
            overview: `Mi stats: ${scope}\n\nUSAGE AND SPEND`,
            tools: `Mi stats: ${scope}\n\nTOOL USAGE\n\nSKILLS`,
            agents: `Mi stats: ${scope}\n\nPRIMARY AGENTS & MODES`,
            quality: `Mi stats: ${scope}\n\nOUTPUT QUALITY`,
          },
        },
      })
    }, createEventStream()).fetch,
  )

  function OpenDialog() {
    const dialog = useDialog()
    onMount(() => dialog.replace(() => <DialogStats />))
    return null
  }

  const app = await testRender(
    () => (
      <TestTuiContexts
        directory={temporary.path}
        paths={{ state: temporary.path }}
        clipboard={{ read: async () => undefined, write: async (text) => void copied.push(text) }}
      >
        <ConfigProvider config={createTuiResolvedConfig()}>
          <RouteProvider initialRoute={{ type: "home" }}>
            <ClientProvider api={api}>
              <DataProvider directory={temporary.path}>
                <LocationProvider>
                  <ThemeProvider mode="dark" source={emptyThemeSource}>
                    <Keymap.Provider>
                      <ToastProvider>
                        <DialogProvider>
                          <OpenDialog />
                        </DialogProvider>
                      </ToastProvider>
                    </Keymap.Provider>
                  </ThemeProvider>
                </LocationProvider>
              </DataProvider>
            </ClientProvider>
          </RouteProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 120, height: 30, kittyKeyboard: true },
  )

  try {
    app.renderer.start()
    await app.waitForFrame((frame) => frame.includes("Mi stats: 30d"))
    expect(app.captureCharFrame()).toContain("USAGE AND SPEND")
    app.mockInput.pressArrow("right")
    await app.waitForFrame((frame) => frame.includes("TOOL USAGE"))
    app.mockInput.pressKey("3")
    await app.waitForFrame((frame) => frame.includes("PRIMARY AGENTS & MODES"))
    app.mockInput.pressKey("4")
    await app.waitForFrame((frame) => frame.includes("OUTPUT QUALITY"))
    app.mockInput.pressKey("1")
    await app.waitForFrame((frame) => frame.includes("USAGE AND SPEND"))
    app.mockInput.pressTab()
    await app.waitForFrame((frame) => frame.includes("Mi stats: all"))
    app.mockInput.pressKey("p")
    await app.waitForFrame((frame) => frame.includes("Mi stats: all here"))
    expect(asked).toEqual([
      { period: "30d", project: false },
      { period: "all", project: false },
      { period: "all", project: true },
    ])
    app.mockInput.pressKey("c")
    await app.waitFor(() => copied.length === 1)
    expect(copied).toEqual(["# Mi stats: all here"])
  } finally {
    app.renderer.destroy()
  }
})
