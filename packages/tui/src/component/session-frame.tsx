import { createSignal } from "solid-js"
import { InteractivityProvider } from "../context/interactivity"
import { Session } from "../routes/session"

export function SessionFrame(props: { sessionID: string }) {
  const [sessionWidth, setSessionWidth] = createSignal<number>()

  return (
    <box
      id="session-pane"
      flexGrow={1}
      flexBasis={0}
      minWidth={0}
      minHeight={0}
      position="relative"
      height="100%"
      onSizeChange={function () {
        setSessionWidth(this.width)
      }}
    >
      <InteractivityProvider enabled={true}>
        <Session width={sessionWidth()} />
      </InteractivityProvider>
    </box>
  )
}
