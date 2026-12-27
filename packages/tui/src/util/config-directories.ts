import os from "node:os"
import path from "node:path"
import { stat } from "node:fs/promises"
import { abbreviateHome } from "./path-format"

// Mi: project directories are `.mi`.
const PROJECT_DIRECTORIES = [".mi"]

/** Formats the resolved user Mi config directory (using `~` when under `$HOME`, or full path when `MI_HOME` points elsewhere). */
export function resolveUserConfigDisplay(
  configPath: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = os.homedir(),
): string {
  const dir = configPath
    ? path.dirname(configPath)
    : env.MI_HOME
      ? path.join(path.resolve(env.MI_HOME), "config")
      : path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "mi")
  return abbreviateHome(path.resolve(dir), path.resolve(home))
}

export function configDirectories(config: string, cwd: string) {
  return [...new Set([config, ...ancestors(cwd).flatMap(projectDirectories)])]
}

export function projectConfigDirectories(project: string, cwd: string) {
  const directories = ancestors(cwd)
  return directories.slice(directories.indexOf(path.resolve(project))).flatMap(projectDirectories)
}

function projectDirectories(directory: string) {
  return PROJECT_DIRECTORIES.map((name) => path.join(directory, name))
}

export async function localProjectDirectory(cwd: string) {
  const directories = ancestors(cwd)
  const repositories = await Promise.all(
    directories.map((directory) =>
      Promise.all(
        [".git", ".hg"].map((name) =>
          stat(path.join(directory, name)).then(
            () => true,
            (error) => (isMissingPath(error) ? false : Promise.reject(error)),
          ),
        ),
      ).then((matches) => matches.some(Boolean)),
    ),
  )
  return directories.findLast((_, index) => repositories[index]) ?? path.resolve(cwd)
}

export function isMissingPath(error: unknown) {
  if (!error || typeof error !== "object") return false
  const code = "code" in error ? error.code : undefined
  return code === "ENOENT" || code === "ENOTDIR"
}

function ancestors(cwd: string) {
  const directories: string[] = []
  for (let current = path.resolve(cwd); ; current = path.dirname(current)) {
    directories.push(current)
    if (path.dirname(current) === current) break
  }
  return directories.reverse()
}
