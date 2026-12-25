/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { mkdir, rename, symlink } from "node:fs/promises"
import path from "node:path"
import { ConfigProvider, resolve, useConfig, type Interface } from "../src/config"
import { watchDisabled } from "../src/util/watch"
import { tmpdir } from "./fixture/fixture"

// Windows needs elevated rights to create file symlinks.
test.skipIf(process.platform === "win32")("reloads when the target of a symlinked config file changes", async () => {
  await using tmp = await tmpdir()
  const config = path.join(tmp.path, "config")
  const dotfiles = path.join(tmp.path, "dotfiles")
  const target = path.join(dotfiles, "cli.json")
  const link = path.join(config, "cli.json")
  await mkdir(path.join(tmp.path, "staging"))
  await Bun.write(path.join(tmp.path, "staging-dotfiles", "cli.json"), JSON.stringify({ mouse: true }))
  await symlink(target, path.join(tmp.path, "staging", "cli.json"))
  // macOS can report events from just before a watch starts; renaming the directories into place leaves none under them.
  await rename(path.join(tmp.path, "staging"), config)
  await rename(path.join(tmp.path, "staging-dotfiles"), dotfiles)
  const service: Interface = {
    path: link,
    get: () => Bun.file(link).json(),
    update: () => Promise.reject(new Error("unused")),
  }
  let context: ReturnType<typeof useConfig> | undefined

  function Consumer() {
    context = useConfig()
    return <text>config</text>
  }

  const app = await testRender(
    () => (
      <ConfigProvider config={resolve({ mouse: true }, { terminalSuspend: true })} service={service}>
        <Consumer />
      </ConfigProvider>
    ),
    { width: 40, height: 5 },
  )
  try {
    await app.renderOnce()
    // The watch may start after the first write, so write again until it reloads.
    const deadline = Date.now() + 5_000
    while (context?.data.mouse !== false && Date.now() < deadline) {
      await Bun.write(target, JSON.stringify({ mouse: false }))
      await Bun.sleep(100)
    }
    expect(context?.data.mouse).toBe(false)
  } finally {
    app.renderer.destroy()
  }
})

test("shares one directory watcher across ConfigProviders for the same path and closes it on last unmount", async () => {
  await using tmp = await tmpdir()
  const configFile = path.join(tmp.path, "config.json")
  await Bun.write(configFile, JSON.stringify({ mouse: true }))
  const service: Interface = {
    path: configFile,
    get: () => Bun.file(configFile).json(),
    update: () => Promise.reject(new Error("unused")),
  }
  using watchSpy = spyOn(fs, "watch")
  let first: ReturnType<typeof useConfig> | undefined
  let second: ReturnType<typeof useConfig> | undefined
  function First() {
    first = useConfig()
    return <text>first</text>
  }
  function Second() {
    second = useConfig()
    return <text>second</text>
  }
  const app1 = await testRender(
    () => (
      <ConfigProvider config={resolve({ mouse: true }, { terminalSuspend: true })} service={service}>
        <First />
      </ConfigProvider>
    ),
    { width: 40, height: 5 },
  )
  const app2 = await testRender(
    () => (
      <ConfigProvider config={resolve({ mouse: true }, { terminalSuspend: true })} service={service}>
        <Second />
      </ConfigProvider>
    ),
    { width: 40, height: 5 },
  )
  try {
    await app1.renderOnce()
    await app2.renderOnce()
    expect(first?.data.mouse).toBe(true)
    expect(watchSpy).toHaveBeenCalledTimes(1)

    // Unmounting first keeps the shared watcher alive for second.
    app1.renderer.destroy()
    const deadline = Date.now() + 5_000
    while (second?.data.mouse !== false && Date.now() < deadline) {
      await Bun.write(configFile, JSON.stringify({ mouse: false }))
      await Bun.sleep(100)
    }
    expect(second?.data.mouse).toBe(false)

    // Unmounting second closes it; mounting a third creates a new watcher.
    app2.renderer.destroy()
    const app3 = await testRender(
      () => (
        <ConfigProvider config={resolve({ mouse: false }, { terminalSuspend: true })} service={service}>
          <First />
        </ConfigProvider>
      ),
      { width: 40, height: 5 },
    )
    try {
      await app3.renderOnce()
      expect(watchSpy).toHaveBeenCalledTimes(2)
    } finally {
      app3.renderer.destroy()
    }
  } finally {
    if (!app1.renderer.isDestroyed) app1.renderer.destroy()
    if (!app2.renderer.isDestroyed) app2.renderer.destroy()
  }
})

test("watchDisabled reads from passed env", () => {
  expect(watchDisabled({ MI_DISABLE_FILEWATCHER: "1" })).toBe(true)
  expect(watchDisabled({ MI_DISABLE_FILEWATCHER: "true" })).toBe(true)
  expect(watchDisabled({ MI_DISABLE_FILEWATCHER: "0" })).toBe(false)
  expect(watchDisabled({ OPENCODE_FILEWATCHER_DISABLE: "1" })).toBe(false)
  expect(watchDisabled({ OPENCODE_DISABLE_FILEWATCHER: "true" })).toBe(false)
  expect(watchDisabled({})).toBe(false)
})
