import { createSimpleContext } from "./helper"

export type Exit = (reason?: unknown) => void

export const { use: useExit, provider: ExitProvider } = createSimpleContext({
  name: "Exit",
  init: (input: { exit: Exit }) => input.exit,
})

/** Mi: relaunches the window (`/reload`), opening the session given; absent where the TUI can't relaunch itself. */
export type Reload = (sessionID: string | undefined) => void

export const { use: useReload, provider: ReloadProvider } = createSimpleContext({
  name: "Reload",
  init: (input: { reload?: Reload }) => ({ reload: input.reload }),
})
