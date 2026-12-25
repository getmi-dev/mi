import path from "path"
import { existsSync, type FSWatcher } from "fs"
import { lstat, realpath, stat } from "fs/promises"
import { safeWatch } from "../util/watch"

const FALLBACK_POLL_MS = 5_000

// Watch plugin sources for changes. Files are watched through their parent
// directory (editors that save by rename replace the inode, which silently
// kills a direct file watch) and filtered by basename so bursts in busy
// directories stay quiet. Symlinked files are additionally watched at their
// resolved target, since edits there emit nothing at the link's location.
// Directory targets are watched at their root only; the plugin source loader
// adds each resolved local dependency separately, including nested helpers.
// Missing retryable targets watch their nearest existing ancestor directory
// for creation of the next missing segment (zero idle polling); polling is
// only used as a slow fallback when OS directory watching is unavailable.
export function createSourceWatcher(onChange: () => void) {
  const watchers = new Map<string, FSWatcher>()
  const watched = new Map<string, Set<string> | null>()
  // Missing targets keyed by target path -> currently watched ancestor entry (if any).
  const missing = new Set<string>()
  const ancestorWatchers = new Map<string, FSWatcher>()
  // ancestor dir -> map of awaited child basename -> set of missing targets waiting on it
  const waitingByAncestor = new Map<string, Map<string, Set<string>>>()
  // target -> { ancestor, child } currently registered
  const targetAncestor = new Map<string, { ancestor: string; child: string }>()
  // Targets whose ancestor could not be watched via fs.watch (slow fallback poll only).
  const fallbackPollTargets = new Set<string>()
  const arming = new Map<string, Promise<void>>()
  const retryAfterArm = new Map<string, boolean>()
  let disposed = false
  let poll: ReturnType<typeof setInterval> | undefined

  const startPoll = () => {
    if (disposed || poll || fallbackPollTargets.size === 0) return
    poll = setInterval(() => {
      if (fallbackPollTargets.size === 0) {
        stopPoll()
        return
      }
      fallbackPollTargets.forEach((target) => void arm(target, true))
    }, FALLBACK_POLL_MS)
    poll.unref()
  }
  const stopPoll = () => {
    if (!poll) return
    clearInterval(poll)
    poll = undefined
  }
  const notify = () => {
    if (!disposed) onChange()
  }
  const forget = (dir: string) => {
    watchers.get(dir)?.close()
    watchers.delete(dir)
    watched.delete(dir)
  }
  const unwatchAncestorTarget = (target: string) => {
    const entry = targetAncestor.get(target)
    if (!entry) return
    targetAncestor.delete(target)
    const byChild = waitingByAncestor.get(entry.ancestor)
    const targets = byChild?.get(entry.child)
    targets?.delete(target)
    if (targets?.size === 0) byChild?.delete(entry.child)
    if (byChild && byChild.size === 0) {
      waitingByAncestor.delete(entry.ancestor)
      ancestorWatchers.get(entry.ancestor)?.close()
      ancestorWatchers.delete(entry.ancestor)
    }
  }
  const clearMissing = (target: string) => {
    const had = missing.delete(target)
    fallbackPollTargets.delete(target)
    if (fallbackPollTargets.size === 0) stopPoll()
    unwatchAncestorTarget(target)
    return had
  }
  const dropAncestorWatcher = (ancestor: string) => {
    ancestorWatchers.get(ancestor)?.close()
    ancestorWatchers.delete(ancestor)
    const byChild = waitingByAncestor.get(ancestor)
    waitingByAncestor.delete(ancestor)
    if (!byChild) return
    const affected: string[] = []
    for (const targets of byChild.values()) {
      for (const target of targets) {
        targetAncestor.delete(target)
        affected.push(target)
      }
    }
    for (const target of affected) void arm(target, true)
  }
  const watchNearestAncestor = (target: string) => {
    if (disposed) return
    unwatchAncestorTarget(target)
    const resolved = path.resolve(target)
    let child = resolved
    let parent = path.dirname(child)
    while (parent !== child && !existsSync(parent)) {
      child = parent
      parent = path.dirname(child)
    }
    if (!existsSync(parent)) {
      fallbackPollTargets.add(target)
      startPoll()
      return
    }
    const childName = path.basename(child)
    let byChild = waitingByAncestor.get(parent)
    if (!byChild) {
      const watcher = safeWatch(parent, (_event, filename) => {
        if (disposed) return
        if (!existsSync(parent)) {
          dropAncestorWatcher(parent)
          return
        }
        const map = waitingByAncestor.get(parent)
        if (!map) return
        if (filename) {
          const targets = map.get(filename.toString())
          if (!targets) return
          for (const pending of [...targets]) void arm(pending, true)
          return
        }
        // Null filename (platform-dependent): re-check every target waiting on this ancestor.
        for (const targets of [...map.values()]) {
          for (const pending of [...targets]) void arm(pending, true)
        }
      })
      if (!watcher) {
        fallbackPollTargets.add(target)
        startPoll()
        return
      }
      watcher.on("error", () => dropAncestorWatcher(parent))
      ancestorWatchers.set(parent, watcher)
      byChild = new Map()
      waitingByAncestor.set(parent, byChild)
    }
    let targets = byChild.get(childName)
    if (!targets) {
      targets = new Set()
      byChild.set(childName, targets)
    }
    targets.add(target)
    targetAncestor.set(target, { ancestor: parent, child: childName })
    fallbackPollTargets.delete(target)
    if (fallbackPollTargets.size === 0) stopPoll()

    // Close the TOCTOU window if the missing segment appeared before safeWatch attached.
    // Defer via retryAfterArm when arm() is still in flight so the retry runs after arming.delete(target).
    if (existsSync(child)) {
      if (arming.has(target)) {
        retryAfterArm.set(target, true)
      } else {
        queueMicrotask(() => {
          if (!disposed && missing.has(target)) void arm(target, true)
        })
      }
    }
  }
  const arm = (target: string, retry: boolean) => {
    const active = arming.get(target)
    if (active) {
      if (retry) retryAfterArm.set(target, true)
      return active
    }
    const result = stat(target)
      .then((info) => {
        if (disposed) return
        const appeared = clearMissing(target)
        const dir = info.isDirectory() ? target : path.dirname(target)
        // Directories accept every filename (null); files accept their basename.
        const name = info.isDirectory() ? null : path.basename(target)
        const existing = watched.get(dir)
        if (existing !== undefined) {
          if (name === null) watched.set(dir, null)
          else existing?.add(name)
          if (appeared) notify()
          return
        }
        const watcher = safeWatch(dir, (_event, filename) => {
          // A replaced directory keeps this watcher on the dead inode (Linux
          // emits rename, not error); forget it so a later add() re-arms on
          // the recreated path, and still schedule so reconcile runs now.
          if (!existsSync(dir)) {
            forget(dir)
            notify()
            return
          }
          // A null filename (platform-dependent) always schedules.
          const accept = watched.get(dir)
          if (filename && accept && !accept.has(filename.toString())) return
          notify()
        })
        // Watching is unavailable (opted out or the host refused the watch);
        // leave this target unwatched instead of claiming it in the maps.
        if (!watcher) return
        watched.set(dir, name === null ? null : new Set([name]))
        // Reconcile after watcher errors so every source is re-added and any
        // temporarily unavailable target moves into ancestor watching / fallback.
        watcher.on("error", () => {
          forget(dir)
          notify()
        })
        watchers.set(dir, watcher)
        if (appeared) notify()
      })
      .catch((error: unknown) => {
        if (!disposed && retry && isMissing(error)) {
          missing.add(target)
          watchNearestAncestor(target)
        }
      })
      .finally(() => {
        arming.delete(target)
        const pendingRetry = retryAfterArm.get(target)
        retryAfterArm.delete(target)
        if (!disposed && pendingRetry && missing.has(target)) {
          void arm(target, true)
        }
      })
    arming.set(target, result)
    return result
  }
  const add = async (target: string, retry: boolean) => {
    await arm(target, retry)
    // A symlinked source receives edits at its resolved target.
    await lstat(target)
      .then((info) => {
        if (!info.isSymbolicLink()) return
        return realpath(target).then((target) => arm(target, retry))
      })
      .catch(() => undefined)
  }
  const dispose = () => {
    disposed = true
    stopPoll()
    for (const watcher of watchers.values()) watcher.close()
    watchers.clear()
    watched.clear()
    for (const watcher of ancestorWatchers.values()) watcher.close()
    ancestorWatchers.clear()
    waitingByAncestor.clear()
    targetAncestor.clear()
    fallbackPollTargets.clear()
    missing.clear()
    retryAfterArm.clear()
  }
  return {
    add: (target: string) => add(target, false),
    wait: (target: string) => add(target, true),
    dispose,
  }
}

function isMissing(error: unknown) {
  if (!error || typeof error !== "object") return false
  const code = "code" in error ? error.code : undefined
  return code === "ENOENT" || code === "ENOTDIR"
}
