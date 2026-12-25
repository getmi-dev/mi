/** @jsxImportSource @opentui/solid */
import {
  BoxRenderable,
  MouseButton,
  ScrollBoxRenderable,
  TextAttributes,
  TextareaRenderable,
  type MouseEvent,
} from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { useCursorStyle } from "../../style/context"
import { Keymap } from "../../context/keymap"
import { useTheme } from "../../context/theme"
import { truncateFilePath } from "../../ui/file-path"
import {
  formatCommentRef,
  formatLineLabel,
  sortReviewComments,
  type DiffCommentLine,
  type DiffReviewComment,
} from "./diff-viewer-comments"

export function InlineCommentCard(props: {
  comment: DiffReviewComment
  compact?: boolean
  showCode?: boolean
  highlighted?: boolean
  ref?: (node: BoxRenderable) => void
  onEdit: () => void
  onDelete: () => void
}) {
  const theme = useTheme()
  const [editHovered, setEditHovered] = createSignal(false)
  const [deleteHovered, setDeleteHovered] = createSignal(false)
  const accent = () => theme.hue?.accent?.[200] ?? theme.text.action.secondary.base
  const sign = () => (props.comment.kind === "added" ? "+" : props.comment.kind === "removed" ? "-" : "")

  return (
    <box
      ref={props.ref}
      backgroundColor={theme.diff.background.context}
      paddingLeft={props.compact ? 2 : 1}
      paddingRight={1}
      paddingTop={0}
      paddingBottom={1}
      width="100%"
    >
      <box
        id={`diff-comment-${props.comment.id}`}
        backgroundColor={theme.background.raised.base}
        border={["left"]}
        borderColor={props.highlighted ? theme.text.action.primary.selected : accent()}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="column"
        width="100%"
        onMouseUp={(event: MouseEvent) => {
          if (event.button !== MouseButton.LEFT) return
          event.stopPropagation()
          props.onEdit()
        }}
      >
        <box flexDirection="row" gap={1} width="100%">
          <text fg={accent()} attributes={TextAttributes.BOLD} flexShrink={0} wrapMode="none" selectable={false}>
            {`● ${formatLineLabel(props.comment)}${sign() ? ` (${sign()})` : ""}`}
          </text>
          <Show when={props.showCode} fallback={<box flexGrow={1} minWidth={0} />}>
            <text fg={theme.text.muted} flexGrow={1} minWidth={0} wrapMode="none" truncate selectable={false}>
              {props.comment.code.trim()}
            </text>
          </Show>
          <text
            id={`diff-comment-edit-${props.comment.id}`}
            fg={editHovered() ? theme.text.base : theme.text.muted}
            flexShrink={0}
            wrapMode="none"
            selectable={false}
            onMouseOver={() => setEditHovered(true)}
            onMouseOut={() => setEditHovered(false)}
            onMouseUp={(event: MouseEvent) => {
              if (event.button !== MouseButton.LEFT) return
              event.stopPropagation()
              props.onEdit()
            }}
          >
            edit
          </text>
          <text
            id={`diff-comment-delete-${props.comment.id}`}
            fg={deleteHovered() ? theme.text.feedback.error.base : theme.text.muted}
            flexShrink={0}
            wrapMode="none"
            selectable={false}
            onMouseOver={() => setDeleteHovered(true)}
            onMouseOut={() => setDeleteHovered(false)}
            onMouseUp={(event: MouseEvent) => {
              if (event.button !== MouseButton.LEFT) return
              event.stopPropagation()
              props.onDelete()
            }}
          >
            delete
          </text>
        </box>
        <text fg={theme.text.base} wrapMode="word">
          {props.comment.body}
        </text>
      </box>
    </box>
  )
}

export function InlineCommentComposer(props: {
  line: DiffCommentLine
  existing?: DiffReviewComment
  compact?: boolean
  ref?: (node: BoxRenderable) => void
  onSave: (body: string) => void
  onCancel: () => void
  onDelete?: () => void
}) {
  const renderer = useRenderer()
  const theme = useTheme()
  const cursorStyle = useCursorStyle()
  const [textareaTarget, setTextareaTarget] = createSignal<TextareaRenderable>()
  const [saveHovered, setSaveHovered] = createSignal(false)
  const [deleteHovered, setDeleteHovered] = createSignal(false)
  const [cancelHovered, setCancelHovered] = createSignal(false)
  const accent = () => theme.hue?.accent?.[200] ?? theme.text.action.secondary.base
  let textarea: TextareaRenderable | undefined

  const submit = () => {
    props.onSave(textarea?.plainText ?? "")
  }

  Keymap.createLayer(() => ({
    target: textareaTarget,
    enabled: textareaTarget() !== undefined,
    priority: 1,
    commands: [
      {
        id: "dialog.prompt.submit",
        title: "Save diff review comment",
        group: "VCS",
        run: submit,
      },
      ...(props.existing && props.onDelete
        ? [
            {
              id: "diff.comment_delete",
              title: "Delete diff review comment",
              group: "VCS",
              run: () => props.onDelete?.(),
            },
          ]
        : []),
    ],
  }))

  Keymap.createLayer(() => ({
    priority: 1,
    commands: [
      {
        bind: "escape",
        title: "Cancel comment",
        group: "VCS",
        run: () => {
          if (renderer.getSelection()) {
            renderer.clearSelection()
            return
          }
          props.onCancel()
        },
      },
    ],
  }))

  onMount(() => {
    if (textarea && !textarea.isDestroyed) {
      textarea.focus()
      textarea.gotoLineEnd()
    }
    setTimeout(() => {
      if (!textarea || textarea.isDestroyed) return
      textarea.focus()
      textarea.gotoLineEnd()
    }, 1)
  })

  return (
    <box
      ref={props.ref}
      backgroundColor={theme.diff.background.context}
      paddingLeft={props.compact ? 2 : 1}
      paddingRight={1}
      paddingTop={0}
      paddingBottom={1}
      width="100%"
    >
      <box
        id="diff-inline-composer"
        backgroundColor={theme.background.raised.high}
        border={["left"]}
        borderColor={accent()}
        paddingLeft={1}
        paddingRight={1}
        flexDirection="column"
        gap={0}
        width="100%"
        onMouseDown={(event: MouseEvent) => {
          event.stopPropagation()
          if (textarea && !textarea.isDestroyed) textarea.focus()
        }}
      >
        <box flexDirection="row" gap={1} width="100%">
          <text fg={accent()} attributes={TextAttributes.BOLD} flexShrink={0} wrapMode="none" selectable={false}>
            {props.existing
              ? `Edit comment · ${formatCommentRef(props.line)}`
              : `Comment · ${formatCommentRef(props.line)}`}
          </text>
          <text fg={theme.text.muted} flexGrow={1} minWidth={0} wrapMode="none" truncate selectable={false}>
            {props.line.text.trim()}
          </text>
        </box>
        <textarea
          id="diff-inline-composer-input"
          height={3}
          wrapMode="word"
          ref={(val: TextareaRenderable) => {
            textarea = val
            setTextareaTarget(val)
          }}
          initialValue={props.existing?.body ?? ""}
          placeholder="Describe the change or feedback for the agent…"
          placeholderColor={theme.text.muted}
          textColor={theme.text.formfield.base}
          focusedTextColor={theme.text.formfield.base}
          cursorColor={theme.text.base}
          cursorStyle={cursorStyle()}
        />
        <box flexDirection="row" gap={2} width="100%">
          <text
            id="diff-inline-composer-save"
            fg={saveHovered() ? theme.text.base : accent()}
            attributes={TextAttributes.BOLD}
            flexShrink={0}
            wrapMode="none"
            selectable={false}
            onMouseOver={() => setSaveHovered(true)}
            onMouseOut={() => setSaveHovered(false)}
            onMouseUp={(event: MouseEvent) => {
              if (event.button !== MouseButton.LEFT) return
              event.stopPropagation()
              submit()
            }}
          >
            enter
            <span style={{ fg: saveHovered() ? theme.text.base : theme.text.muted }}> save</span>
          </text>
          <Show when={!props.compact}>
            <text fg={theme.text.muted} flexShrink={0} wrapMode="none" selectable={false}>
              shift+enter newline
            </text>
          </Show>
          <Show when={props.existing && props.onDelete}>
            <text
              id="diff-inline-composer-delete"
              fg={deleteHovered() ? theme.text.feedback.error.base : theme.text.muted}
              flexShrink={0}
              wrapMode="none"
              selectable={false}
              onMouseOver={() => setDeleteHovered(true)}
              onMouseOut={() => setDeleteHovered(false)}
              onMouseUp={(event: MouseEvent) => {
                if (event.button !== MouseButton.LEFT) return
                event.stopPropagation()
                props.onDelete?.()
              }}
            >
              ctrl+d delete
            </text>
          </Show>
          <box flexGrow={1} minWidth={0} />
          <text
            id="diff-inline-composer-cancel"
            fg={cancelHovered() ? theme.text.base : theme.text.muted}
            flexShrink={0}
            wrapMode="none"
            selectable={false}
            onMouseOver={() => setCancelHovered(true)}
            onMouseOut={() => setCancelHovered(false)}
            onMouseUp={(event: MouseEvent) => {
              if (event.button !== MouseButton.LEFT) return
              event.stopPropagation()
              props.onCancel()
            }}
          >
            esc cancel
          </text>
        </box>
      </box>
    </box>
  )
}

export function DiffViewerCommentsOverview(props: {
  comments: readonly DiffReviewComment[]
  fileOrder: readonly string[]
  inDiffFiles: ReadonlySet<string>
  mode: "sidebar" | "drawer"
  width: number
  maxHeight?: number
  selectedId?: string
  keyboardActive?: boolean
  canSendReview?: boolean
  sendShortcut?: string
  onSelect: (comment: DiffReviewComment) => void
  onEdit: (comment: DiffReviewComment) => void
  onDelete: (comment: DiffReviewComment) => void
  onSendReview?: () => void
  onClose?: () => void
}) {
  const theme = useTheme()
  const accent = () => theme.hue?.accent?.[200] ?? theme.text.action.secondary.base
  const sorted = createMemo(() => sortReviewComments(props.comments, props.fileOrder))
  const [selectedIndex, setSelectedIndex] = createSignal(0)
  const itemNodes = new Map<string, BoxRenderable>()
  let scroll: ScrollBoxRenderable | undefined

  createEffect(() => {
    const list = sorted()
    if (list.length === 0) {
      setSelectedIndex(0)
      return
    }
    const preferred = props.selectedId ? list.findIndex((item) => item.id === props.selectedId) : -1
    if (preferred !== -1) {
      setSelectedIndex(preferred)
      return
    }
    setSelectedIndex((current) => Math.max(0, Math.min(current, list.length - 1)))
  })

  const selectedComment = () => sorted()[selectedIndex()]

  createEffect(() => {
    const active = selectedComment()
    if (!active || !scroll || scroll.isDestroyed) return
    const node = itemNodes.get(active.id)
    if (!node || node.isDestroyed) return
    const top = node.y - scroll.content.y
    const bottom = top + node.height
    if (top < scroll.scrollTop) {
      scroll.scrollTo(top)
    } else if (bottom > scroll.scrollTop + scroll.viewport.height) {
      scroll.scrollTo(bottom - scroll.viewport.height)
    }
  })

  const move = (delta: -1 | 1) => {
    const list = sorted()
    if (list.length === 0) return
    const next = Math.max(0, Math.min(list.length - 1, selectedIndex() + delta))
    setSelectedIndex(next)
    const item = list[next]
    if (item) props.onSelect(item)
  }

  Keymap.createLayer(() => ({
    enabled: Boolean(props.keyboardActive),
    priority: 1,
    commands: [
      {
        bind: "up,k",
        title: "Previous review comment",
        group: "VCS",
        run: () => move(-1),
      },
      {
        bind: "down,j",
        title: "Next review comment",
        group: "VCS",
        run: () => move(1),
      },
      {
        bind: "return,e",
        title: "Edit selected review comment",
        group: "VCS",
        run: () => {
          const item = selectedComment()
          if (item) props.onEdit(item)
        },
      },
      {
        id: "diff.comment_delete",
        title: "Delete selected review comment",
        group: "VCS",
        run: () => {
          const item = selectedComment()
          if (item) props.onDelete(item)
        },
      },
      {
        id: "diff.send_review",
        title: "Send review comments to agent",
        group: "VCS",
        run: () => props.onSendReview?.(),
      },
      {
        id: "diff.comments",
        title: "Close review comments",
        group: "VCS",
        run: () => props.onClose?.(),
      },
      {
        bind: "escape,q",
        title: "Close review comments",
        group: "VCS",
        run: () => props.onClose?.(),
      },
    ],
  }))

  const grouped = createMemo(() => {
    const groups: { file: string; items: { comment: DiffReviewComment; flatIndex: number }[] }[] = []
    let flatIndex = 0
    for (const comment of sorted()) {
      const last = groups.at(-1)
      if (last && last.file === comment.file) {
        last.items.push({ comment, flatIndex })
      } else {
        groups.push({ file: comment.file, items: [{ comment, flatIndex }] })
      }
      flatIndex++
    }
    return groups
  })

  const innerWidth = () => Math.max(12, props.width - (props.mode === "drawer" ? 4 : 4))

  const listContent = () => (
    <Show
      when={sorted().length > 0}
      fallback={
        <box paddingTop={props.mode === "drawer" ? 0 : 0}>
          <text fg={theme.text.muted} wrapMode="word">
            No review comments yet. Click any diff line or press c to add one.
          </text>
        </box>
      }
    >
      <scrollbox
        id={props.mode === "drawer" ? "diff-comments-drawer-scroll" : "diff-comments-sidebar-scroll"}
        ref={(element: ScrollBoxRenderable) => (scroll = element)}
        flexGrow={1}
        minHeight={0}
        verticalScrollbarOptions={{ visible: false }}
        horizontalScrollbarOptions={{ visible: false }}
      >
        <box flexDirection="column" gap={1}>
          <For each={grouped()}>
            {(group) => {
              const outside = () => !props.inDiffFiles.has(group.file)
              return (
                <box flexDirection="column" gap={0}>
                  <box flexDirection="row" gap={1}>
                    <text fg={theme.text.muted} attributes={TextAttributes.BOLD} flexGrow={1} minWidth={0} wrapMode="none" truncate>
                      {truncateFilePath(group.file, innerWidth() - (outside() ? 15 : 0))}
                    </text>
                    <Show when={outside()}>
                      <text fg={theme.text.muted} flexShrink={0} wrapMode="none">
                        (outside diff)
                      </text>
                    </Show>
                  </box>
                  <For each={group.items}>
                    {({ comment, flatIndex }) => {
                      const [hovered, setHovered] = createSignal(false)
                      const [editHovered, setEditHovered] = createSignal(false)
                      const [deleteHovered, setDeleteHovered] = createSignal(false)
                      const active = () =>
                        props.mode === "drawer"
                          ? selectedIndex() === flatIndex
                          : props.selectedId === comment.id
                      const bg = () => {
                        if (active()) return theme.background.raised.high
                        if (hovered()) return theme.background.raised.high
                        return theme.background.raised.base
                      }
                      return (
                        <box
                          id={`diff-overview-comment-${comment.id}`}
                          ref={(node: BoxRenderable) => {
                            itemNodes.set(comment.id, node)
                            onCleanup(() => {
                              if (itemNodes.get(comment.id) === node) itemNodes.delete(comment.id)
                            })
                          }}
                          backgroundColor={bg()}
                          border={active() ? ["left"] : undefined}
                          borderColor={active() ? accent() : undefined}
                          paddingLeft={active() ? 1 : 1}
                          paddingRight={1}
                          flexDirection="column"
                          onMouseOver={() => setHovered(true)}
                          onMouseOut={() => setHovered(false)}
                          onMouseUp={(event: MouseEvent) => {
                            if (event.button !== MouseButton.LEFT) return
                            event.stopPropagation()
                            setSelectedIndex(flatIndex)
                            props.onSelect(comment)
                          }}
                        >
                          <box flexDirection="row" gap={1} width="100%">
                            <text
                              fg={active() ? theme.text.action.primary.selected : accent()}
                              attributes={TextAttributes.BOLD}
                              flexShrink={0}
                              wrapMode="none"
                              selectable={false}
                            >
                              {formatLineLabel(comment)}
                            </text>
                            <text
                              fg={theme.text.base}
                              flexGrow={1}
                              minWidth={0}
                              wrapMode="none"
                              truncate
                              selectable={false}
                            >
                              {comment.body.replace(/\s+/g, " ")}
                            </text>
                          </box>
                          <box flexDirection="row" gap={1} width="100%">
                            <text
                              fg={theme.text.muted}
                              flexGrow={1}
                              minWidth={0}
                              wrapMode="none"
                              truncate
                              selectable={false}
                            >
                              {comment.code.trim() || " "}
                            </text>
                            <text
                              id={`diff-overview-edit-${comment.id}`}
                              fg={editHovered() ? theme.text.base : theme.text.muted}
                              flexShrink={0}
                              wrapMode="none"
                              selectable={false}
                              onMouseOver={() => setEditHovered(true)}
                              onMouseOut={() => setEditHovered(false)}
                              onMouseUp={(event: MouseEvent) => {
                                if (event.button !== MouseButton.LEFT) return
                                event.stopPropagation()
                                setSelectedIndex(flatIndex)
                                props.onEdit(comment)
                              }}
                            >
                              edit
                            </text>
                            <text
                              id={`diff-overview-delete-${comment.id}`}
                              fg={deleteHovered() ? theme.text.feedback.error.base : theme.text.muted}
                              flexShrink={0}
                              wrapMode="none"
                              selectable={false}
                              onMouseOver={() => setDeleteHovered(true)}
                              onMouseOut={() => setDeleteHovered(false)}
                              onMouseUp={(event: MouseEvent) => {
                                if (event.button !== MouseButton.LEFT) return
                                event.stopPropagation()
                                props.onDelete(comment)
                              }}
                            >
                              delete
                            </text>
                          </box>
                        </box>
                      )
                    }}
                  </For>
                </box>
              )
            }}
          </For>
        </box>
      </scrollbox>
    </Show>
  )

  if (props.mode === "sidebar") {
    return (
      <box flexGrow={1} minHeight={0} flexDirection="column">
        {listContent()}
      </box>
    )
  }

  return (
    <box
      id="diff-comments-drawer"
      flexShrink={0}
      height={props.maxHeight ?? 10}
      backgroundColor={theme.background.raised.base}
      border={["top"]}
      borderColor={accent()}
      paddingLeft={2}
      paddingRight={2}
      paddingTop={0}
      paddingBottom={0}
      flexDirection="column"
    >
      <box flexDirection="row" gap={1} height={1} flexShrink={0} marginBottom={0}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD} flexGrow={1} minWidth={0} wrapMode="none" truncate>
          {`Review comments (${sorted().length})`}
        </text>
        <Show when={props.canSendReview && sorted().length > 0 && props.onSendReview}>
          <text
            id="diff-drawer-send"
            fg={accent()}
            attributes={TextAttributes.BOLD}
            flexShrink={0}
            wrapMode="none"
            selectable={false}
            onMouseUp={(event: MouseEvent) => {
              if (event.button !== MouseButton.LEFT) return
              event.stopPropagation()
              props.onSendReview?.()
            }}
          >
            {`${props.sendShortcut ?? "S"} send`}
          </text>
        </Show>
        <text
          id="diff-drawer-close"
          fg={theme.text.muted}
          flexShrink={0}
          wrapMode="none"
          selectable={false}
          onMouseUp={(event: MouseEvent) => {
            if (event.button !== MouseButton.LEFT) return
            event.stopPropagation()
            props.onClose?.()
          }}
        >
          esc close
        </text>
      </box>
      <box flexGrow={1} minHeight={0}>
        {listContent()}
      </box>
      <Show when={sorted().length > 0}>
        <box height={1} flexShrink={0} flexDirection="row" gap={2}>
          <text fg={theme.text.muted} wrapMode="none" truncate>
            ↑/↓ jump · enter edit · ctrl+d delete
          </text>
        </box>
      </Show>
    </box>
  )
}
