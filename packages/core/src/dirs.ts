import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"

export interface Dirs {
  readonly data: string
  readonly config: string
  readonly state: string
  readonly cache: string
}

/** Mi's directories: under `$MI_HOME` when it is set (for isolated runs), else XDG's, in `mi/`. */
export function miDirs(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Dirs {
  const root = env.MI_HOME
  const xdg = (name: string, fallback: string) =>
    root
      ? path.join(path.resolve(root), name.slice("XDG_".length, -"_HOME".length).toLowerCase())
      : path.join(env[name] || path.join(home, fallback), "mi")
  return {
    data: xdg("XDG_DATA_HOME", ".local/share"),
    config: xdg("XDG_CONFIG_HOME", ".config"),
    state: xdg("XDG_STATE_HOME", ".local/state"),
    cache: xdg("XDG_CACHE_HOME", ".cache"),
  }
}

/** Resolves Mi's main config file (`config.json`). */
export function resolveConfigFile(configDir: string): string {
  return path.join(configDir, "config.json")
}

/** Stable project identifier shared across core and TUI for a canonical project directory. */
export function projectId(directory: string): string {
  return `proj_${createHash("sha256").update(directory).digest("hex").slice(0, 16)}`
}
