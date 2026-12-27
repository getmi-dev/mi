import { createMemo, createSignal, Match, Show, Switch } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { TextAttributes } from "@opentui/core"
import type { ResolvedTheme } from "@opencode/theme/tui"
import { useData } from "../../context/data"
import { useInteractivity } from "../../context/interactivity"
import { Keymap } from "../../context/keymap"
import { useLocal } from "../../context/local"
import { useTheme } from "../../context/theme"
import { busyCounts, busyTab } from "../../routes/session/composer/tabs"
import { useStyle } from "../../style/context"
import { contextUsage, formatContextUsage } from "../../util/session"
import { stringWidth } from "../../util/string-width"

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

export type PromptFooterContext = {
  readonly theme: ResolvedTheme
  readonly data: ReturnType<typeof useData>
  readonly keymap: {
    shortcuts(id: string): readonly string[]
    dispatch(id: string, input?: string): void
  }
}

export function PromptFooter(props: {
  context?: PromptFooterContext
  sessionID?: string
  mode: "normal" | "shell"
  showDetails: boolean
  hints?: boolean
  /** Mi: current primary agent ID (e.g. "build" or "plan") for the mode-toggle hint. */
  agent?: string
  /** Mi: show active model name in the status line. */
  model?: string
  /** Mi: show context usage and cost. */
  usage?: boolean
}) {
  const theme = props.context?.theme ?? useTheme()
  const data = props.context?.data ?? useData()
  const keymap = props.context
    ? props.context.keymap
    : (() => {
        const km = Keymap.use()
        const sc = Keymap.useShortcuts()
        return {
          shortcuts: (id: string) => sc.list(id),
          dispatch: (id: string, input?: string) => km.dispatch(id, input),
        }
      })()
  const dimensions = useTerminalDimensions()
  const [liveHovered, setLiveHovered] = createSignal(false)
  const counts = createMemo(() =>
    props.sessionID ? busyCounts({ data, sessionID: props.sessionID }) : { subagents: 0 },
  )
  const subagents = createMemo(() => label(counts().subagents, "subagent"))
  const live = createMemo(() => [subagents()].filter((item): item is string => Boolean(item)))
  const status = createMemo(() => {
    const items: string[] = []
    if (props.model) items.push(props.model)
    if (props.sessionID && props.usage !== false) {
      const session = data.session.get(props.sessionID)
      if (session) {
        const usage = contextUsage(
          data.session.message.list(props.sessionID),
          data.location.model.list(session.location),
          session.revert?.messageID,
        )
        const cost = data.session.cost(props.sessionID)
        if (usage) items.push(formatContextUsage(usage.tokens, usage.percent))
        if (cost > 0) items.push(money.format(cost))
      }
    }
    return items
  })
  const interactive = useInteractivity()
  const shortcut = (id: string) => keymap.shortcuts(id)[0]
  const layout = createMemo(() => {
    const hints = props.hints !== false
    const command = hints ? shortcut("command.palette.show") : undefined
    if (status().length === 0) return { usage: false, shortcuts: hints && dimensions().width >= 44 }
    return promptFooterLayout({
      width: Math.max(0, dimensions().width - 8),
      usage: status(),
      shortcuts: command ? [`${command} commands`] : [],
    })
  })

  return (
    <Switch>
      <Match when={props.mode === "normal"}>
        <Switch>
          <Match when={live().length > 0 || status().length > 0}>
            <box flexDirection="row" flexShrink={props.showDetails && layout().usage ? 0 : 1} minWidth={0}>
              <Show when={live().length > 0}>
                <box
                  flexShrink={0}
                  onMouseOver={() => setLiveHovered(true)}
                  onMouseOut={() => setLiveHovered(false)}
                  onMouseUp={() => keymap.dispatch("session.child.first", busyTab(counts()))}
                >
                  <text
                    fg={liveHovered() ? theme.text.base : theme.text.muted}
                    wrapMode="none"
                  >
                    <Show when={shortcut("session.child.first")}>
                      {(value) => <span style={{ fg: theme.text.base }}>{value()} </span>}
                    </Show>
                    {live().join(" · ")}
                  </text>
                </box>
              </Show>
              <Show when={props.showDetails && layout().usage && status().length > 0}>
                <text fg={theme.text.muted} wrapMode="none" flexShrink={0}>
                  <Show when={live().length > 0}> · </Show>
                  {status().join(" · ")}
                </text>
              </Show>
            </box>
          </Match>
          <Match when={props.showDetails && layout().shortcuts}>
            <text
              fg={interactive() ? theme.text.base : theme.text.action.primary.disabled}
              attributes={interactive() ? 0 : TextAttributes.DIM}
              flexShrink={0}
            >
              {shortcut("mode.cycle")}{" "}
              <span style={interactive() ? { fg: theme.text.muted } : {}}>
                {props.agent === "plan" ? "build" : "plan"}
              </span>
            </text>
          </Match>
        </Switch>
        <Show when={props.showDetails && layout().shortcuts}>
          <text
            fg={interactive() ? theme.text.base : theme.text.action.primary.disabled}
            attributes={interactive() ? 0 : TextAttributes.DIM}
            wrapMode="none"
            flexShrink={0}
          >
            {shortcut("command.palette.show")}{" "}
            <span style={interactive() ? { fg: theme.text.muted } : {}}>commands</span>
          </text>
        </Show>
      </Match>
      <Match when={props.mode === "shell"}>
        <text fg={theme.text.base} flexShrink={0}>
          esc{" "}
          <span style={{ fg: theme.text.muted }}>
            {dimensions().width < 44 ? "shell" : "exit shell mode"}
          </span>
        </text>
      </Match>
    </Switch>
  )
}

export function ConnectedPromptFooter(props: {
  sessionID?: string
  mode: "normal" | "shell"
  showDetails: boolean
}) {
  const local = useLocal()
  // Mi: style.toml [prompt] status picks the model, usage and hint items.
  const style = useStyle().style
  const status = () => style.prompt.status
  return (
    <PromptFooter
      sessionID={props.sessionID}
      mode={props.mode}
      showDetails={props.showDetails}
      hints={status().includes("hints")}
      agent={local.agent.current()?.id}
      model={status().includes("model") ? local.model.parsed().model : undefined}
      usage={status().includes("usage")}
    />
  )
}

function promptFooterLayout(input: { width: number; usage: string[]; shortcuts: string[] }) {
  const usage = input.usage.join(" · ")
  const shortcuts = input.shortcuts.join(" · ")
  const available = Math.max(0, input.width - Math.min(28, Math.floor(input.width / 2)))
  if (usage && shortcuts && stringWidth(`${usage} · ${shortcuts}`) <= available) {
    return { usage: true, shortcuts: true }
  }
  if (usage && stringWidth(usage) <= available) return { usage: true, shortcuts: false }
  if (!usage && shortcuts && stringWidth(shortcuts) <= available) return { usage: false, shortcuts: true }
  return { usage: false, shortcuts: false }
}

function label(count: number, noun: string) {
  return count ? `${count} ${noun}${count === 1 ? "" : "s"}` : undefined
}
