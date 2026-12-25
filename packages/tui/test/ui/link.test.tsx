/** @jsxImportSource @opentui/solid */
import { expect, spyOn, test } from "bun:test"
import { CliRenderEvents, SyntaxStyle } from "@opentui/core"
import { ManualClock, setRendererCapabilities } from "@opentui/core/testing"
import { testRender, useRenderer } from "@opentui/solid"
import * as Open from "@opencode/util/open"
import { onCleanup } from "solid-js"
import { PullRequestIndicator } from "../../src/component/pr-indicator"
import { ConfigProvider } from "../../src/config"
import { ThemeProvider } from "../../src/context/theme"
import { clickedLink, openLink } from "../../src/ui/link"
import { emptyThemeSource } from "../fixture/fixture"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const url = "https://example.com/catalog/moparts,2004,dodge,ram+1500,4.7l+v8,1432463,brake+pad"

test("plain clicks on any row of a wrapped Markdown link resolve the full URL", async () => {
  const opened: string[] = []
  function Transcript() {
    const renderer = useRenderer()
    const syntaxStyle = SyntaxStyle.fromStyles({ default: { fg: "#ffffff" } }, renderer.nativeScene)
    onCleanup(() => syntaxStyle.destroy())
    return (
      <box
        onMouseUp={(event) => {
          const link = clickedLink(renderer, event)
          if (link) opened.push(link)
        }}
      >
        <box height={1} />
        <markdown syntaxStyle={syntaxStyle} content={`See ${url} now.`} />
      </box>
    )
  }
  const app = await testRender(() => <Transcript />, { width: 32, height: 6, clock: new ManualClock() })

  try {
    for (let attempt = 0; attempt < 50 && !app.captureCharFrame().replace(/\s/g, "").includes(url); attempt++) {
      await app.renderOnce()
      await Bun.sleep(10)
    }
    const rows = app.captureCharFrame().split("\n")
    const head = rows.findIndex((row) => row.includes("https"))
    const tail = rows.findIndex((row) => row.includes("brake+pad"))
    const x = rows[head]!.indexOf("https")
    expect(tail).toBeGreaterThan(head)

    await app.mockMouse.click(x, head)
    await app.mockMouse.click(rows[tail]!.indexOf("brake"), tail)
    expect(opened).toEqual([url, url])

    await app.mockMouse.click(0, head)
    await app.mockMouse.click(x, head, 0, { modifiers: { ctrl: true } })
    await app.mockMouse.click(x, head, 0, { modifiers: { shift: true } })
    await app.mockMouse.click(x, head, 2)
    await app.mockMouse.drag(0, head, x + 2, head)
    await app.mockMouse.drag(0, 0, x + 2, head)
    expect(opened).toEqual([url, url])

    await app.mockMouse.click(rows[tail]!.indexOf("brake"), tail)
    await app.mockMouse.click(rows[tail]!.indexOf("brake"), tail)
    expect(opened).toEqual([url, url, url])
  } finally {
    app.renderer.destroy()
  }
})

test("openLink routes web URLs to openUrl and local files or mailto to openPath", async () => {
  using urlSpy = spyOn(Open, "openUrl").mockResolvedValue(undefined as never)
  using pathSpy = spyOn(Open, "openPath").mockResolvedValue(undefined as never)
  const existing = new Set([
    "/home/user/Downloads/report.pdf",
    "/home/user/Downloads/my report.pdf",
    "/home/user/Downloads/file#1.pdf",
    "/work/attachments/report.xml",
    "/work/README.md",
    "/work/clips/demo.mkv",
  ])
  const options = {
    directory: "/work",
    home: "/home/user",
    localServer: true,
    platform: "linux" as const,
    exists: async (file: string) => existing.has(file),
  }

  await openLink("https://example.com/policy", { ...options, localServer: false })
  await openLink("http://localhost:3000/page", options)
  expect(urlSpy.mock.calls).toEqual([["https://example.com/policy"], ["http://localhost:3000/page"]])

  await openLink("mailto:support@example.com", { ...options, localServer: false })
  await openLink("/home/user/Downloads/report.pdf", options)
  await openLink("/home/user/Downloads/my%20report.pdf", options)
  await openLink("/home/user/Downloads/file%231.pdf", options)
  await openLink("~/Downloads/report.pdf", options)
  await openLink("attachments/report.xml", options)
  await openLink("README.md:42:10", options)
  await openLink("/work/README.md#L10-L20", options)
  await openLink("/work/clips/demo.mkv", options)
  await openLink("file:///home/user/Downloads/my%20report.pdf#page=2", options)
  await openLink("file://localhost/work/README.md:12", options)

  expect(pathSpy.mock.calls).toEqual([
    ["mailto:support@example.com"],
    ["/home/user/Downloads/report.pdf"],
    ["/home/user/Downloads/my report.pdf"],
    ["/home/user/Downloads/file#1.pdf"],
    ["/home/user/Downloads/report.pdf"],
    ["/work/attachments/report.xml"],
    ["/work/README.md"],
    ["/work/README.md"],
    ["/work/clips/demo.mkv"],
    ["/home/user/Downloads/my report.pdf"],
    ["/work/README.md"],
  ])
})

test("openLink supports Windows drive paths and file URLs on win32", async () => {
  using pathSpy = spyOn(Open, "openPath").mockResolvedValue(undefined as never)
  const existing = new Set(["C:\\Users\\user\\report.pdf", "C:\\work\\notes.txt"])
  const options = {
    directory: "C:\\work",
    home: "C:\\Users\\user",
    localServer: true,
    platform: "win32" as const,
    exists: async (file: string) => existing.has(file),
  }

  await openLink("C:\\Users\\user\\report.pdf", options)
  await openLink("file:///C:/Users/user/report.pdf#page=1", options)
  await openLink("notes.txt:5", options)

  expect(pathSpy.mock.calls).toEqual([
    ["C:\\Users\\user\\report.pdf"],
    ["C:\\Users\\user\\report.pdf"],
    ["C:\\work\\notes.txt"],
  ])
})

test("openLink rejects missing files, remote-server local paths, and unsupported schemes", async () => {
  using urlSpy = spyOn(Open, "openUrl").mockResolvedValue(undefined as never)
  using pathSpy = spyOn(Open, "openPath").mockResolvedValue(undefined as never)
  const options = {
    directory: "/work",
    home: "/home/user",
    localServer: true,
    platform: "linux" as const,
    exists: async () => false,
  }

  await expect(openLink("/home/user/Downloads/missing.pdf", options)).rejects.toThrow(
    "File not found: /home/user/Downloads/missing.pdf",
  )
  await expect(openLink("/home/user/Downloads/report.pdf", { ...options, localServer: false })).rejects.toThrow(
    "Local files can't be opened from a remote server",
  )
  await expect(openLink("file:///home/user/Downloads/report.pdf", { ...options, localServer: false })).rejects.toThrow(
    "Local files can't be opened from a remote server",
  )
  await expect(openLink("file://evil.example/share/report.pdf", options)).rejects.toThrow("Unsupported link")
  await expect(openLink("javascript:alert(1)", options)).rejects.toThrow("Unsupported link")
  await expect(openLink("data:text/html,hi", options)).rejects.toThrow("Unsupported link")
  await expect(openLink("ftp://example.com/file.pdf", options)).rejects.toThrow("Unsupported link")
  await expect(openLink("//example.com/file.pdf", options)).rejects.toThrow("Unsupported link")
  await expect(openLink("#section-heading", options)).rejects.toThrow("Unsupported link")
  await expect(openLink("\\\\server\\share\\file.pdf", { ...options, platform: "win32" })).rejects.toThrow(
    "Unsupported link",
  )
  await expect(openLink("https://example.com", { ...options, remote: true })).rejects.toThrow("remote session")
  await expect(openLink("/home/user/Downloads/report.pdf", { ...options, remote: true })).rejects.toThrow(
    "remote session",
  )

  expect(urlSpy).not.toHaveBeenCalled()
  expect(pathSpy).not.toHaveBeenCalled()
})

test("PullRequestIndicator skips openUrl on remote sessions", async () => {
  using urlSpy = spyOn(Open, "openUrl").mockResolvedValue(undefined as never)
  const app = await testRender(
    () => (
      <ConfigProvider config={createTuiResolvedConfig()}>
        <ThemeProvider mode="dark" source={emptyThemeSource}>
          <PullRequestIndicator pr={{ number: 42, url: "https://github.com/org/repo/pull/42" }} />
        </ThemeProvider>
      </ConfigProvider>
    ),
    { width: 20, height: 3 },
  )
  try {
    app.renderer.emit(CliRenderEvents.CAPABILITIES, setRendererCapabilities(app.renderer, { remote: true }))
    await app.renderOnce()
    await app.mockMouse.click(2, 0)
    expect(urlSpy).not.toHaveBeenCalled()

    app.renderer.emit(CliRenderEvents.CAPABILITIES, setRendererCapabilities(app.renderer, { remote: false }))
    await app.renderOnce()
    await app.mockMouse.click(2, 0)
    expect(urlSpy).toHaveBeenCalledWith("https://github.com/org/repo/pull/42")
  } finally {
    app.renderer.destroy()
  }
})
