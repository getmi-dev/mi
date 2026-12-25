// Files the built `mi` carries as zstd-compressed tarballs (the grammars) and
// unpacks into its cache on first use.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import path from "node:path"

export interface EmbeddedArchive {
  /** The archive in the binary's embedded file system. */
  readonly file: string
  /** Its content hash; the directory it is extracted to is named after it. */
  readonly hash: string
}

const COMPLETE = ".complete"
const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

/**
 * `<dir>/<hash>` with the archive's files, extracting them first if needed. Extraction is staged and
 * renamed into place, so a concurrent or interrupted run never sees a partial directory. Other versions
 * not used for a day (an earlier Mi's) and stale staging directories are removed.
 */
export async function extractEmbedded(archive: EmbeddedArchive, dir: string, now = Date.now()): Promise<string> {
  const target = path.join(dir, archive.hash)
  const marker = path.join(target, COMPLETE)
  if (existsSync(marker)) {
    // Marks the version as in use, for the cleanup of other Mi versions.
    try {
      utimesSync(marker, now / 1000, now / 1000)
    } catch {}
  } else {
    mkdirSync(dir, { recursive: true })
    const staging = path.join(dir, `.${archive.hash}.${process.pid}-${crypto.randomUUID().slice(0, 8)}.tmp`)
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging)
    try {
      const tar = Bun.zstdDecompressSync(await Bun.file(archive.file).bytes())
      await new Bun.Archive(tar).extract(staging)
      writeFileSync(path.join(staging, COMPLETE), "")
      // Left by a run that died between rename and marker, which can't happen, or by hand.
      if (existsSync(target) && !existsSync(marker)) rmSync(target, { recursive: true, force: true })
      try {
        renameSync(staging, target)
      } catch (error) {
        // Another Mi extracted it first.
        if (!existsSync(marker)) throw error
      }
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }
  removeStale(dir, archive.hash, now)
  return target
}

function removeStale(dir: string, current: string, now: number) {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry === current) continue
    const file = path.join(dir, entry)
    const staging = entry.startsWith(".") && entry.endsWith(".tmp")
    let used: number | undefined
    try {
      used = statSync(staging ? file : path.join(file, COMPLETE)).mtimeMs
    } catch {
      // No marker: a version that never finished extracting.
    }
    if (used === undefined || now - used > (staging ? HOUR_MS : DAY_MS)) {
      try {
        rmSync(file, { recursive: true, force: true })
      } catch {}
    }
  }
}
