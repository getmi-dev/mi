// Subprocess helper for running `git` and `gh` non-interactively (used by worktrees and `/improve`).
import { execFile } from "node:child_process"

const MAX_BUFFER = 64 * 1024 * 1024

export function run(cwd: string, command: string, args: ReadonlyArray<string>, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { cwd, maxBuffer: MAX_BUFFER, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" } },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout)
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT"
        reject(
          new Error(
            missing
              ? `\`${command}\` isn't installed or isn't on PATH`
              : `${command} ${args[0]} failed: ${(stderr || stdout || error.message).trim()}`,
          ),
        )
      },
    )
    if (input !== undefined) child.stdin?.end(input)
  })
}
