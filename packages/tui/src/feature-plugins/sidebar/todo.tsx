import { Plugin } from "@opencode/plugin/tui"
import { createMemo, For, Show } from "solid-js"
import { TodoItem } from "../../component/todo-item"
import { sessionTodos } from "../../util/todo"

export function SidebarTodo(props: { context: Plugin.Context; sessionID: string }) {
  const [view, updateView] = props.context.storage.store("view", { initial: { open: true } })
  const theme = props.context.theme
  const list = createMemo(() =>
    sessionTodos(
      props.context.data.session.message.list(props.sessionID),
      props.context.data.session.get(props.sessionID)?.revert?.messageID,
    ),
  )
  const completed = createMemo(() => list().filter((item) => item.status === "completed").length)

  return (
    <Show when={list().length > 0}>
      <box flexDirection="column">
        <box
          flexDirection="row"
          justifyContent="space-between"
          gap={1}
          onMouseDown={() => {
            if (list().length <= 2) return
            void updateView((draft) => {
              draft.open = !draft.open
            }).catch((error) => console.error("Failed to persist todo sidebar state", error))
          }}
        >
          <text fg={theme.text.muted} flexShrink={0}>
            <Show when={list().length > 2}>{view.open ? "▾ " : "▸ "}</Show>
            TODOS
          </text>
          <text fg={theme.text.muted} flexShrink={0} wrapMode="none">
            {completed()}/{list().length}
          </text>
        </box>
        <Show when={list().length <= 2 || view.open}>
          <For each={list()}>{(item) => <TodoItem theme={theme} todo={item} />}</For>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "mi.sidebar.todo",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <SidebarTodo context={context} sessionID={props.sessionID} />,
    })
  },
})
