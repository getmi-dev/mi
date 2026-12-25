// Mi: syntax grammars ship with mi instead of being downloaded at runtime. `scripts/grammars.ts` fetches
// the files `parsers-config.ts` names (pinned and checked against `scripts/grammars.lock.json`) into a directory with a
// `manifest.json` that maps each source URL to its local file. Parsers whose grammar is missing are left out.
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import type { FiletypeParserOptions } from "@opentui/core"

/** `$MI_GRAMMARS`, else `grammars/` beside the compiled binary, else the repository's cache from `bun run setup`. */
export function grammarDirectory(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates = [
    env.MI_GRAMMARS,
    path.join(path.dirname(process.execPath), "grammars"),
    path.resolve(import.meta.dir, "../../../../.cache/grammars"),
  ]
  return candidates.find((dir) => dir && existsSync(path.join(dir, "manifest.json")))
}

export function localParsers(
  parsers: readonly FiletypeParserOptions[],
  dir = grammarDirectory(),
): FiletypeParserOptions[] {
  if (!dir) return []
  let files: Record<string, string>
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")) as {
      files?: unknown
    }
    files =
      parsed && typeof parsed === "object" && parsed.files && typeof parsed.files === "object"
        ? (parsed.files as Record<string, string>)
        : {}
  } catch {
    return []
  }
  const local = (url: string) => {
    const rel = files[url]
    if (typeof rel !== "string" || !rel) return undefined
    const resolved = path.join(dir, rel)
    return existsSync(resolved) ? resolved : undefined
  }
  const localAll = (urls: readonly string[] | undefined) =>
    (urls ?? []).map(local).filter((file): file is string => file !== undefined)
  return parsers.flatMap((parser) => {
    const wasm = local(parser.wasm)
    const highlights = localAll(parser.queries.highlights)
    if (!wasm || !highlights.length) return []
    const injections = localAll(parser.queries.injections)
    return [{ ...parser, wasm, queries: { highlights, ...(injections.length ? { injections } : {}) } }]
  })
}
