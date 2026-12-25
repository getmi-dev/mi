// Mi: the `#123` next to the branch in the footer when the session's branch has an open PR (`git.forge` !== `"off"`). The
// host looks it up with `gh` once per branch and caches it; a window asks again when the branch changes, when the
// session's turn ends (the agent's `pull_request` tool) and after `/pr`.
import { createEffect, createSignal, on, Show } from "solid-js"
import { useRenderer } from "@opentui/solid"
import { openUrl } from "@opencode/util/open"
import { useConfig } from "../config"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useTheme } from "../context/theme"

export type PullRequest = { number: number; url: string }

const [version, setVersion] = createSignal(0)
/** Asks every footer again, after `/pr` opened a PR. */
export const refreshPullRequest = () => setVersion((value) => value + 1)

export function usePullRequest(sessionID: () => string | undefined, branch: () => string | undefined) {
  const client = useClient()
  const config = useConfig()
  const data = useData()
  // Tagged with its session and branch, so a switch never shows the previous branch's PR.
  const [pr, setPr] = createSignal<{ session: string; branch: string; pr?: PullRequest }>()
  createEffect(
    on(
      () => {
        // Opted out of forge integration: never ask the host.
        const forge = config.data.git?.forge ?? "auto"
        if (forge === "off") return undefined
        const session = sessionID()
        const name = branch()
        if (!session || !name || data.session.status(session) !== "idle") return undefined
        return JSON.stringify([session, name, forge, version()])
      },
      (key) => {
        if (!key) return
        const [session, branch] = JSON.parse(key) as [string, string]
        void client.api.rpc
          .call({ rpcID: "mi.host", method: "git.pr", input: { session } as never })
          .then((response) => setPr({ session, branch, pr: (response.output as { pr?: PullRequest | null }).pr ?? undefined }))
          .catch(() => setPr({ session, branch }))
      },
    ),
  )
  return () => {
    if (config.data.git?.forge === "off") return undefined
    const current = pr()
    return current && current.session === sessionID() && current.branch === branch() ? current.pr : undefined
  }
}

/** Columns the indicator takes, to keep room for it when truncating the path. */
export const pullRequestWidth = (pr: PullRequest | undefined) => (pr ? ` #${pr.number}`.length : 0)

export function PullRequestIndicator(props: { pr: PullRequest | undefined }) {
  const renderer = useRenderer()
  const theme = useTheme()
  return (
    <Show when={props.pr}>
      {(pr) => (
        <text
          fg={theme.text.muted}
          flexShrink={0}
          wrapMode="none"
          onMouseUp={() => {
            if (renderer.capabilities?.remote === true) return
            void openUrl(pr().url).catch(() => {})
          }}
        >
          {" "}
          <a href={pr().url}>#{pr().number}</a>
        </text>
      )}
    </Show>
  )
}
