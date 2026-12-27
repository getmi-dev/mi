// Mi's built-in Blind Secrets Vault: collects secrets via a masked TUI modal and keeps them exclusively
// in `mi host` memory, scoped to a session. Secret values NEVER enter LLM context, tool outputs,
// error messages, SQLite transcripts, handoffs, or logs.
import { spawn } from "node:child_process"
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"

export type SecretKind = "secret" | "login"
export type SecretScope = "session" | "once" | "10m" | "1h"

export const SECRET_SCOPES: ReadonlyArray<SecretScope> = ["session", "once", "10m", "1h"]
const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const DEFAULT_EXEC_TIMEOUT_MS = 60_000
const MAX_EXEC_TIMEOUT_MS = 5 * 60_000
const MAX_OUTPUT_CHARS = 64 * 1024

export interface SecretInput {
  readonly name: string
  readonly kind?: SecretKind
  readonly value: string
  readonly username?: string
  readonly scope?: SecretScope
}

export interface SecretMetadata {
  readonly name: string
  readonly kind: SecretKind
  readonly scope: SecretScope
  readonly createdAt: number
  readonly expiresAt?: number
  readonly hasUsername: boolean
}

export interface SecretRecord {
  readonly name: string
  readonly kind: SecretKind
  readonly value: string
  readonly username?: string
  readonly scope: SecretScope
  readonly createdAt: number
  readonly expiresAt?: number
}

export interface SecretRequestPayload {
  readonly id: string
  readonly sessionID: string
  readonly name: string
  readonly kind: SecretKind
  readonly reason: string
  readonly suggestedScope: SecretScope
  readonly harness?: string
}

export interface SecretReply {
  readonly action: "submit" | "cancel"
  readonly value?: string
  readonly username?: string
  readonly scope?: SecretScope
}

export function isValidSecretName(name: string): boolean {
  return SECRET_NAME_RE.test(name)
}

export function scopeExpiry(scope: SecretScope, now = Date.now()): number | undefined {
  if (scope === "10m") return now + 10 * 60_000
  if (scope === "1h") return now + 60 * 60_000
  return undefined
}

/**
 * Scrubs all secret values (raw, trimmed variants, URL/query-encoded, base64-encoded, and JSON-escaped)
 * from text before returning anything to an agent or writing to logs.
 */
export function scrubValues(text: string, entries: ReadonlyArray<Pick<SecretRecord, "name" | "value">>): string {
  if (!text || entries.length === 0) return text
  const replacements: Array<{ needle: string; label: string }> = []
  for (const entry of entries) {
    const raw = entry.value
    if (!raw) continue
    const label = `[REDACTED:${entry.name}]`
    const bases = new Set<string>([raw, raw.trim(), raw.trimStart(), raw.trimEnd()])
    const candidates = new Set<string>()
    for (const base of bases) {
      if (base.length < 3) continue
      candidates.add(base)
      try {
        candidates.add(encodeURIComponent(base))
      } catch {}
      try {
        candidates.add(encodeURI(base))
      } catch {}
      try {
        const midSearch = new URL(`http://x/?q=${base}&_=1`).search
        if (midSearch.startsWith("?q=") && midSearch.endsWith("&_=1")) {
          candidates.add(midSearch.slice(3, -4))
        } else if (midSearch.startsWith("?q=")) {
          candidates.add(midSearch.slice(3))
        }
        const tailSearch = new URL(`http://x/?q=${base}`).search
        if (tailSearch.startsWith("?q=")) {
          candidates.add(tailSearch.slice(3))
        }
      } catch {}
      try {
        candidates.add(new URLSearchParams({ q: base }).toString().slice(2))
      } catch {}
      candidates.add(Buffer.from(base, "utf8").toString("base64"))
      const jsonEscaped = JSON.stringify(base).slice(1, -1)
      if (jsonEscaped && jsonEscaped !== base) candidates.add(jsonEscaped)
    }
    for (const needle of candidates) {
      if (needle.length >= 3) replacements.push({ needle, label })
    }
  }
  // Replace longest matches first so partial encodings don't break longer matches.
  replacements.sort((a, b) => b.needle.length - a.needle.length)
  let out = text
  for (const { needle, label } of replacements) {
    if (out.includes(needle)) out = out.replaceAll(needle, label)
  }
  return out
}

export class SecretVault {
  private readonly sessions = new Map<string, Map<string, SecretRecord>>()

  private prune(sessionId: string): Map<string, SecretRecord> | undefined {
    const map = this.sessions.get(sessionId)
    if (!map) return undefined
    const now = Date.now()
    for (const [name, entry] of map) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) map.delete(name)
    }
    if (map.size === 0) {
      this.sessions.delete(sessionId)
      return undefined
    }
    return map
  }

  set(sessionId: string, input: SecretInput): SecretMetadata {
    const name = input.name.trim()
    if (!isValidSecretName(name)) throw new Error(`Invalid secret name "${input.name}" (use letters, digits, _, ., -)`)
    if (!input.value) throw new Error(`Secret "${name}" cannot be empty`)
    const kind: SecretKind = input.kind === "login" ? "login" : "secret"
    const scope: SecretScope = input.scope && SECRET_SCOPES.includes(input.scope) ? input.scope : "session"
    const createdAt = Date.now()
    const expiresAt = scopeExpiry(scope, createdAt)
    const record: SecretRecord = {
      name,
      kind,
      value: input.value,
      ...(kind === "login" && input.username?.trim() ? { username: input.username.trim() } : {}),
      scope,
      createdAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    }
    let map = this.sessions.get(sessionId)
    if (!map) {
      map = new Map()
      this.sessions.set(sessionId, map)
    }
    map.set(name, record)
    return toMetadata(record)
  }

  has(sessionId: string, name: string): boolean {
    const map = this.prune(sessionId)
    return Boolean(map?.has(name))
  }

  list(sessionId: string): SecretMetadata[] {
    const map = this.prune(sessionId)
    if (!map) return []
    return [...map.values()].map(toMetadata).sort((a, b) => a.name.localeCompare(b.name))
  }

  delete(sessionId: string, name: string): boolean {
    const map = this.sessions.get(sessionId)
    if (!map) return false
    const deleted = map.delete(name)
    if (map.size === 0) this.sessions.delete(sessionId)
    return deleted
  }

  clear(sessionId: string): number {
    const map = this.sessions.get(sessionId)
    if (!map) return 0
    const count = map.size
    map.clear()
    this.sessions.delete(sessionId)
    return count
  }

  /** Resolves requested secrets for a host-side blind operation; consumes `once` secrets. */
  resolve(sessionId: string, names: ReadonlyArray<string>): SecretRecord[] {
    const map = this.prune(sessionId)
    const resolved: SecretRecord[] = []
    const missing: string[] = []
    for (const raw of names) {
      const name = raw.trim()
      const entry = map?.get(name)
      if (!entry) missing.push(name)
      else resolved.push(entry)
    }
    if (missing.length > 0) {
      throw new Error(`Missing secret(s) in session vault: ${missing.join(", ")}. Call \`secrets_request\` first.`)
    }
    for (const entry of resolved) {
      if (entry.scope === "once") map?.delete(entry.name)
    }
    if (map && map.size === 0) this.sessions.delete(sessionId)
    return resolved
  }

  /** All non-expired secrets currently held for a session (for comprehensive scrubbing). */
  allForScrub(sessionId: string, extra: ReadonlyArray<SecretRecord> = []): SecretRecord[] {
    const map = this.prune(sessionId)
    if (!map || map.size === 0) return [...extra]
    const seen = new Map<string, SecretRecord>()
    for (const entry of map.values()) seen.set(entry.name, entry)
    for (const entry of extra) seen.set(entry.name, entry)
    return [...seen.values()]
  }

  scrub(sessionId: string, text: string, extra: ReadonlyArray<SecretRecord> = []): string {
    return scrubValues(text, this.allForScrub(sessionId, extra))
  }

  /** Trusted host-plugin helper: runs `fn` with resolved secret records in-process without exposing them to LLMs. */
  async withSecrets<T>(
    sessionId: string,
    names: ReadonlyArray<string>,
    fn: (secrets: Readonly<Record<string, SecretRecord>>) => Promise<T> | T,
  ): Promise<T> {
    const resolved = this.resolve(sessionId, names)
    const recordMap: Record<string, SecretRecord> = {}
    for (const entry of resolved) recordMap[entry.name] = entry
    return await fn(recordMap)
  }
}

function toMetadata(record: SecretRecord): SecretMetadata {
  return {
    name: record.name,
    kind: record.kind,
    scope: record.scope,
    createdAt: record.createdAt,
    ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
    hasUsername: Boolean(record.username),
  }
}

// ── Blind Execution Operations ───────────────────────────────────────────────────────────────

export interface SecretOpContext {
  readonly sessionId: string
  readonly directory: string
  readonly vault: SecretVault
  authorize(action: string, resources: ReadonlyArray<string>, signal?: AbortSignal): Promise<void>
}

export interface SecretExecInput {
  readonly command: string
  readonly secrets: ReadonlyArray<string>
  readonly cwd?: string
  readonly envMap?: Record<string, string>
  readonly timeoutMs?: number
}

export async function execWithSecrets(input: SecretExecInput, ctx: SecretOpContext, signal: AbortSignal): Promise<string> {
  const command = input.command.trim()
  if (!command) throw new Error("`command` is required")
  if (!input.secrets.length) throw new Error("`secrets` must name at least one secret")
  const cwd = input.cwd ? path.resolve(ctx.directory, input.cwd) : ctx.directory
  await ctx.authorize("secrets.exec", [command, ...input.secrets], signal)

  const resolved = ctx.vault.resolve(ctx.sessionId, input.secrets)
  const scrubList = ctx.vault.allForScrub(ctx.sessionId, resolved)
  const env: Record<string, string | undefined> = { ...process.env }
  for (const entry of resolved) {
    const envName = input.envMap?.[entry.name] ?? entry.name
    if (entry.kind === "login") {
      env[`${envName}_PASSWORD`] = entry.value
      if (entry.username) env[`${envName}_USERNAME`] = entry.username
      env[envName] = entry.value
    } else {
      env[envName] = entry.value
    }
  }

  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, 1_000), MAX_EXEC_TIMEOUT_MS)

  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let settled = false

    const finish = (err?: Error, exitCode?: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      if (err) {
        reject(new Error(scrubValues(err.message, scrubList)))
        return
      }
      const cleanOut = scrubValues(stdout, scrubList)
      const cleanErr = scrubValues(stderr, scrubList)
      const parts: string[] = [`exit_code: ${exitCode ?? (timedOut ? 124 : 1)}`]
      if (timedOut) parts.push(`note: command timed out after ${timeoutMs}ms`)
      if (cleanOut) parts.push(`stdout:\n${cleanOut}`)
      if (cleanErr) parts.push(`stderr:\n${cleanErr}`)
      resolve(parts.join("\n\n"))
    }

    const onAbort = () => {
      try {
        child.kill("SIGTERM")
      } catch {}
      finish(new Error("Command was interrupted"))
    }
    signal.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill("SIGTERM")
      } catch {}
    }, timeoutMs)

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stdout.length)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_CHARS - stderr.length)
    })
    child.on("error", (error) => finish(error))
    child.on("close", (code) => finish(undefined, code))
  })
}

export interface SecretWriteEnvInput {
  readonly path: string
  readonly secrets: ReadonlyArray<string>
  readonly envMap?: Record<string, string>
}

function formatEnvValue(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value
  return JSON.stringify(value)
}

function resolveRealPath(target: string, depth = 0): string {
  if (depth > 40) throw new Error(`Too many levels of symbolic links: ${target}`)
  let current = path.resolve(target)
  const tail: string[] = []
  for (;;) {
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink()) {
        const linkTarget = readlinkSync(current)
        const next = path.resolve(path.dirname(current), linkTarget, ...tail)
        return resolveRealPath(next, depth + 1)
      }
      const real = realpathSync(current)
      return tail.length ? path.join(real, ...tail) : real
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error
      const parent = path.dirname(current)
      if (parent === current) return tail.length ? path.join(current, ...tail) : current
      tail.unshift(path.basename(current))
      current = parent
    }
  }
}

function assertContainedEnvPath(directory: string, rawPath: string): { target: string; rel: string } {
  const realBase = realpathSync(directory)
  const target = path.resolve(directory, rawPath)
  const rel = path.relative(directory, target)
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to write secrets outside session directory: ${rawPath}`)
  }
  let realTarget: string
  try {
    realTarget = resolveRealPath(target)
  } catch {
    throw new Error(`Refusing to write secrets outside session directory: ${rawPath}`)
  }
  const realRel = path.relative(realBase, realTarget)
  if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new Error(`Refusing to write secrets outside session directory: ${rawPath}`)
  }
  return { target: realTarget, rel }
}

export async function writeEnvWithSecrets(input: SecretWriteEnvInput, ctx: SecretOpContext, signal: AbortSignal): Promise<string> {
  const rawPath = input.path.trim()
  if (!rawPath) throw new Error("`path` is required")
  if (!input.secrets.length) throw new Error("`secrets` must name at least one secret")
  const initial = assertContainedEnvPath(ctx.directory, rawPath)
  await ctx.authorize("secrets.write_env", [initial.rel, ...input.secrets], signal)

  // Re-verify real path after authorization to close TOCTOU symlink swaps.
  const { target, rel } = assertContainedEnvPath(ctx.directory, rawPath)
  const resolved = ctx.vault.resolve(ctx.sessionId, input.secrets)
  const updates = new Map<string, string>()
  for (const entry of resolved) {
    const key = input.envMap?.[entry.name] ?? entry.name
    if (entry.kind === "login") {
      if (entry.username) updates.set(`${key}_USERNAME`, entry.username)
      updates.set(`${key}_PASSWORD`, entry.value)
    } else {
      updates.set(key, entry.value)
    }
  }

  const lines = existsSync(target) ? readFileSync(target, "utf8").split(/\r?\n/) : []
  const writtenKeys = new Set<string>()
  const nextLines = lines.map((line) => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)
    if (!match) return line
    const key = match[1]!
    if (!updates.has(key)) return line
    writtenKeys.add(key)
    return `${key}=${formatEnvValue(updates.get(key)!)}`
  })
  for (const [key, value] of updates) {
    if (!writtenKeys.has(key)) nextLines.push(`${key}=${formatEnvValue(value)}`)
  }
  const content = nextLines.filter((line, idx, arr) => idx < arr.length - 1 || line !== "").join("\n") + "\n"
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, content, { mode: 0o600 })
  try {
    chmodSync(target, 0o600)
  } catch {}
  return `Wrote ${updates.size} secret key(s) (${[...updates.keys()].join(", ")}) to ${rel} with mode 0600. Secret values remain hidden.`
}

export interface SecretHttpInput {
  readonly url: string
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string
  readonly secrets: ReadonlyArray<string>
  readonly timeoutMs?: number
}

const PLACEHOLDER_RE = /\{\{secret:([A-Za-z_][A-Za-z0-9_.-]{0,63})(?:\.(username|password))?\}\}/g

function resolvePlaceholder(full: string, name: string, field: "username" | "password" | undefined, byName: Map<string, SecretRecord>): string {
  const entry = byName.get(name)
  if (!entry) throw new Error(`Placeholder ${full} references secret "${name}" not listed in \`secrets\``)
  if (field === "username") {
    if (!entry.username) throw new Error(`Secret "${name}" has no username`)
    return entry.username
  }
  return entry.value
}

function interpolateSecrets(text: string, byName: Map<string, SecretRecord>): string {
  return text.replace(PLACEHOLDER_RE, (full, name: string, field?: "username" | "password") => resolvePlaceholder(full, name, field, byName))
}

/** Percent-encodes placeholders substituted inside URL userinfo, path, query, or fragment components. */
function interpolateUrlSecrets(rawUrl: string, byName: Map<string, SecretRecord>): string {
  return rawUrl.replace(PLACEHOLDER_RE, (full, name: string, field: "username" | "password" | undefined, offset: number) => {
    const value = resolvePlaceholder(full, name, field, byName)
    const before = rawUrl.slice(0, offset)
    const after = rawUrl.slice(offset + full.length)
    const schemeEnd = before.indexOf("://")
    const inQueryOrFragment = before.includes("?") || before.includes("#")
    const inPath = schemeEnd !== -1 && before.indexOf("/", schemeEnd + 3) !== -1
    const atIndex = after.indexOf("@")
    const slashIndex = after.indexOf("/")
    const inUserinfo = schemeEnd !== -1 && !inPath && !inQueryOrFragment && atIndex !== -1 && (slashIndex === -1 || atIndex < slashIndex)
    return inQueryOrFragment || inPath || inUserinfo ? encodeURIComponent(value) : value
  })
}

export async function httpWithSecrets(input: SecretHttpInput, ctx: SecretOpContext, signal: AbortSignal): Promise<string> {
  const rawUrl = input.url.trim()
  if (!rawUrl) throw new Error("`url` is required")
  if (!input.secrets.length) throw new Error("`secrets` must name at least one secret")
  const method = (input.method?.trim() || "GET").toUpperCase()
  await ctx.authorize("secrets.http", [`${method} ${rawUrl}`, ...input.secrets], signal)

  const resolved = ctx.vault.resolve(ctx.sessionId, input.secrets)
  const scrubList = ctx.vault.allForScrub(ctx.sessionId, resolved)
  const byName = new Map(resolved.map((entry) => [entry.name, entry]))

  let url: string
  const headers: Record<string, string> = {}
  let body: string | undefined
  try {
    url = interpolateUrlSecrets(rawUrl, byName)
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)
    }
    for (const [key, value] of Object.entries(input.headers ?? {})) {
      headers[key] = interpolateSecrets(value, byName)
    }
    if (input.body !== undefined) {
      body = interpolateSecrets(input.body, byName)
    }
  } catch (error) {
    throw new Error(scrubValues(error instanceof Error ? error.message : String(error), scrubList))
  }

  const timeoutMs = Math.min(Math.max(input.timeoutMs ?? 30_000, 1_000), MAX_EXEC_TIMEOUT_MS)
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal.addEventListener("abort", onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: controller.signal,
    })
    const text = (await response.text()).slice(0, MAX_OUTPUT_CHARS)
    const headerLines = [...response.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n")
    const out = [
      `status: ${response.status} ${response.statusText}`,
      headerLines ? `headers:\n${headerLines}` : "",
      text ? `body:\n${text}` : "",
    ]
      .filter(Boolean)
      .join("\n\n")
    return scrubValues(out, scrubList)
  } catch (error) {
    throw new Error(scrubValues(error instanceof Error ? error.message : String(error), scrubList))
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
  }
}
