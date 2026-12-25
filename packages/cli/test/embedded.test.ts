import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { miDirs } from "@mi-code/core"
import { extractEmbedded } from "../src/embedded"

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

/** A zstd tarball like the build's, of a directory with a file and an executable. */
async function archive(dir: string, hash = "abc123") {
  const source = path.join(dir, "source")
  mkdirSync(path.join(source, "node_modules/pkg/bin"), { recursive: true })
  writeFileSync(path.join(source, "node_modules/pkg/index.js"), "module.exports = 1\n")
  writeFileSync(path.join(source, "node_modules/pkg/bin/tool"), "#!/bin/sh\n", { mode: 0o755 })
  const tar = Bun.spawnSync(["tar", "-cf", "-", "-C", source, "."]).stdout
  const file = path.join(dir, `${hash}.tar.zst`)
  writeFileSync(file, Bun.zstdCompressSync(tar))
  return { file, hash }
}

describe("extractEmbedded", () => {
  test("extracts once into <dir>/<hash>, keeping executables executable", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mi-embedded-test-"))
    const cache = path.join(dir, "cache")
    const target = await extractEmbedded(await archive(dir), cache)
    expect(target).toBe(path.join(cache, "abc123"))
    expect(readFileSync(path.join(target, "node_modules/pkg/index.js"), "utf8")).toBe("module.exports = 1\n")
    expect(statSync(path.join(target, "node_modules/pkg/bin/tool")).mode & 0o111).not.toBe(0)
    // Present: not extracted again (a file the archive doesn't have survives).
    writeFileSync(path.join(target, "extra"), "")
    await extractEmbedded(await archive(dir), cache)
    expect(existsSync(path.join(target, "extra"))).toBe(true)
    expect(readdirSync(cache)).toEqual(["abc123"])
  })

  test("concurrent runs end with one complete copy", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mi-embedded-test-"))
    const cache = path.join(dir, "cache")
    const input = await archive(dir)
    const targets = await Promise.all([extractEmbedded(input, cache), extractEmbedded(input, cache), extractEmbedded(input, cache)])
    expect(new Set(targets).size).toBe(1)
    expect(readdirSync(cache)).toEqual(["abc123"])
    expect(existsSync(path.join(cache, "abc123/node_modules/pkg/index.js"))).toBe(true)
  })

  test("removes other versions unused for a day, unfinished ones and stale staging", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mi-embedded-test-"))
    const cache = path.join(dir, "cache")
    const now = Date.now()
    const old = (now - 2 * 24 * 60 * 60 * 1000) / 1000
    for (const [entry, complete, time] of [
      ["oldversion", true, old],
      ["recentversion", true, now / 1000],
      ["unfinished", false, now / 1000],
      [".staging.1.tmp", false, old],
      [".staging.2.tmp", false, now / 1000],
    ] as const) {
      mkdirSync(path.join(cache, entry), { recursive: true })
      const stamp = complete ? path.join(cache, entry, ".complete") : path.join(cache, entry)
      if (complete) writeFileSync(stamp, "")
      utimesSync(stamp, time, time)
    }
    await extractEmbedded(await archive(dir), cache, now)
    expect(readdirSync(cache).sort()).toEqual([".staging.2.tmp", "abc123", "recentversion"])
  })

  test("succeeds when cache directory is read-only and target is already extracted", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mi-embedded-test-"))
    const cache = path.join(dir, "cache")
    const input = await archive(dir)
    const target = await extractEmbedded(input, cache)
    const stale = path.join(cache, "stale-old")
    mkdirSync(stale, { recursive: true })
    cleanup.push(() => {
      chmodSync(path.join(target, ".complete"), 0o644)
      chmodSync(target, 0o755)
      chmodSync(stale, 0o755)
      chmodSync(cache, 0o755)
      rmSync(dir, { recursive: true, force: true })
    })
    chmodSync(path.join(target, ".complete"), 0o444)
    chmodSync(target, 0o555)
    chmodSync(stale, 0o555)
    chmodSync(cache, 0o555)

    const again = await extractEmbedded(input, cache, Date.now() + 2 * 24 * 60 * 60 * 1000)
    expect(again).toBe(target)
    expect(existsSync(path.join(again, "node_modules/pkg/index.js"))).toBe(true)
  })
})

describe("miDirs", () => {
  test("XDG directories in mi/, or everything under an absolute MI_HOME", () => {
    expect(miDirs({ XDG_CACHE_HOME: "/x/cache" }, "/home/u")).toEqual({
      data: "/home/u/.local/share/mi",
      config: "/home/u/.config/mi",
      state: "/home/u/.local/state/mi",
      cache: "/x/cache/mi",
    })
    expect(miDirs({ MI_HOME: "/tmp/mi", XDG_CACHE_HOME: "/x/cache" }, "/home/u").cache).toBe("/tmp/mi/cache")
  })
})
