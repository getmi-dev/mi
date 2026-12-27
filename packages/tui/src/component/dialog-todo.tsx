import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, For, Show } from "solid-js"
import { useConfig } from "../config"
import { useData } from "../context/data"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout } from "../ui/dialog"
import { getScrollAcceleration } from "../util/scroll"
import { sessionTodos } from "../util/todo"
import { TodoItem } from "./todo-item"

export function DialogTodo(props: { sessionID: string }) {
  const data = useData()
  const theme = useTheme().surface("dialog")
  const config = useConfig().data
  const dimensions = useTerminalDimensions()

  const list = createMemo(() =>
    sessionTodos(
      data.session.message.list(props.sessionID),
      data.session.get(props.sessionID)?.revert?.messageID,
    ),
  )
  const completed = createMemo(() => list().filter((item) => item.status === "completed").length)
  const scrollAcceleration = createMemo(() => getScrollAcceleration(config))
  const height = createMemo(() => Math.max(1, Math.min(list().length, Math.max(4, dimensions().height - 10), 16)))

  return (
    <DialogLayout
      id="dialog.todo"
      header={
        <DialogHeader
          titleView={
            <box flexDirection="row" gap={1}>
              <text fg={theme.text.base}>Todos</text>
              <Show when={list().length > 0}>
                <text fg={theme.text.muted}>
                  {completed()}/{list().length}
                </text>
              </Show>
            </box>
          }
        />
      }
    >
      <Show when={list().length > 0} fallback={<text fg={theme.text.muted}>No todos in this session.</text>}>
        <scrollbox
          focused
          height={height()}
          scrollAcceleration={scrollAcceleration()}
          horizontalScrollbarOptions={{ visible: false }}
          verticalScrollbarOptions={{ visible: false }}
        >
          <box flexDirection="column">
            <For each={list()}>{(item) => <TodoItem theme={theme} todo={item} />}</For>
          </box>
        </scrollbox>
      </Show>
    </DialogLayout>
  )
}
