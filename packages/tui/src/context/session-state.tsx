import { createEffect, createSignal, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { useKeyboard, useRenderer } from "@opentui/solid"
import { createSessionRetention } from "@opencode/client/solid"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { forgetDraft } from "../component/prompt/draft-stash"
import { anchorKey, type AnchorTarget } from "../routes/session/anchors"
import { scheduleNativeHeapTrim } from "../util/memory"
import { useClient } from "./client"
import { useData } from "./data"
import { useEvent } from "./event"
import { createSimpleContext } from "./helper"
import { createProgramStatus, type PendingSession } from "./program-status"
import { useRoute } from "./route"

export type ScrollAnchor = {
  target: AnchorTarget
  screenY: number
}

const VIEW_RETRY_DELAY = 250
const VIEW_RETRY_MAX_DELAY = 5_000
const MAX_SCROLL_ANCHORS = 20

export const { use: useSessionState, provider: SessionStateProvider } = createSimpleContext({
  name: "SessionState",
  init: () => {
    const route = useRoute()
    const client = useClient()
    const data = useData()
    const event = useEvent()
    const renderer = useRenderer()
    const [focused, setFocused] = createSignal<boolean>()
    const scrollAnchors = new Map<string, ScrollAnchor>()
    const [expandedGroups, setExpandedGroups] = createStore<Record<string, Record<string, boolean> | undefined>>({})

    const onFocus = () => setFocused(true)
    const onBlur = () => setFocused(false)
    useKeyboard(onFocus)
    renderer.on("focus", onFocus)
    renderer.on("blur", onBlur)
    onCleanup(() => {
      renderer.off("focus", onFocus)
      renderer.off("blur", onBlur)
    })

    const root = (sessionID: string) => data.session.root(sessionID)
    const title = (sessionID: string) => {
      const session = data.session.get(sessionID)
      return session?.title ?? (session ? withTimestampedFallback(session) : undefined)
    }
    const isUnread = (sessionID: string) => {
      const info = data.session.get(sessionID)
      return info?.time.idle !== undefined && (info.time.viewed === undefined || info.time.idle > info.time.viewed)
    }
    const family = (sessionID: string) => {
      const session = root(sessionID)
      const members = data.session.family(session)
      return members.includes(session) ? members : [session, ...members]
    }
    const current = () => (route.data.type === "session" ? root(route.data.sessionID) : undefined)

    createSessionRetention({
      session: data.session,
      current: () =>
        route.data.type === "session" && route.data.sessionID !== "dummy" ? route.data.sessionID : undefined,
      // Keep the active session plus 2 recently visited sessions hydrated.
      keep: () => [],
      limit: 3,
    })
    createEffect(
      on(current, (_next, previous) => {
        if (previous !== undefined) scheduleNativeHeapTrim()
      }),
    )

    const status = (sessionID: string) => {
      const session = root(sessionID)
      const members = family(session)
      return {
        attention: members.some((id) => (data.session.permission.list(id)?.length ?? 0) > 0)
          ? ("permission" as const)
          : members.some((id) => (data.session.form.list(id)?.length ?? 0) > 0)
            ? ("question" as const)
            : (false as const),
        // Parked synthetic context (user shells, plan reminders) stays pending without execution; only work counts as busy.
        busy: members.some(
          (id) =>
            data.session.status(id) === "running" ||
            data.session.pending.list(id).some((item) => item.type !== "synthetic"),
        ),
      }
    }

    createProgramStatus({
      renderer,
      sessions: () => {
        const viewed = route.data.type === "session" && route.data.sessionID !== "dummy" ? current() : undefined
        if (!viewed) return []
        const session = status(viewed)
        if (session.attention)
          return [
            {
              id: viewed,
              title: title(viewed),
              state: "blocked",
              kind: session.attention,
              message: session.attention === "permission" ? "Permission needs input" : "Input needs response",
            } satisfies PendingSession,
          ]
        if (session.busy) return [{ id: viewed, title: title(viewed), state: "working" } satisfies PendingSession]
        return []
      },
    })

    // Viewed state is server-global: report what this client's user has seen while focused.
    const acknowledged = new Map<string, number>()
    const [viewRetry, setViewRetry] = createSignal(0)
    let viewRetryTimer: ReturnType<typeof setTimeout> | undefined
    let viewRetryAttempt = 0
    onCleanup(() => clearTimeout(viewRetryTimer))
    createEffect(() => {
      viewRetry()
      if (focused() !== true) return
      if (route.data.type !== "session" || route.data.sessionID === "dummy") return
      const sessionID = root(route.data.sessionID)
      const idle = data.session.get(sessionID)?.time.idle
      if (idle === undefined || !isUnread(sessionID) || acknowledged.get(sessionID) === idle) return
      acknowledged.set(sessionID, idle)
      void client.api.session.view({ sessionID, idle }).then(
        () => {
          clearTimeout(viewRetryTimer)
          viewRetryTimer = undefined
          viewRetryAttempt = 0
        },
        () => {
          if (acknowledged.get(sessionID) !== idle) return
          acknowledged.delete(sessionID)
          if (viewRetryTimer) return
          const delay = Math.min(VIEW_RETRY_DELAY * 2 ** viewRetryAttempt, VIEW_RETRY_MAX_DELAY)
          viewRetryAttempt++
          viewRetryTimer = setTimeout(() => {
            viewRetryTimer = undefined
            setViewRetry((value) => value + 1)
          }, delay)
        },
      )
    })

    onCleanup(
      event.on("session.deleted", (evt) => {
        const target = root(evt.data.sessionID)
        acknowledged.delete(target)
        family(target).forEach((id) => {
          scrollAnchors.delete(id)
          forgetDraft(id)
          setExpandedGroups(id, undefined)
        })
        if (current() === target) route.navigate({ type: "home" })
        else data.session.evict(target)
        scheduleNativeHeapTrim()
      }),
    )

    return {
      current,
      status,
      scrollAnchor(sessionID: string) {
        return scrollAnchors.get(sessionID)
      },
      setScrollAnchor(sessionID: string, anchor: ScrollAnchor | undefined) {
        if (anchor === undefined) {
          scrollAnchors.delete(sessionID)
          return
        }
        const existing = scrollAnchors.get(sessionID)
        if (existing && anchorKey(existing.target) === anchorKey(anchor.target) && existing.screenY === anchor.screenY)
          return
        scrollAnchors.delete(sessionID)
        scrollAnchors.set(sessionID, anchor)
        if (scrollAnchors.size > MAX_SCROLL_ANCHORS) {
          const oldest = scrollAnchors.keys().next().value
          if (oldest !== undefined) scrollAnchors.delete(oldest)
        }
      },
      groupExpanded(sessionID: string, groupID: string) {
        return expandedGroups[sessionID]?.[groupID]
      },
      setGroupExpanded(sessionID: string, groupID: string, expanded: boolean) {
        setExpandedGroups(sessionID, (current) => ({ ...current, [groupID]: expanded }))
      },
    }
  },
})
