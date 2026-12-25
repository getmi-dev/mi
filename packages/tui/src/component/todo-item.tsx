import { TextAttributes } from "@opentui/core"
import type { ResolvedTheme } from "@opencode/theme/tui"
import { type Todo } from "../util/todo"
import { useStyle } from "../style/context"
import { iconSet } from "../style/icons"

export function TodoItem(props: { theme: ResolvedTheme; todo: Todo }) {
  // Mi: todo markers from style.toml [icons].
  const style = useStyle().style
  const marker = () => {
    const icons = iconSet(style.icons)
    if (props.todo.status === "completed") return icons.todo_done
    if (props.todo.status === "in_progress") return icons.todo_active
    if (props.todo.status === "cancelled") return icons.todo_cancelled
    return icons.todo_pending
  }
  const fg = () => {
    if (props.todo.status === "in_progress") return props.theme.text.feedback.warning.base
    if (props.todo.status === "cancelled") return props.theme.text.faint
    return props.theme.text.muted
  }

  return (
    <box flexDirection="row" gap={0}>
      <text flexShrink={0} fg={fg()}>
        {marker()}{" "}
      </text>
      <text
        flexGrow={1}
        wrapMode="word"
        fg={fg()}
        attributes={props.todo.status === "cancelled" ? TextAttributes.STRIKETHROUGH : undefined}
      >
        {props.todo.content}
      </text>
    </box>
  )
}
