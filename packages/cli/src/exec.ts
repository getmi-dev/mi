import { dlopen, FFIType, ptr } from "bun:ffi"

type ExecLib = {
  symbols: {
    execvp(file: Uint8Array, argv: ReturnType<typeof ptr>): number
  }
}

let cachedLib: ExecLib | null | undefined

function loadExecLib(): ExecLib | null {
  if (cachedLib !== undefined) return cachedLib
  if (process.platform !== "linux" && process.platform !== "darwin") {
    cachedLib = null
    return null
  }
  const candidates = process.platform === "darwin" ? ["libSystem.B.dylib"] : ["libc.so.6"]
  for (const name of candidates) {
    try {
      cachedLib = dlopen(name, {
        execvp: { args: [FFIType.cstring, FFIType.ptr], returns: FFIType.i32 },
      }) as unknown as ExecLib
      return cachedLib
    } catch {}
  }
  cachedLib = null
  return null
}

function cString(value: string): Uint8Array {
  const encoded = Buffer.from(value, "utf8")
  const out = new Uint8Array(encoded.length + 1)
  out.set(encoded)
  return out
}

/**
 * Replaces the current process image via POSIX `execvp`, avoiding an idle parent process during `/reload`.
 * Never returns on success; returns `false` if `execvp` is unavailable or fails so callers can fall back to spawning.
 */
export function execReplace(file: string, argv: readonly string[]): boolean {
  if (process.env.MI_RELOAD_SPAWN === "1") return false
  const lib = loadExecLib()
  if (!lib) return false
  const fileBuf = cString(file)
  const argBufs = argv.map(cString)
  const argPtrs = new BigUint64Array(argBufs.length + 1)
  for (let i = 0; i < argBufs.length; i++) {
    argPtrs[i] = BigInt(ptr(argBufs[i]!))
  }
  argPtrs[argBufs.length] = 0n
  // Keep buffers referenced across the FFI call so JSC cannot collect them before execvp runs.
  const rc = lib.symbols.execvp(fileBuf, ptr(argPtrs))
  void argBufs.length
  void fileBuf.length
  return rc === 0
}
