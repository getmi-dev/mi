import { dlopen, FFIType } from "bun:ffi"

type TrimLib = {
  symbols: {
    malloc_trim(pad: number): number
  }
}

let cachedLib: TrimLib | null | undefined
let trimTimer: ReturnType<typeof setTimeout> | undefined
let owners = 0

function loadTrimLib(): TrimLib | null {
  if (cachedLib !== undefined) return cachedLib
  if (process.platform !== "linux") {
    cachedLib = null
    return null
  }
  try {
    cachedLib = dlopen("libc.so.6", {
      malloc_trim: { args: [FFIType.u64], returns: FFIType.i32 },
    }) as unknown as TrimLib
    return cachedLib
  } catch {
    cachedLib = null
    return null
  }
}

/**
 * Returns freed pages from glibc's native `[heap]` arena back to Linux.
 * OpenTUI's native library allocates diffs, tables, and markdown buffers via `malloc`, which glibc otherwise
 * keeps pinned at the process's all-time high-water mark after those renderables are destroyed.
 */
export function trimNativeHeap(): boolean {
  const lib = loadTrimLib()
  if (!lib) return false
  try {
    return lib.symbols.malloc_trim(0) !== 0
  } catch {
    return false
  }
}

/** Schedules a debounced `malloc_trim(0)` after large native UI trees unmount. */
export function scheduleNativeHeapTrim(delayMs = 1_500): void {
  if (process.platform !== "linux") return
  if (trimTimer) clearTimeout(trimTimer)
  trimTimer = setTimeout(() => {
    trimTimer = undefined
    trimNativeHeap()
  }, delayMs)
  trimTimer.unref?.()
}

export function cancelNativeHeapTrim(): void {
  if (!trimTimer) return
  clearTimeout(trimTimer)
  trimTimer = undefined
}

/**
 * Tracks active TUI windows sharing the native heap trim timer so closing one window in a shared daemon
 * does not cancel another window's pending `malloc_trim(0)`.
 */
export function acquireNativeHeapTrim(): () => void {
  owners++
  let released = false
  return () => {
    if (released) return
    released = true
    owners = Math.max(0, owners - 1)
    if (owners === 0) cancelNativeHeapTrim()
  }
}
