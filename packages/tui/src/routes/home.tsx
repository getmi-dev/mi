import { Prompt, type PromptRef } from "../component/prompt"
import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js"
import { Logo } from "../component/logo"
import { useArgs } from "../context/args"
import { useRouteData } from "../context/route"
import { usePromptRef } from "../context/prompt"
import { useLocal } from "../context/local"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { useLocation } from "../context/location"
import { FormPrompt } from "./session/form"
import { Slot } from "../plugin/render"
import { useTerminalDimensions } from "@opentui/solid"
import { useStyle } from "../style/context"
import { useTheme } from "../context/theme"
import { hasConnectedProvider } from "../util/connected-provider"

export function Home() {
  const route = useRouteData("home")
  const promptRef = usePromptRef()
  const [ref, setRef] = createSignal<PromptRef | undefined>()
  const [startup, setStartup] = createSignal<string>()
  const args = useArgs()
  const local = useLocal()
  const data = useData()
  const location = useLocation()
  const dimensions = useTerminalDimensions()
  // Mi: the wordmark, tagline and placeholder come from style.toml.
  const style = useStyle().style
  const theme = useTheme()
  const keymap = Keymap.use()
  // Global MCP elicitations can arrive without a session route, so keep them reachable from Home.
  const currentLocation = () => route.location ?? data.location.default()
  const forms = createMemo(() => data.session.form.list("global", currentLocation()) ?? [])
  const showHarnessHint = createMemo(() => {
    const loc = currentLocation()
    const integrations = data.location.integration.list(loc)
    const providers = data.location.provider.list(loc)
    const models = data.location.model.list(loc)
    if (!integrations || !providers || !models) return false
    return !hasConnectedProvider({ integrations, providers, models })
  })
  let sent = false

  // Track only the route location and (when absent) the default location; location.set
  // reads other signals internally and tracking them would re-assert the route location
  // after the user overrides it with /cd. Copy the fields: navigating Home to Home reconciles
  // the route's location object in place, so tracking the object alone misses the change.
  createEffect(() => {
    const target = { ...currentLocation() }
    untrack(() => location.set(target))
  })

  const bind = (r: PromptRef | undefined) => {
    setRef(r)
    promptRef.set(r)
    if (!r || route.prompt) return
    const text = args.takePrompt()
    if (!text) return
    r.set({ text, files: [], agents: [], pasted: [] })
    setStartup(text)
  }

  createEffect(() => {
    const composer = ref()
    const prompt = route.prompt
    if (!composer || prompt?.text === undefined) return
    untrack(() => composer.set(prompt))
  })

  // Wait for everything submit needs before auto-submitting --prompt; it runs once.
  createEffect(() => {
    const r = ref()
    const text = startup()
    if (sent) return
    if (!r || !text) return
    if (!local.model.ready || !local.model.catalogReady) return
    if (!local.agent.current() || !local.model.current()) return
    if (r.current.text !== text) return
    sent = true
    r.submit()
  })

  return (
    <>
      <box
        flexGrow={1}
        alignItems={style.splash.align === "left" ? "flex-start" : "center"}
        paddingLeft={dimensions().width < 44 ? 1 : 2}
        paddingRight={dimensions().width < 44 ? 1 : 2}
      >
        <box flexGrow={1} minHeight={0} />
        <Show when={style.splash.show}>
          <box height={style.splash.art === "compact" ? 1 : 3} minHeight={0} flexShrink={1} />
          <box flexShrink={0} alignItems={style.splash.align === "left" ? "flex-start" : "center"}>
            <Logo />
            <Show when={style.splash.tagline}>
              {(tagline) => (
                <box
                  alignItems={style.splash.align === "left" ? "flex-start" : "center"}
                  marginTop={style.splash.art === "compact" ? 0 : 1}
                >
                  <For each={tagline().split("\n")}>
                    {(line) => <text fg={theme.text.muted}>{line}</text>}
                  </For>
                </box>
              )}
            </Show>
          </box>
          <box height={1} flexShrink={0} />
        </Show>
        <box
          width="100%"
          maxWidth={style.splash.show && style.splash.align === "center" ? 75 : undefined}
          zIndex={1000}
          paddingTop={style.splash.show ? 1 : 0}
          flexShrink={0}
          position="relative"
        >
          <Prompt ref={bind} showPlaceholder disabled={forms().length > 0} />
        </box>
        <Show when={showHarnessHint()}>
          <box
            id="home.getting-started"
            paddingTop={1}
            flexShrink={0}
            onMouseUp={() => keymap.dispatch("provider.connect")}
          >
            <text fg={theme.text.muted} wrapMode="word">
              No harnesses connected · run <span style={{ fg: theme.text.base }}>/harnesses</span> to sign in
            </text>
          </box>
        </Show>
        <Show when={style.splash.show}>
          <box flexGrow={1} minHeight={0} />
        </Show>
      </box>
      <box width="100%" flexShrink={0}>
        <Slot path="home.footer" />
      </box>
      <Show when={forms()[0]?.id} keyed>
        {(_) => {
          const form = forms()[0]
          return form ? (
            <box position="absolute" zIndex={2000} left={0} right={0} bottom={1} paddingLeft={2} paddingRight={2}>
              <box width="100%">
                <FormPrompt form={form} />
              </box>
            </box>
          ) : null
        }}
      </Show>
    </>
  )
}
