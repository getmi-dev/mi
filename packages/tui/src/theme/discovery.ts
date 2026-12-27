import { existsSync, type FSWatcher } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { safeWatch } from "../util/watch"

export async function discoverThemes(directories: string[]) {
  const result: Record<string, unknown> = {}
  for (const directory of directories) {
    const themeDirectory = path.join(directory, "themes")
    const entries = await readdir(themeDirectory, { withFileTypes: true }).catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return []
      return Promise.reject(error)
    })
    const files = entries
      .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && path.extname(entry.name) === ".json")
      .map((entry) => path.join(themeDirectory, entry.name))
      .sort()
    for (const file of files) {
      try {
        result[path.basename(file, ".json")] = JSON.parse(await readFile(file, "utf8")) as unknown
      } catch {
        // Skip unreadable or transiently half-written files so one broken JSON file doesn't break other themes.
      }
    }
  }
  return result
}

export function watchThemes(
  directories: string[],
  onChange: () => void,
  options?: { delay?: number; cwd?: string },
): () => void {
  const delay = options?.delay ?? 60
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const parentWatchers = new Map<string, FSWatcher>()
  const themeWatchers = new Map<string, FSWatcher>()
  let cwdWatcher: FSWatcher | undefined

  const schedule = () => {
    if (closed) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      if (!closed) onChange()
    }, delay)
  }

  const attachThemesDir = (directory: string, notify: boolean) => {
    themeWatchers.get(directory)?.close()
    themeWatchers.delete(directory)
    const themeDirectory = path.join(directory, "themes")
    if (existsSync(themeDirectory)) {
      const watcher = safeWatch(themeDirectory, (_event, name) => {
        if (name === null || path.extname(name) === ".json") schedule()
      })
      if (watcher) themeWatchers.set(directory, watcher)
    }
    if (notify) schedule()
  }

  const attachConfigDir = (directory: string, notify: boolean) => {
    parentWatchers.get(directory)?.close()
    parentWatchers.delete(directory)
    if (existsSync(directory)) {
      const watcher = safeWatch(directory, (_event, name) => {
        if (name === null || name === "themes") attachThemesDir(directory, true)
      })
      if (watcher) parentWatchers.set(directory, watcher)
    }
    attachThemesDir(directory, notify)
  }

  for (const directory of directories) attachConfigDir(directory, false)

  // If the project's `.mi` directory doesn't exist yet, watch `cwd` so creating `.mi/themes/*.json` hot-reloads too.
  if (options?.cwd) {
    const projectMi = path.join(path.resolve(options.cwd), ".mi")
    if (directories.includes(projectMi) && existsSync(options.cwd)) {
      cwdWatcher = safeWatch(options.cwd, (_event, name) => {
        if (name === null || name === ".mi") attachConfigDir(projectMi, true)
      })
    }
  }

  return () => {
    closed = true
    if (timer) clearTimeout(timer)
    timer = undefined
    cwdWatcher?.close()
    cwdWatcher = undefined
    for (const watcher of parentWatchers.values()) watcher.close()
    parentWatchers.clear()
    for (const watcher of themeWatchers.values()) watcher.close()
    themeWatchers.clear()
  }
}
