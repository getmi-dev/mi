import { createMemo } from "solid-js"
import { useTuiPaths } from "../../context/runtime"
import { useTheme } from "../../context/theme"
import { useRoute } from "../../context/route"
import { Locale } from "../../util/locale"
import { abbreviateHome } from "../../util/path-format"
import { SessionQuestion } from "./permission"

export function SessionLocationMissing(props: { directory: string; projectID: string; sessionID: string }) {
  const route = useRoute()
  return <SessionLocationUnavailable directory={props.directory} onReturn={() => route.navigate({ type: "home" })} />
}

export function SessionLocationUnavailable(props: { directory: string; onReturn: () => void }) {
  const paths = useTuiPaths()
  const theme = useTheme()
  const directory = createMemo(() => Locale.truncateMiddle(abbreviateHome(props.directory, paths.home), 72))

  return (
    <SessionQuestion
      id="session.location-missing"
      group="Session recovery"
      choicesLabel="Recovery actions"
      instance={props.directory}
      title="Session location unavailable"
      body={
        <box paddingLeft={1} gap={1}>
          <text fg={theme.text.muted}>{directory()}</text>
          <text fg={theme.text.base}>This session's directory is no longer available on disk.</text>
        </box>
      }
      options={{ home: "Return home" }}
      onSelect={props.onReturn}
    />
  )
}
