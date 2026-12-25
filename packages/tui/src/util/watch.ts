import { watch, type WatchListener } from "node:fs"

/**
 * Watch a path without letting a failed watch take down the TUI. fs.watch throws
 * synchronously when the host cannot allocate one (e.g. ENOSPC/EMFILE when the
 * inotify budget is exhausted) and emits "error" later if the watch breaks; an
 * unhandled "error" event crashes the process. Losing live-reload is recoverable,
 * so both paths close the watch and log. Honors the server's disable switch.
 */
export function watchDisabled(env: Readonly<Record<string, string | undefined>> = process.env) {
  const disabled = env.MI_DISABLE_FILEWATCHER
  return disabled === "1" || disabled?.toLowerCase() === "true"
}

export function safeWatch(
  target: string,
  listener: WatchListener<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  if (watchDisabled(env)) return
  try {
    const watcher = watch(target, listener)
    watcher.on("error", (error) => {
      watcher.close()
      console.error("Watch failed, live-reload disabled", { target, error })
    })
    return watcher
  } catch (error) {
    console.error("Failed to watch path, live-reload disabled", { target, error })
    return
  }
}
