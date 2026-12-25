import path from "path"
import type { FileDiffInfo } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { createContext, createEffect, createMemo, createSignal, onCleanup, useContext } from "solid-js"
import { useStyle } from "../style/context"
import { Locale } from "./locale"
import { stringWidth } from "./string-width"

export const SidebarWidthContext = createContext<() => number>()

/** Inner content width available to sidebar sections, adapting live as the sidebar is resized. */
export function useSidebarWidth() {
  const fromContext = useContext(SidebarWidthContext)
  if (fromContext) return fromContext
  const style = useStyle()
  return () => Math.max(16, style.style.spacing.sidebar_width - 2)
}

/** Crisp thin horizontal meter using box-drawing lines. */
export function progressBar(ratio: number, width: number): { filled: string; empty: string } {
  const cells = Math.max(1, Math.floor(width))
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0))
  const count = clamped > 0 ? Math.max(1, Math.round(clamped * cells)) : 0
  return {
    filled: "━".repeat(Math.min(cells, count)),
    empty: "─".repeat(Math.max(0, cells - count)),
  }
}

/** Subtle horizontal rule sized to the available inner sidebar width. */
export function sidebarHairline(width: number): string {
  return "─".repeat(Math.max(1, Math.floor(width)))
}

export type LimitWindowInput = {
  readonly label: string
  readonly left: string
  readonly share: number
  readonly danger: boolean
  readonly low: boolean
}

export type FormattedLimitGroup = {
  readonly heading: string
  readonly rows: readonly LimitWindowInput[]
}

const TRAILING_LIMIT = /\s+limit$/i

/**
 * Deduplicates harness prefixes ("Codex · Weekly limit" -> header "CODEX LIMITS", row "Weekly")
 * so sidebar limit rows never truncate awkwardly in narrow columns.
 */
export function formatLimitGroup(windows: readonly LimitWindowInput[], width: number): FormattedLimitGroup {
  if (windows.length === 0) return { heading: "LIMITS", rows: [] }
  const parsed = windows.map((item) => {
    const separator = item.label.indexOf(" · ")
    const prefix = separator > 0 ? item.label.slice(0, separator).trim() : undefined
    const rest = separator > 0 ? item.label.slice(separator + 3).trim() : item.label.trim()
    return { item, prefix, rest }
  })
  const firstPrefix = parsed[0]?.prefix
  const sharedPrefix =
    firstPrefix && parsed.every((entry) => entry.prefix === firstPrefix) ? firstPrefix : undefined

  const rawHeading = sharedPrefix ? `${sharedPrefix.toUpperCase()} LIMITS` : "LIMITS"
  const heading =
    sharedPrefix && stringWidth(rawHeading) > width ? sharedPrefix.toUpperCase() : rawHeading

  const rows = parsed.map(({ item, rest }) => {
    const base = sharedPrefix ? rest : item.label.trim()
    const clean = base.replace(TRAILING_LIMIT, "").trim() || base
    return { ...item, label: clean }
  })

  return { heading, rows }
}

/** Formats the sidebar workspace footer into a compact repo name and branch without double-truncation. */
export function formatWorkspaceFooter(
  directory: string,
  branch: string | undefined,
  maxWidth: number,
  reservedRight = 0,
): { name: string; branch?: string } {
  const trimmed = directory.replace(/[\\/]+$/, "")
  const rawName = path.basename(trimmed) || directory
  const budget = Math.max(4, maxWidth - reservedRight)
  if (!branch) {
    return { name: Locale.truncateWidth(rawName, budget) }
  }
  const nameWidth = stringWidth(rawName)
  const branchWidth = stringWidth(branch)
  if (nameWidth + 1 + branchWidth <= budget) {
    return { name: rawName, branch }
  }
  // Keep at least 6 cells for each side when possible, giving remaining room to whichever side needs it.
  const minName = Math.min(nameWidth, Math.max(4, Math.min(10, Math.floor((budget - 1) * 0.45))))
  const branchBudget = Math.max(4, Math.min(branchWidth, budget - 1 - minName))
  const nameBudget = Math.max(4, budget - 1 - branchBudget)
  return {
    name: Locale.truncateWidth(rawName, nameBudget),
    branch: Locale.truncateWidth(branch, branchBudget),
  }
}

/** Formats a modified file path for narrow sidebar rows without double-ellipsizing. */
export function formatSidebarFilePath(file: string, allFiles: readonly string[], maxWidth: number): string {
  if (stringWidth(file) <= maxWidth) return file
  const base = path.basename(file)
  const duplicates = allFiles.filter((other) => path.basename(other) === base).length > 1
  if (!duplicates) return Locale.truncateWidth(base, maxWidth)
  const parent = path.basename(path.dirname(file))
  const disambiguated = parent && parent !== "." ? `${parent}/${base}` : base
  return Locale.truncateWidth(disambiguated, maxWidth)
}

export type SessionDiffSummary = {
  readonly files: readonly FileDiffInfo[]
  readonly additions: number
  readonly deletions: number
}

const EMPTY_DIFF: SessionDiffSummary = { files: [], additions: 0, deletions: 0 }

/**
 * Fetches modified files for a session from the snapshot diff endpoint and keeps them
 * fresh as turns complete without flickering between updates.
 */
export function useSessionDiffSummary(
  client: Pick<Plugin.Context["client"], "session"> | undefined,
  data: Pick<Plugin.Context["data"], "session">,
  sessionID: () => string | undefined,
): () => SessionDiffSummary {
  const [summary, setSummary] = createSignal<SessionDiffSummary>(EMPTY_DIFF)
  const trigger = createMemo(() => {
    const id = sessionID()
    if (!id) return undefined
    const messages = data.session.message.list(id)
    const status = data.session.status(id)
    const revert = data.session.get(id)?.revert?.messageID ?? ""
    return `${id}:${messages.length}:${status}:${revert}`
  })

  let lastSessionID: string | undefined
  createEffect(() => {
    const key = trigger()
    const id = sessionID()
    if (!key || !id || !client?.session?.diff) {
      lastSessionID = undefined
      setSummary(EMPTY_DIFF)
      return
    }
    if (id !== lastSessionID) {
      lastSessionID = id
      setSummary(EMPTY_DIFF)
    }
    let cancelled = false
    onCleanup(() => {
      cancelled = true
    })
    void client.session
      .diff({ sessionID: id })
      .then((files) => {
        if (cancelled) return
        let additions = 0
        let deletions = 0
        for (const file of files) {
          additions += file.additions
          deletions += file.deletions
        }
        setSummary({ files, additions, deletions })
      })
      .catch(() => {
        // Ignore offline/unavailable diff endpoints in sidebar summaries.
      })
  })

  return summary
}
