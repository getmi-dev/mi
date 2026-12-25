// Splits a unified Git patch into OpenCode's per-file diffs.
import type { FileDiffInfo } from "@opencode/client"

export function parsePatch(patch: string): FileDiffInfo[] {
  const files: FileDiffInfo[] = []
  for (const chunk of patch.split(/^(?=diff --git )/m)) {
    if (!chunk.startsWith("diff --git ")) continue
    const header = chunk.slice(0, chunk.indexOf("\n") >>> 0)
    const target = chunk.match(/^\+\+\+ b\/(.+)$/m)?.[1] ?? chunk.match(/^--- a\/(.+)$/m)?.[1]
    const file = target ?? header.match(/ b\/(.+)$/)?.[1] ?? header
    let additions = 0
    let deletions = 0
    let inHunk = false
    for (const line of chunk.split("\n")) {
      if (line.startsWith("@@ ")) {
        inHunk = true
        continue
      }
      if (!inHunk) continue
      if (line.startsWith("+")) additions++
      else if (line.startsWith("-")) deletions++
    }
    files.push({
      file,
      patch: chunk.trimEnd(),
      additions,
      deletions,
      status: /^new file mode/m.test(chunk) ? "added" : /^deleted file mode/m.test(chunk) ? "deleted" : "modified",
    })
  }
  return files
}
