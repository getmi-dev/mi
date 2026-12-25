import { Plugin } from "@opencode/plugin/tui"
import { createMemo, Show } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { useWorkingDirectoryActions } from "../../ui/working-directory-actions"
import { usePromptMove } from "../../component/prompt/move"
import { hasConnectedProvider } from "../../util/connected-provider"
import { formatWorkspaceFooter, useSidebarWidth } from "../../util/sidebar"
import { PullRequestIndicator, pullRequestWidth, usePullRequest } from "../../component/pr-indicator"

export function SidebarOnboarding(props: { context: Plugin.Context; sessionID: string }) {
  const dimensions = useTerminalDimensions()
  const [onboarding, updateOnboarding] = props.context.storage.store("getting-started", {
    initial: { dismissed: false },
  })
  const session = createMemo(() => props.context.data.session.get(props.sessionID))
  const showOnboarding = createMemo(() => {
    if (dimensions().height < 22) return false
    const location = session()?.location ?? props.context.location
    const integrations = props.context.data.location.integration.list(location)
    const providers = props.context.data.location.provider.list(location)
    const models = props.context.data.location.model.list(location)
    if (!integrations || !providers || !models) return false
    return !onboarding.dismissed && !hasConnectedProvider({ integrations, providers, models })
  })

  return (
    <Show when={showOnboarding()}>
      <box
        id="sidebar.footer.getting-started"
        backgroundColor={props.context.theme.background.raised.high}
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="column"
        gap={1}
      >
        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={props.context.theme.text.base}>
            <b>⬖ Getting started</b>
          </text>
          <text
            id="sidebar.footer.getting-started.dismiss"
            fg={props.context.theme.text.muted}
            onMouseUp={() => {
              void updateOnboarding((draft) => {
                draft.dismissed = true
              }).catch((error) => console.error("Failed to dismiss sidebar onboarding", error))
            }}
          >
            ✕
          </text>
        </box>
        <text fg={props.context.theme.text.muted}>
          Mi drives the coding agents you already use. Sign in with each harness's CLI to see its models here.
        </text>
      </box>
    </Show>
  )
}

export function SidebarFooter(props: { context: Plugin.Context; sessionID: string }) {
  const theme = props.context.theme
  const width = useSidebarWidth()
  const session = createMemo(() => props.context.data.session.get(props.sessionID))
  const move = usePromptMove({
    projectID: () => session()?.projectID,
    sessionID: () => props.sessionID,
  })
  const actions = useWorkingDirectoryActions({
    directory: () => props.context.location?.directory,
    onMove: () => void move.open(),
  })
  const branch = createMemo(() =>
    props.context.location ? props.context.data.location.vcs.info(props.context.location)?.branch.current : undefined,
  )
  const pullRequest = usePullRequest(() => props.sessionID, branch)
  const workspace = createMemo(() => {
    const dir = props.context.location?.directory
    if (!dir) return undefined
    return formatWorkspaceFooter(dir, branch(), width(), pullRequestWidth(pullRequest()))
  })

  return (
    <box flexDirection="column" gap={1}>
      <SidebarOnboarding context={props.context} sessionID={props.sessionID} />
      <Show when={workspace()}>
        {(value) => (
          <box
            id="sidebar.footer.location"
            flexDirection="row"
            justifyContent="space-between"
            gap={1}
            backgroundColor={actions.hovered() ? theme.background?.raised?.high : undefined}
            onMouseOver={actions.onMouseOver}
            onMouseOut={actions.onMouseOut}
            onMouseUp={actions.onMouseUp}
          >
            <text fg={theme.text.base} flexShrink={0} wrapMode="none">
              {value().name}
            </text>
            <Show when={value().branch || pullRequest()}>
              <box flexDirection="row" flexShrink={0}>
                <Show when={value().branch}>
                  {(name) => (
                    <text
                      fg={actions.hovered() ? theme.text.base : theme.text.muted}
                      flexShrink={0}
                      wrapMode="none"
                    >
                      {name()}
                    </text>
                  )}
                </Show>
                <PullRequestIndicator pr={pullRequest()} />
              </box>
            </Show>
          </box>
        )}
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "mi.sidebar.footer",
  setup(context) {
    // Append keeps the path open to additive plugin claims; an external
    // replace still takes the boundary over.
    context.ui.slot({
      append: "sidebar.footer",
      render: (props) => <SidebarFooter context={context} sessionID={props.sessionID} />,
    })
  },
})
