import path from "path"
import type { FileDiffInfo, MiClient } from "../client"
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { Locale } from "./locale"
import { stringWidth } from "./string-width"

/** Formats the status bar workspace label into a compact repo name and branch without double-truncation. */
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
  client: Pick<MiClient, "session"> | undefined,
  data: {
    readonly session: {
      get(sessionID: string): { readonly revert?: { readonly messageID?: string } } | undefined
      status(sessionID: string): string
      readonly message: { list(sessionID: string): ReadonlyArray<unknown> }
    }
  },
  sessionID: () => string | undefined,
): () => SessionDiffSummary {
  const [summary, setSummary] = createSignal<SessionDiffSummary>(EMPTY_DIFF)
  const trigger = createMemo(() => {
    const id = sessionID()
    if (!id) return undefined
    const status = data.session.status(id)
    const revert = data.session.get(id)?.revert?.messageID ?? ""
    // Avoid spawning `git diff` mid-turn on every streaming message append; refresh when idle, switching sessions, or reverting.
    const count = status === "running" ? "running" : String(data.session.message.list(id).length)
    return `${id}:${count}:${status}:${revert}`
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
      .then((result) => {
        const files = result.data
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
        // Ignore offline/unavailable diff endpoints in status bar summaries.
      })
  })

  return summary
}
