import { type DialogContext } from "./dialog"
import { DialogSelect, DialogSelectChoice } from "./dialog-select"
import { createStore } from "solid-js/store"
import { createMemo, createSignal } from "solid-js"

export type ExportFormat = "markdown" | "json"
export type ExportLocation = "project" | "temp"

export type DialogExportOptionsProps = {
  defaultThinking: boolean
  onConfirm?: (options: {
    action: "copy" | "export"
    format: ExportFormat
    location?: ExportLocation
    thinking: boolean
    tools: boolean
    sanitize: boolean
  }) => void
  onCancel?: () => void
}

type Row = "format" | "location" | "thinking" | "tools" | "sanitize"

/** Export options as a list of values: ↑/↓ moves, ←/→ or space changes. */
export function DialogExportOptions(props: DialogExportOptionsProps) {
  const [store, setStore] = createStore({
    format: "markdown" as ExportFormat,
    location: "project" as ExportLocation,
    thinking: props.defaultThinking,
    tools: true,
    sanitize: false,
  })
  const [selected, setSelected] = createSignal<Row>("format")

  const confirm = (action: "copy" | "export") =>
    props.onConfirm?.({
      action,
      format: store.format,
      location: store.location,
      thinking: store.thinking,
      tools: store.tools,
      sanitize: store.sanitize,
    })

  const change = (row: Row) => {
    if (row === "format") return setStore("format", store.format === "markdown" ? "json" : "markdown")
    if (row === "location") return setStore("location", store.location === "project" ? "temp" : "project")
    setStore(row, !store[row])
  }

  const include = (value: boolean) => (value ? "include" : "exclude")
  const options = createMemo(() => [
    {
      title: "Format",
      value: "format" as Row,
      onSelect: () => change("format"),
      footerOverhang: 2,
      footer: <DialogSelectChoice value={store.format} active={selected() === "format"} />,
    },
    {
      title: "Location",
      value: "location" as Row,
      onSelect: () => change("location"),
      footerOverhang: 2,
      footer: <DialogSelectChoice value={store.location} active={selected() === "location"} />,
    },
    ...(store.format === "markdown"
      ? [
          {
            title: "Thinking",
            value: "thinking" as Row,
            onSelect: () => change("thinking"),
            category: "Options",
            footerOverhang: 2,
            footer: <DialogSelectChoice value={include(store.thinking)} active={selected() === "thinking"} />,
          },
          {
            title: "Tools",
            value: "tools" as Row,
            onSelect: () => change("tools"),
            category: "Options",
            footerOverhang: 2,
            footer: <DialogSelectChoice value={include(store.tools)} active={selected() === "tools"} />,
          },
        ]
      : [
          {
            title: "Sanitize",
            value: "sanitize" as Row,
            onSelect: () => change("sanitize"),
            category: "Options",
            footerOverhang: 2,
            footer: <DialogSelectChoice value={store.sanitize ? "on" : "off"} active={selected() === "sanitize"} />,
          },
        ]),
  ])

  return (
    <DialogSelect
      title="Export session"
      renderFilter={false}
      options={options()}
      onMove={(option) => setSelected(option.value)}
      actions={[
        {
          command: "dialog.export.copy",
          title: "copy",
          bind: "c",
          selection: "none",
          group: "primary",
          onTrigger: () => confirm("copy"),
        },
      ]}
      footerHints={[{ title: "save to file", label: "enter", group: "primary" }]}
      bindings={[
        { bind: "left", title: "Previous value", group: "Dialog", run: () => change(selected()) },
        { bind: "right", title: "Next value", group: "Dialog", run: () => change(selected()) },
        { bind: "space", title: "Change export option", group: "Dialog", run: () => change(selected()) },
        { bind: "return", title: "Save to file", group: "Dialog", run: () => confirm("export") },
      ]}
    />
  )
}

DialogExportOptions.show = (dialog: DialogContext, defaultThinking: boolean) => {
  return new Promise<{
    action: "copy" | "export"
    format: ExportFormat
    location?: ExportLocation
    thinking: boolean
    tools: boolean
    sanitize: boolean
  } | null>((resolve) => {
    dialog.replace(
      () => (
        <DialogExportOptions
          defaultThinking={defaultThinking}
          onConfirm={(options) => resolve(options)}
          onCancel={() => resolve(null)}
        />
      ),
      () => resolve(null),
    )
  })
}
