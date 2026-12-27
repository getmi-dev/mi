import type { CliRenderer } from "@opentui/core"
import crypto from "node:crypto"
import { existsSync, mkdirSync } from "node:fs"
import { readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import type { Stream } from "node:stream"

export { normalizePromptContent } from "./prompt/content"

type EditorStdio = "inherit" | "pipe" | "ignore" | number | Stream

export type ExternalEditorRunner = (input: {
  readonly command: string
  readonly argv?: ReadonlyArray<string>
  readonly cwd: string
}) => Promise<number>

const SHELL_METACHARACTERS = /[|&;<>()$`\\"'\n\r*?~[\]{}!=#]/

const externalEditors = new WeakMap<CliRenderer, ExternalEditorRunner>()

/** Registers a remote thin-client editor runner for a renderer hosted inside a shared `mi ui` daemon. */
export function registerExternalEditor(renderer: CliRenderer, runner: ExternalEditorRunner): () => void {
  externalEditors.set(renderer, runner)
  return () => {
    if (externalEditors.get(renderer) === runner) externalEditors.delete(renderer)
  }
}

export async function openEditor(input: {
  value: string
  renderer: CliRenderer
  cwd?: string
  stdin?: EditorStdio
  env?: Readonly<Record<string, string | undefined>>
}) {
  const env = input.env ?? process.env
  const editor = env.VISUAL || env.EDITOR
  if (!editor) throw new Error("Set $VISUAL or $EDITOR to open an external editor")
  const file = path.join(os.tmpdir(), `mi-edit-${crypto.randomUUID()}.md`)
  await writeFile(file, input.value, { mode: 0o600, flag: "wx" })
  const cwd = input.cwd && existsSync(input.cwd) ? input.cwd : os.homedir()
  await input.renderer.suspend()
  try {
    const remote = externalEditors.get(input.renderer)
    if (remote) {
      const escaped = `'${file.replaceAll("'", "'\\''")}'`
      const parts = !SHELL_METACHARACTERS.test(editor) ? editor.trim().split(/\s+/).filter(Boolean) : undefined
      const argv = parts && parts.length > 0 ? [...parts, file] : undefined
      const code = await remote({ command: `${editor} ${escaped}`, argv, cwd })
      if (code !== 0) throw new Error(`Editor exited with code ${code}`)
    } else {
      await new Promise<void>((resolve, reject) => {
        const parts = editor.split(" ")
        const child = spawn(parts[0]!, [...parts.slice(1), file], {
          cwd,
          stdio: [input.stdin ?? "inherit", "inherit", "inherit"],
          shell: process.platform === "win32",
        })
        child.on("error", reject)
        child.on("exit", (code, signal) => {
          if (code === 0) return resolve()
          reject(new Error(`Editor exited with ${signal ? `signal ${signal}` : `code ${code}`}`))
        })
      })
    }
    return (await readFile(file, "utf8")) || undefined
  } finally {
    await rm(file, { force: true }).catch(() => {})
    await input.renderer.resume()
  }
}

/** Opens an existing (or newly created) file path on disk in `$VISUAL` / `$EDITOR`, suspending the renderer. */
export async function openFileInEditor(input: {
  filePath: string
  renderer: CliRenderer
  cwd?: string
  stdin?: EditorStdio
  env?: Readonly<Record<string, string | undefined>>
}) {
  const env = input.env ?? process.env
  const editor = env.VISUAL || env.EDITOR
  if (!editor) throw new Error("Set $VISUAL or $EDITOR to open an external editor")
  mkdirSync(path.dirname(input.filePath), { recursive: true })
  const cwd = input.cwd && existsSync(input.cwd) ? input.cwd : path.dirname(input.filePath)
  await input.renderer.suspend()
  try {
    const remote = externalEditors.get(input.renderer)
    if (remote) {
      const escaped = `'${input.filePath.replaceAll("'", "'\\''")}'`
      const parts = !SHELL_METACHARACTERS.test(editor) ? editor.trim().split(/\s+/).filter(Boolean) : undefined
      const argv = parts && parts.length > 0 ? [...parts, input.filePath] : undefined
      const code = await remote({ command: `${editor} ${escaped}`, argv, cwd })
      if (code !== 0) throw new Error(`Editor exited with code ${code}`)
    } else {
      await new Promise<void>((resolve, reject) => {
        const parts = editor.split(" ")
        const child = spawn(parts[0]!, [...parts.slice(1), input.filePath], {
          cwd,
          stdio: [input.stdin ?? "inherit", "inherit", "inherit"],
          shell: process.platform === "win32",
        })
        child.on("error", reject)
        child.on("exit", (code, signal) => {
          if (code === 0) return resolve()
          reject(new Error(`Editor exited with ${signal ? `signal ${signal}` : `code ${code}`}`))
        })
      })
    }
  } finally {
    await input.renderer.resume()
  }
}
