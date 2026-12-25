import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { localParsers } from "../../src/util/grammars"

describe("util.grammars", () => {
  test("maps grammar URLs to local files and drops parsers without them", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "grammars-"))
    mkdirSync(path.join(dir, "python"), { recursive: true })
    writeFileSync(path.join(dir, "python/py.wasm"), "")
    writeFileSync(path.join(dir, "python/highlights.scm"), "")
    const files = {
      "https://x/py.wasm": "python/py.wasm",
      "https://x/py.scm": "python/highlights.scm",
      "https://x/missing.wasm": "rust/missing.wasm",
      "https://x/missing.scm": "rust/highlights.scm",
    }
    writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ files }))
    const parsers = [
      { filetype: "python", wasm: "https://x/py.wasm", queries: { highlights: ["https://x/py.scm", "https://x/gone.scm"] } },
      { filetype: "rust", wasm: "https://x/missing.wasm", queries: { highlights: ["https://x/missing.scm"] } },
      { filetype: "go", wasm: "https://x/go.wasm", queries: { highlights: ["https://x/go.scm"] } },
    ]
    expect(localParsers(parsers, dir)).toEqual([
      {
        filetype: "python",
        wasm: path.join(dir, "python/py.wasm"),
        queries: { highlights: [path.join(dir, "python/highlights.scm")] },
      },
    ])
  })

  test("returns empty list when manifest.json is missing or corrupt", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "grammars-bad-"))
    const parsers = [{ filetype: "python", wasm: "https://x/py.wasm", queries: { highlights: ["https://x/py.scm"] } }]
    expect(localParsers(parsers, dir)).toEqual([])
    writeFileSync(path.join(dir, "manifest.json"), "{not-json")
    expect(localParsers(parsers, dir)).toEqual([])
  })
})
