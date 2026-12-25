import { afterEach, expect, test } from "bun:test"
import { stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { normalizePromptContent, openEditor, registerExternalEditor } from "../src/editor"
import { resolveZedDbPath } from "../src/editor-zed"
import { tmpdir } from "./fixture/fixture"

const editor = process.env.EDITOR
const visual = process.env.VISUAL

afterEach(() => {
  process.env.EDITOR = editor
  process.env.VISUAL = visual
})

function renderer(events: string[] = []) {
  return {
    async suspend() {
      events.push("suspend")
    },
    async resume() {
      events.push("resume")
    },
  }
}

test("rejects when the external editor cannot start", async () => {
  delete process.env.VISUAL
  process.env.EDITOR = "opencode-editor-that-does-not-exist"

  await expect(openEditor({ value: "original", renderer: renderer() as never })).rejects.toThrow()
})

test.skipIf(process.platform === "win32")("returns the edited prompt and resumes the renderer", async () => {
  await using tmp = await tmpdir()
  const script = path.join(tmp.path, "editor.sh")
  await writeFile(script, '#!/bin/sh\nprintf edited >> "$1"\n', { mode: 0o755 })
  delete process.env.VISUAL
  process.env.EDITOR = script
  const events: string[] = []

  expect(await openEditor({ value: "original ", renderer: renderer(events) as never })).toBe("original edited")
  expect(events).toEqual(["suspend", "resume"])
})

test("says which variable to set when no external editor is configured", async () => {
  delete process.env.VISUAL
  delete process.env.EDITOR
  let suspended = false
  const renderer = {
    suspend() {
      suspended = true
    },
    resume() {},
    requestRender() {},
    currentRenderBuffer: { clear() {} },
  }

  await expect(openEditor({ value: "original", renderer: renderer as never })).rejects.toThrow("$EDITOR")
  expect(suspended).toBe(false)
})

test("normalizes a single trailing editor newline for one-line prompts", () => {
  expect(normalizePromptContent("hello\n")).toBe("hello")
  expect(normalizePromptContent("hello\r\n")).toBe("hello")
})

test("preserves multiline prompts that end with a newline", () => {
  expect(normalizePromptContent("hello\nworld\n")).toBe("hello\nworld\n")
})

test.skipIf(process.platform === "win32")("writes temp file with mode 0600 and passes argv to remote runner when safe", async () => {
  const fakeRenderer = renderer() as never
  const calls: Array<{ command: string; argv?: ReadonlyArray<string>; cwd: string; mode?: number }> = []
  const unregister = registerExternalEditor(fakeRenderer, async (input) => {
    const file = input.argv?.at(-1)
    let mode: number | undefined
    if (file) mode = (await stat(file)).mode & 0o777
    calls.push({ ...input, mode })
    return 0
  })

  try {
    await openEditor({
      value: "secret prompt",
      renderer: fakeRenderer,
      cwd: "/nonexistent/mi-editor-cwd-test",
      env: { VISUAL: "nvim -u NONE" },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.mode).toBe(0o600)
    expect(calls[0]!.cwd).toBe(os.homedir())
    expect(calls[0]!.argv?.slice(0, 3)).toEqual(["nvim", "-u", "NONE"])
    expect(calls[0]!.argv).toHaveLength(4)
    expect(path.basename(calls[0]!.argv![3]!)).toMatch(
      /^mi-edit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.md$/,
    )

    await openEditor({
      value: "shell prompt",
      renderer: fakeRenderer,
      env: { EDITOR: 'sh -c "cat $0"' },
    })
    expect(calls).toHaveLength(2)
    expect(calls[1]!.argv).toBeUndefined()
    expect(calls[1]!.command).toContain('sh -c "cat $0"')
  } finally {
    unregister()
  }
})

test("resolveZedDbPath reads MI_ZED_DB and ignores legacy OPENCODE_ZED_DB", async () => {
  await using tmp = await tmpdir()
  const miDb = path.join(tmp.path, "mi-db.sqlite")
  const opencodeDb = path.join(tmp.path, "opencode-db.sqlite")
  await writeFile(miDb, "")
  await writeFile(opencodeDb, "")
  expect(resolveZedDbPath({ MI_ZED_DB: miDb, HOME: tmp.path })).toBe(miDb)
  expect(resolveZedDbPath({ OPENCODE_ZED_DB: opencodeDb, HOME: tmp.path })).toBeUndefined()
  expect(resolveZedDbPath({ HOME: tmp.path })).toBeUndefined()
})
