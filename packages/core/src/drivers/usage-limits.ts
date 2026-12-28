// Shared rate-limit window normalization and per-account caching for harness drivers.
import { createHash } from "node:crypto"
import type { UsageWindow } from "../driver"

/** Absorbs repeated `/usage` opens and back-to-back turn completions without hammering upstream endpoints. */
export const PROBE_MIN_INTERVAL_MS = 15_000

/** Clamps a 0–100 percentage and rounds to the nearest integer. */
export function clampPercent(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)))
}

/** Parses a finite number, rejecting booleans, NaN, Infinity, and empty strings. */
export function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "boolean" || value === null || value === undefined) return undefined
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/** Parses a reset timestamp (epoch seconds, epoch milliseconds, or ISO-8601 string) into epoch milliseconds. */
export function parseResetAt(value: unknown): number | undefined {
  if (value === null || value === undefined || typeof value === "boolean") return undefined
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed)
      if (!Number.isFinite(n) || n <= 0) return undefined
      return n < 1e12 ? Math.round(n * 1000) : Math.round(n)
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  return undefined
}

/**
 * Normalizes rate-limit windows as they read at `now`: any window whose reset time has passed has renewed,
 * so it reads 0% used with no stale reset timestamp instead of staying stuck on old usage.
 */
export function openWindows(windows: ReadonlyArray<UsageWindow>, now = Date.now()): UsageWindow[] {
  return windows.map((window) => {
    if (window.resetsAt !== undefined && window.resetsAt > 0 && window.resetsAt <= now) {
      return { id: window.id, label: window.label, usedPercent: 0 }
    }
    return window
  })
}

export function hashIdentity(...parts: ReadonlyArray<string>): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16)
}

export type LimitsProbeResult =
  | { readonly ok: true; readonly windows: ReadonlyArray<UsageWindow> }
  | { readonly ok: false }

interface CacheEntry {
  readonly windows: ReadonlyArray<UsageWindow>
  readonly fetchedAt: number
}

/**
 * Per-account rate-limit cache with a short reuse TTL, in-flight probe deduplication, and stale fallback.
 * Keyed by account identity so switching accounts never reuses another account's limits.
 */
export class LimitsCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, Promise<ReadonlyArray<UsageWindow> | undefined>>()

  constructor(private readonly ttlMs = PROBE_MIN_INTERVAL_MS) {}

  fresh(identity: string, now: number, force = false): ReadonlyArray<UsageWindow> | undefined {
    if (force) return undefined
    const entry = this.entries.get(identity)
    if (!entry) return undefined
    if (now < entry.fetchedAt || now - entry.fetchedAt >= this.ttlMs) return undefined
    return openWindows(entry.windows, now)
  }

  fallback(identity: string, now: number): ReadonlyArray<UsageWindow> | undefined {
    const entry = this.entries.get(identity)
    if (!entry || entry.windows.length === 0) return undefined
    return openWindows(entry.windows, now)
  }

  save(identity: string, windows: ReadonlyArray<UsageWindow>, now: number): ReadonlyArray<UsageWindow> {
    this.entries.set(identity, { windows: [...windows], fetchedAt: now })
    return openWindows(windows, now)
  }

  async run(
    identity: string,
    options: { readonly force?: boolean; readonly now?: () => number },
    probe: () => Promise<LimitsProbeResult>,
  ): Promise<ReadonlyArray<UsageWindow> | undefined> {
    const clock = options.now ?? Date.now
    const fresh = this.fresh(identity, clock(), options.force)
    if (fresh !== undefined) return fresh

    const existing = this.inflight.get(identity)
    if (existing) return existing

    const pending = (async () => {
      try {
        const result = await probe()
        if (result.ok) return this.save(identity, result.windows, clock())
      } catch {}
      return this.fallback(identity, clock())
    })().finally(() => {
      if (this.inflight.get(identity) === pending) this.inflight.delete(identity)
    })

    this.inflight.set(identity, pending)
    return pending
  }
}
