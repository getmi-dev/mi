import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export namespace Flock {
  let global: { readonly state: string } | undefined

  export function setGlobal(g: { readonly state: string }) {
    global = g
  }

  const root = () => {
    if (!global) throw new Error("Flock global not set")
    return path.join(global.state, "locks")
  }

  export interface Options {
    readonly dir?: string
    readonly staleMs?: number
    readonly timeoutMs?: number
    readonly baseDelayMs?: number
    readonly maxDelayMs?: number
    readonly signal?: AbortSignal
    readonly onWait?: (info: { key: string; attempt: number; delay: number; waited: number }) => void | Promise<void>
  }

  const defaultOpts = {
    staleMs: 60_000,
    timeoutMs: 5 * 60_000,
    baseDelayMs: 100,
    maxDelayMs: 2_000,
  }

  function code(err: unknown): string | undefined {
    if (typeof err !== "object" || err === null || !("code" in err)) return
    const value = (err as { code?: unknown }).code
    return typeof value === "string" ? value : undefined
  }

  function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("Aborted"))
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = () => {
        signal?.removeEventListener("abort", abort)
        resolve()
      }
      const abort = () => {
        if (timer) clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
        reject(signal?.reason ?? new Error("Aborted"))
      }
      signal?.addEventListener("abort", abort, { once: true })
      timer = setTimeout(done, ms)
    })
  }

  function jitter(ms: number) {
    const j = Math.floor(ms * 0.3)
    const d = Math.floor(Math.random() * (2 * j + 1)) - j
    return Math.max(0, ms + d)
  }

  const mono = () => performance.now()
  const wall = () => performance.timeOrigin + mono()
  const deleting = (err: unknown) => process.platform === "win32" && code(err) === "EPERM"

  async function stats(file: string) {
    try {
      return await stat(file)
    } catch (err) {
      const errCode = code(err)
      if (errCode === "ENOENT" || errCode === "ENOTDIR" || deleting(err)) return undefined
      throw err
    }
  }

  async function makeLockDir(lockDir: string, attempt = 0): Promise<void> {
    try {
      await mkdir(lockDir, { mode: 0o700 })
    } catch (err) {
      if (!deleting(err) || attempt >= 8) throw err
      await sleep(10 * 2 ** attempt)
      return makeLockDir(lockDir, attempt + 1)
    }
  }

  async function stale(lockDir: string, heartbeatPath: string, metaPath: string, staleMs: number) {
    const now = wall()
    const heartbeat = await stats(heartbeatPath)
    if (heartbeat) return now - heartbeat.mtimeMs > staleMs
    const meta = await stats(metaPath)
    if (meta) return now - meta.mtimeMs > staleMs
    const dir = await stats(lockDir)
    if (!dir) return false
    return now - dir.mtimeMs > staleMs
  }

  async function tryAcquireLockDir(lockDir: string, opts: typeof defaultOpts) {
    const token = randomUUID?.() ?? randomBytes(16).toString("hex")
    const metaPath = path.join(lockDir, "meta.json")
    const heartbeatPath = path.join(lockDir, "heartbeat")
    try {
      await makeLockDir(lockDir)
    } catch (err) {
      if (code(err) !== "EEXIST") throw err
      if (!(await stale(lockDir, heartbeatPath, metaPath, opts.staleMs))) {
        return { acquired: false as const }
      }
      const breakerPath = lockDir + ".breaker"
      try {
        await mkdir(breakerPath, { mode: 0o700 })
      } catch (claimErr) {
        const errCode = code(claimErr)
        if (errCode === "EEXIST") {
          const breaker = await stats(breakerPath)
          if (breaker && wall() - breaker.mtimeMs > opts.staleMs) {
            await rm(breakerPath, { recursive: true, force: true }).catch(() => undefined)
          }
          return { acquired: false as const }
        }
        if (errCode === "ENOENT" || errCode === "ENOTDIR" || deleting(claimErr)) {
          return { acquired: false as const }
        }
        throw claimErr
      }
      try {
        if (!(await stale(lockDir, heartbeatPath, metaPath, opts.staleMs))) {
          return { acquired: false as const }
        }
        await rm(lockDir, { recursive: true, force: true })
        try {
          await makeLockDir(lockDir)
        } catch (retryErr) {
          const errCode = code(retryErr)
          if (errCode === "EEXIST" || errCode === "ENOTEMPTY") return { acquired: false as const }
          throw retryErr
        }
      } finally {
        await rm(breakerPath, { recursive: true, force: true }).catch(() => undefined)
      }
    }

    const meta = {
      token,
      pid: process.pid,
      hostname: os.hostname(),
      createdAt: new Date().toISOString(),
    }
    await writeFile(heartbeatPath, "", { flag: "wx" }).catch(async () => {
      await rm(lockDir, { recursive: true, force: true })
      throw new Error("Lock acquired but heartbeat already existed (possible compromise).")
    })
    await writeFile(metaPath, JSON.stringify(meta, null, 2), { flag: "wx" }).catch(async () => {
      await rm(lockDir, { recursive: true, force: true })
      throw new Error("Lock acquired but meta.json already existed (possible compromise).")
    })

    let timer: ReturnType<typeof setInterval> | undefined
    const startHeartbeat = (intervalMs = Math.max(100, Math.floor(opts.staleMs / 3))) => {
      if (timer) return
      timer = setInterval(() => {
        const t = new Date()
        void utimes(heartbeatPath, t, t).catch(() => undefined)
      }, intervalMs)
      timer.unref?.()
    }

    const release = async () => {
      if (timer) {
        clearInterval(timer)
        timer = undefined
      }
      const current = await readFile(metaPath, "utf8")
        .then((raw) => {
          const parsed: unknown = JSON.parse(raw)
          if (!parsed || typeof parsed !== "object") return {}
          return {
            token: "token" in parsed && typeof (parsed as { token?: unknown }).token === "string" ? (parsed as { token: string }).token : undefined,
          }
        })
        .catch((err) => {
          const errCode = code(err)
          if (errCode === "ENOENT" || errCode === "ENOTDIR") {
            throw new Error("Refusing to release: lock is compromised (metadata missing).")
          }
          if (err instanceof SyntaxError) {
            throw new Error("Refusing to release: lock is compromised (metadata invalid).")
          }
          throw err
        })
      if (current.token !== token) {
        throw new Error("Refusing to release: lock token mismatch (not the owner).")
      }
      await rm(lockDir, { recursive: true, force: true })
    }

    return { acquired: true as const, startHeartbeat, release }
  }

  async function acquireLockDir(
    lockDir: string,
    input: { key: string; onWait?: Options["onWait"]; signal?: AbortSignal },
    opts: typeof defaultOpts,
  ) {
    const stop = mono() + opts.timeoutMs
    let attempt = 0
    let waited = 0
    let delay = opts.baseDelayMs
    for (;;) {
      input.signal?.throwIfAborted()
      const res = await tryAcquireLockDir(lockDir, opts)
      if (res.acquired) return res
      if (mono() > stop) throw new Error(`Timed out waiting for lock: ${input.key}`)
      attempt += 1
      const ms = jitter(delay)
      await input.onWait?.({ key: input.key, attempt, delay: ms, waited })
      await sleep(ms, input.signal)
      waited += ms
      delay = Math.min(opts.maxDelayMs, Math.floor(delay * 1.7))
    }
  }

  export async function acquire(key: string, input: Options = {}) {
    input.signal?.throwIfAborted()
    const cfg = {
      staleMs: input.staleMs ?? defaultOpts.staleMs,
      timeoutMs: input.timeoutMs ?? defaultOpts.timeoutMs,
      baseDelayMs: input.baseDelayMs ?? defaultOpts.baseDelayMs,
      maxDelayMs: input.maxDelayMs ?? defaultOpts.maxDelayMs,
    }
    const dir = input.dir ?? root()
    await mkdir(dir, { recursive: true })
    const hash = createHash("sha1").update(key).digest("hex")
    const lockfile = path.join(dir, `${hash}.lock`)
    const lock = await acquireLockDir(lockfile, { key, onWait: input.onWait, signal: input.signal }, cfg)
    lock.startHeartbeat()
    const release = () => lock.release()
    return {
      release,
      [Symbol.asyncDispose]() {
        return release()
      },
    }
  }

  export async function withLock<T>(key: string, fn: () => T | Promise<T>, input: Options = {}): Promise<T> {
    await using _ = await acquire(key, input)
    input.signal?.throwIfAborted()
    return await fn()
  }
}
