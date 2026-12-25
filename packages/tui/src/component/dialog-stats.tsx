// Mi: `/stats`, where agent hours and money go, from Mi's local database (`mi stats` in a dialog). The host formats
// each tab and the full Markdown summary; the dialog switches tabs, period and project, scrolls, and copies Markdown.
import type { ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createResource, createSignal, For, Show } from "solid-js"
import { useConfig } from "../config"
import { useClient } from "../context/client"
import { useClipboard } from "../context/clipboard"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { getScrollAcceleration } from "../util/scroll"

const PERIODS = ["7d", "30d", "all"] as const
const PERIOD_NAMES: Record<(typeof PERIODS)[number], string> = { "7d": "7 days", "30d": "30 days", all: "all time" }

const TABS = [
  { id: "overview", label: "Overview", key: "1" },
  { id: "tools", label: "Tools & Skills", key: "2" },
  { id: "agents", label: "Agents", key: "3" },
  { id: "quality", label: "Quality & Friction", key: "4" },
] as const
type TabId = (typeof TABS)[number]["id"]

interface StatsResponse {
  readonly text: string
  readonly markdown: string
  readonly tabs?: Partial<Record<TabId, string>>
}

export function DialogStats() {
  const client = useClient()
  const clipboard = useClipboard()
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const config = useConfig().data
  const [period, setPeriod] = createSignal<(typeof PERIODS)[number]>("30d")
  const [project, setProject] = createSignal(false)
  const [tab, setTab] = createSignal<TabId>("overview")
  const [copied, setCopied] = createSignal(false)
  let scroll: ScrollBoxRenderable | undefined

  dialog.setSize("xlarge")

  const [stats] = createResource(
    () => ({ period: period(), project: project() }),
    (input) =>
      client.api.rpc
        .call({ rpcID: "mi.host", method: "stats", input: input as never })
        .then((response) => response.output as StatsResponse),
  )

  const selectTab = (next: TabId) => {
    setTab(next)
    scroll?.scrollTo(0)
  }
  const stepTab = (delta: number) => {
    const idx = TABS.findIndex((item) => item.id === tab())
    const next = TABS[(idx + delta + TABS.length) % TABS.length]!
    selectTab(next.id)
  }
  const cycle = () => {
    setCopied(false)
    setPeriod((current) => PERIODS[(PERIODS.indexOf(current) + 1) % PERIODS.length]!)
    scroll?.scrollTo(0)
  }
  const toggleProject = () => {
    setCopied(false)
    setProject((current) => !current)
    scroll?.scrollTo(0)
  }
  const copy = () => {
    const markdown = stats()?.markdown
    if (!markdown) return
    void clipboard
      .write(markdown)
      .then(() => setCopied(true))
      .catch(toast.error)
  }

  const activeText = (value: StatsResponse) => (value.tabs?.[tab()] ?? value.text).trimEnd()

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "escape", title: "Close", group: "Dialog", run: () => dialog.clear() },
      { bind: "tab", title: "Next period", group: "Dialog", run: cycle },
      { bind: "p", title: "This project or all", group: "Dialog", run: toggleProject },
      { bind: "c", title: "Copy as Markdown", group: "Dialog", run: copy },
    ],
  }))

  useKeyboard((event) => {
    if (event.name === "left" || event.name === "h") return stepTab(-1)
    if (event.name === "right" || event.name === "l") return stepTab(1)
    if (event.name === "1") return selectTab("overview")
    if (event.name === "2") return selectTab("tools")
    if (event.name === "3") return selectTab("agents")
    if (event.name === "4") return selectTab("quality")
    if (event.name === "up" || event.name === "k") return scroll?.scrollBy(-1)
    if (event.name === "down" || event.name === "j") return scroll?.scrollBy(1)
    if (event.name === "pageup") return scroll?.scrollBy(-20)
    if (event.name === "pagedown") return scroll?.scrollBy(20)
    if (event.name === "home") return scroll?.scrollTo(0)
    if (event.name === "end" && scroll) return scroll.scrollTo(scroll.scrollHeight)
  })

  const actions = () => [
    { title: "section", key: "←/→", onTrigger: () => stepTab(1) },
    { title: PERIOD_NAMES[period()], key: "tab", onTrigger: cycle },
    { title: project() ? "this project" : "all projects", key: "p", onTrigger: toggleProject },
    copied()
      ? { title: "✓ copied", color: theme.text.feedback.success.base, onTrigger: copy }
      : { title: "copy markdown", key: "c", onTrigger: copy },
  ]

  return (
    <DialogLayout
      header={<DialogHeader title="Stats" />}
      footer={{ actions: { primary: actions() } }}
    >
      <box flexDirection="row" gap={1} marginBottom={1}>
        <For each={TABS}>
          {(item) => {
            const active = () => tab() === item.id
            return (
              <box
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={active() ? theme.background.selection : undefined}
                onMouseUp={() => selectTab(item.id)}
              >
                <text fg={active() ? theme.text.selection : theme.text.muted}>
                  {`${item.key} ${item.label}`}
                </text>
              </box>
            )
          }}
        </For>
      </box>
      <Show
        when={stats()}
        fallback={
          <text fg={stats.error ? theme.text.feedback.error.base : theme.text.muted} wrapMode="word">
            {stats.error ? `Stats unavailable: ${stats.error instanceof Error ? stats.error.message : String(stats.error)}` : "Loading…"}
          </text>
        }
      >
        {(value) => (
          <scrollbox
            ref={(element: ScrollBoxRenderable) => (scroll = element)}
            maxHeight={28}
            contentOptions={{ minHeight: 0 }}
            scrollbarOptions={{ visible: false }}
            scrollAcceleration={getScrollAcceleration(config)}
          >
            <text fg={theme.text.base} wrapMode="none">
              {activeText(value())}
            </text>
          </scrollbox>
        )}
      </Show>
      <text fg={theme.text.muted}>Local only: read from Mi's database on this machine, sent nowhere.</text>
    </DialogLayout>
  )
}
