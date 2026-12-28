import { RGBA, TextAttributes, type BoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, For, Show, type JSX } from "solid-js"
import { useTheme } from "../../context/theme"
import { Locale } from "../../util/locale"
import { stringWidth } from "../../util/string-width"
import { FOOTER_ITEMS } from "../../style/schema"

type Item = (typeof FOOTER_ITEMS)[number]

export function PromptMetadataRow(props: {
  mode: "normal" | "shell"
  agent?: string
  auto: boolean
  model: string
  provider: string
  variant?: string
  /** Mi: the session's permission mode, e.g. "accept edits". */
  runtime?: string
  /** What the workspace's limits leave for the model, once it is running low. */
  limit?: { readonly text: string; readonly danger: boolean }
  muted: boolean
  highlight: RGBA
  agentAlpha: number
  modelAlpha: number
  variantAlpha: number
  /** Mi: style.toml [prompt] footer items in order, and the separator between them. */
  items?: readonly Item[]
  separator?: string
}) {
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  const items = () => props.items ?? FOOTER_ITEMS
  const separator = () => props.separator ?? "·"
  // The row's own width once laid out: beside the session tabs the prompt is narrower than the terminal.
  const [measured, setMeasured] = createSignal<number>()
  const layout = createMemo(() => {
    if (props.mode === "shell") return { agent: props.agent ?? "Shell", model: "" } as Layout
    return promptMetadataLayout({
      width: measured() ?? Math.max(0, dimensions().width - (dimensions().width < 44 ? 9 : 13)),
      terminalWidth: dimensions().width,
      agent: items().includes("agent") ? (props.agent ?? "") : "",
      auto: items().includes("auto") && props.auto,
      model: items().includes("model") ? props.model : "",
      provider: items().includes("harness") ? props.provider : "",
      variant: items().includes("effort") ? props.variant : undefined,
      runtime: items().includes("mode") ? props.runtime : undefined,
      limit: items().includes("limits") ? props.limit?.text : undefined,
      items: items(),
      separator: separator(),
    })
  })

  const hasItem = (item: Item, value: Layout) => {
    switch (item) {
      case "agent":
        return Boolean(value.agent)
      case "auto":
        return Boolean(value.auto)
      case "model":
        return Boolean(value.model)
      case "harness":
        return Boolean(value.provider)
      case "effort":
        return Boolean(value.variant)
      case "mode":
        return Boolean(value.runtime)
      case "limits":
        return Boolean(value.limit && props.limit)
    }
  }

  // Mi: iterate primitive item IDs so <For> reuses <text> nodes across resizes and metadata updates.
  const visibleItems = createMemo(() => {
    const value = layout()
    return items().filter((item) => hasItem(item, value))
  })

  const renderItem = (item: Item): JSX.Element => {
    switch (item) {
      case "agent":
        return <text fg={fade(props.highlight, props.agentAlpha)}>{layout().agent}</text>
      case "auto":
        return <text fg={fade(theme.text.muted, props.agentAlpha)}>auto</text>
      case "model":
        return (
          <text
            flexShrink={1}
            minWidth={0}
            wrapMode="none"
            truncate
            fg={fade(props.muted ? theme.text.muted : theme.text.base, props.modelAlpha)}
          >
            {layout().model}
          </text>
        )
      case "harness":
        return (
          <text flexShrink={0} fg={fade(theme.text.muted, props.modelAlpha)}>
            {layout().provider}
          </text>
        )
      case "effort":
        return (
          <text
            flexShrink={0}
            fg={fade(theme.text.feedback.warning.base, props.variantAlpha)}
            attributes={TextAttributes.BOLD}
          >
            {layout().variant}
          </text>
        )
      case "mode":
        return (
          <text flexShrink={0} wrapMode="none" fg={fade(theme.text.muted, props.modelAlpha)}>
            {layout().runtime}
          </text>
        )
      case "limits":
        return (
          <text
            flexShrink={0}
            marginLeft={1}
            wrapMode="none"
            fg={fade(props.limit?.danger ? theme.text.feedback.error.base : theme.text.muted, props.modelAlpha)}
          >
            {layout().limit}
          </text>
        )
    }
  }

  return (
    <box
      flexDirection="row"
      gap={1}
      flexGrow={1}
      flexShrink={1}
      minWidth={0}
      onSizeChange={function (this: BoxRenderable) {
        setMeasured(this.width)
      }}
    >
      {/* Mi: gate normal visibility on visibleItems() so hiding agent/model keeps other footer items visible. */}
      <Show
        when={props.mode === "shell" ? Boolean(layout().agent) : Boolean(props.agent) && visibleItems().length > 0}
        fallback={<box height={1} />}
      >
        <Show
          when={props.mode === "normal"}
          fallback={<text fg={fade(props.highlight, props.agentAlpha)}>{layout().agent}</text>}
        >
          {/* "auto" and the limit follow the item before them without a separator, as upstream draws them. */}
          <For each={visibleItems()}>
            {(item, index) => (
              <>
                <Show when={index() > 0 && item !== "auto" && item !== "limits" && separator()}>
                  <text flexShrink={0} fg={fade(theme.text.muted, props.modelAlpha)}>
                    {separator()}
                  </text>
                </Show>
                {renderItem(item)}
              </>
            )}
          </For>
        </Show>
      </Show>
    </box>
  )
}

function fade(color: RGBA, alpha: number) {
  return RGBA.fromValues(color.r, color.g, color.b, color.a * alpha)
}

type Layout = {
  agent?: string
  auto?: boolean
  model: string
  provider?: string
  variant?: string
  runtime?: string
  limit?: string
}

function promptMetadataLayout(input: {
  width: number
  terminalWidth: number
  agent: string
  auto?: boolean
  model: string
  provider: string
  variant?: string
  runtime?: string
  limit?: string
  items: readonly Item[]
  separator: string
}) {
  const agent = input.terminalWidth < 44 ? undefined : input.agent
  const provider = input.terminalWidth < 44 ? "" : input.provider
  // Avoid repeating the harness name when the model's display name already starts with `<Harness> / ` (e.g. OpenCode).
  const prefix = provider ? `${provider} / ` : ""
  const model =
    prefix && input.model.toLowerCase().startsWith(prefix.toLowerCase()) ? input.model.slice(prefix.length) : input.model
  const limit = input.limit
  const selection = { variant: input.variant, runtime: input.runtime, limit }
  const candidates: Layout[] = [
    { agent, auto: input.auto, model, provider, ...selection },
    { agent, model, provider, ...selection },
    { agent, model: input.model, ...selection },
  ]
  const measure = (layout: Layout) => stringWidth(text(layout, input.items, input.separator))
  const fit = candidates.find((candidate) => measure(candidate) <= input.width)
  if (fit) return fit

  const rest = measure({ ...candidates[2]!, model: "" })
  return {
    agent,
    model: Locale.truncateWidth(input.model, Math.max(9, input.width - rest - 2)).replace(/\s+…$/, "…"),
    ...selection,
  }
}

function text(input: Layout, items: readonly Item[], separator: string) {
  const values: Record<Item, string | undefined> = {
    agent: input.agent,
    auto: input.auto ? "auto" : undefined,
    model: input.model,
    harness: input.provider,
    effort: input.variant,
    mode: input.runtime,
    limits: input.limit ? ` ${input.limit}` : undefined,
  }
  const parts: string[] = []
  for (const item of items) {
    const value = values[item]
    if (!value) continue
    if (parts.length > 0 && item !== "auto" && item !== "limits" && separator) parts.push(separator)
    parts.push(value)
  }
  return parts.join(" ")
}
