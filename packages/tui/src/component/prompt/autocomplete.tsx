import {
  measureEditText,
  type RGBA,
  type BoxRenderable,
  type TextareaRenderable,
  type ScrollBoxRenderable,
} from "@opentui/core"
import { pathToFileURL } from "node:url"
import fuzzysort from "fuzzysort"
import path from "path"
import { firstBy } from "remeda"
import {
  createMemo,
  createResource,
  createEffect,
  onMount,
  onCleanup,
  Index,
  Show,
  createSignal,
  type JSX,
} from "solid-js"
import { createStore } from "solid-js/store"
import { useEditorContext } from "../../context/editor"
import { useClient } from "../../context/client"
import { useData } from "../../context/data"
import { getScrollAcceleration } from "../../util/scroll"
import { useTuiPaths } from "../../context/runtime"
import { useConfig } from "../../config"
import { useLocation } from "../../context/location"
import { useTheme } from "../../context/theme"
import { SplitBorder } from "../../ui/border"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import { Locale } from "../../util/locale"
import type { ChipData, PromptInfo, PromptPartRef } from "../../prompt/history"
import { useFrecency } from "../../prompt/frecency"
import { deleteCells } from "../../prompt/content"
import { Keymap, type KeymapCommand } from "../../context/keymap"
import { styledCommands, useSlashCatalog } from "./slash"
import type { SkillOrigin } from "../../util/slash-commands"
import { mentionTriggerIndex, slashTriggerIndex } from "../../prompt/display"
import type { FileSystemEntry } from "@opencode/client"
import { Skill } from "@opencode/schema/skill"
import { stringWidth } from "../../util/string-width"
import { parseFileLineRange, stripFileLineRange } from "../../prompt/parse"
import { moveSelection, reconcileSelectionWindow, revealSelectionOffset } from "../../ui/select-controller"
import { directoryAutocomplete, slashArgumentAutocomplete } from "../../prompt/directory-completion"

export type AutocompleteRef = {
  onInput: (value: string) => void
  visible: false | "reference" | "command" | "directory"
  completeQueueableCommand: () => boolean
}

export type AutocompleteOption = {
  display: string
  value?: string
  aliases?: string[]
  disabled?: boolean
  description?: string
  isDirectory?: boolean
  onSelect?: () => void
  path?: string
  absolute?: string
  destructive?: { id: string; confirm: string; run: () => void }
  kind?: "skill" | "agent" | "reference" | "mi" | "plugin" | "harness" | "mcp"
  kindLabel?: string
  skillOrigin?: SkillOrigin
  queueable?: boolean
}

type AutocompleteResults = {
  options: AutocompleteOption[]
  failed: boolean
  mode: AutocompleteRef["visible"]
  query: string
  resolved: boolean
}

export function Autocomplete(props: {
  value: string
  sessionID?: string
  argumentAutocomplete?: (command: KeymapCommand) => "directory" | undefined
  directoryOptions?: (query: string) => AutocompleteOption[]
  setPrompt: (input: (prompt: PromptInfo) => void) => void
  setExtmark: (part: PromptPartRef, extmarkId: number) => void
  anchor: () => BoxRenderable
  input: () => TextareaRenderable
  ref: (ref: AutocompleteRef) => void
  fileStyleId: number
  agentStyleId: number
  skillStyleId: number
  hasSkill: (id: string) => boolean
  promptPartTypeId: () => number
}) {
  const editor = useEditorContext()
  const renderer = useRenderer()
  const client = useClient()
  const data = useData()
  const keymap = Keymap.use()
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  const frecency = useFrecency()
  const config = useConfig().data
  const paths = useTuiPaths()
  const location = useLocation()
  const [store, setStore] = createStore({
    index: 0,
    selected: 0,
    visible: false as AutocompleteRef["visible"],
  })

  const [positionTick, setPositionTick] = createSignal(0)
  const [dismissedValue, setDismissedValue] = createSignal<string>()
  const [confirming, setConfirming] = createSignal<string>()

  createEffect(() => {
    if (!store.visible) return
    const popMode = keymap.mode.push("autocomplete")
    onCleanup(popMode)
  })

  createEffect(() => {
    if (store.visible) {
      let lastPos = { x: 0, y: 0, width: 0 }
      const interval = setInterval(() => {
        const anchor = props.anchor()
        if (anchor.x !== lastPos.x || anchor.y !== lastPos.y || anchor.width !== lastPos.width) {
          lastPos = { x: anchor.x, y: anchor.y, width: anchor.width }
          setPositionTick((t) => t + 1)
        }
      }, 50)

      onCleanup(() => clearInterval(interval))
    }
  })

  const position = createMemo(() => {
    if (!store.visible) return { x: 0, y: 0, width: 0 }
    dimensions()
    positionTick()
    const anchor = props.anchor()
    const parent = anchor.parent
    const parentX = parent?.x ?? 0
    const parentY = parent?.y ?? 0

    return {
      x: anchor.x - parentX,
      y: anchor.y - parentY,
      width: anchor.width,
    }
  })

  const filter = createMemo(() => {
    if (!store.visible) return
    // Track props.value to make memo reactive to text changes
    props.value // <- there surely is a better way to do this, like making .input() reactive

    return props
      .input()
      .getTextRange(store.visible === "directory" ? store.index : store.index + 1, props.input().cursorOffset)
  })

  // filter() reads reactive props.value plus non-reactive cursor/text state.
  // On keypress those can be briefly out of sync, so filter() may return an empty/partial string.
  // Copy it into search in an effect because effects run after reactive updates have been rendered and painted
  // so the input has settled and all consumers read the same stable value.
  const [search, setSearch] = createSignal("")
  createEffect(() => {
    const next = filter()
    setSearch(next ? next : "")
  })

  function insertPart(
    text: string,
    part:
      | { type: "file"; value: NonNullable<PromptInfo["files"]>[number]; path?: string }
      | { type: "agent"; value: NonNullable<PromptInfo["agents"]>[number] }
      | { type: "skill"; value: NonNullable<PromptInfo["skills"]>[number] },
  ) {
    if (part.type === "skill" && props.hasSkill(part.value.id)) return
    const input = props.input()
    const currentCursorOffset = input.cursorOffset

    const needsSpace = input.getTextRange(currentCursorOffset, currentCursorOffset + 1) !== " "
    const prefix = "@"
    const append = prefix + text + (needsSpace ? " " : "")

    deleteCells(input, store.index, currentCursorOffset)
    input.insertText(append)

    const virtualText = prefix + text
    const extmarkStart = store.index
    const extmarkEnd = extmarkStart + measureEditText(virtualText, { widthMethod: renderer.widthMethod })

    const styleId =
      part.type === "file" ? props.fileStyleId : part.type === "skill" ? props.skillStyleId : props.agentStyleId

    const extmarkId = input.extmarks.create({
      start: extmarkStart,
      end: extmarkEnd,
      virtual: true,
      styleId,
      typeId: props.promptPartTypeId(),
      data: { [part.type]: part.value } satisfies ChipData,
    })

    props.setPrompt((draft) => {
      if (part.type === "file") {
        const files = (draft.files ??= [])
        const existingIndex = files.findIndex((file) => file.uri === part.value.uri)
        if (existingIndex !== -1) {
          const existing = files[existingIndex]
          if (existing?.mention) {
            existing.mention.start = extmarkStart
            existing.mention.end = extmarkEnd
            existing.mention.text = virtualText
          }
          return
        }
        if (part.value.mention) {
          part.value.mention.start = extmarkStart
          part.value.mention.end = extmarkEnd
          part.value.mention.text = virtualText
        }
        const index = files.length
        files.push(part.value)
        props.setExtmark({ type: "file", index }, extmarkId)
        return
      }

      if (part.type === "skill") {
        const skills = (draft.skills ??= [])
        if (skills.some((skill) => skill.id === part.value.id)) return
        if (part.value.mention) {
          part.value.mention.start = extmarkStart
          part.value.mention.end = extmarkEnd
          part.value.mention.text = virtualText
        }
        const index = skills.length
        skills.push(part.value)
        props.setExtmark({ type: "skill", index }, extmarkId)
        return
      }

      const agents = (draft.agents ??= [])
      if (part.value.mention) {
        part.value.mention.start = extmarkStart
        part.value.mention.end = extmarkEnd
        part.value.mention.text = virtualText
      }
      const index = agents.length
      agents.push(part.value)
      props.setExtmark({ type: "agent", index }, extmarkId)
    })

    if (part.type === "file" && part.path) frecency.updateFrecency(part.path)
  }

  function createFilePart(
    item: FileSystemEntry,
    filePath: string,
    lineRange?: { startLine: number; endLine?: number },
  ) {
    const urlObj = pathToFileURL(filePath)
    const filename =
      lineRange && item.type !== "directory"
        ? `${item.path}#${lineRange.startLine}${lineRange.endLine === undefined ? "-" : lineRange.endLine !== lineRange.startLine ? `-${lineRange.endLine}` : ""}`
        : item.path

    if (lineRange && item.type !== "directory") {
      urlObj.searchParams.set("start", String(lineRange.startLine))
      if (lineRange.endLine !== undefined) {
        urlObj.searchParams.set("end", String(lineRange.endLine))
      }
    }

    return {
      filename,
      part: {
        type: "file" as const,
        path: item.path,
        value: {
          uri: urlObj.href,
          name: filename,
          mention: { start: 0, end: 0, text: "" },
        },
      },
    }
  }

  // Mi: OpenCode references (`/api/reference`) are not offered; harnesses have no equivalent.
  function normalizeMentionPath(filePath: string) {
    const baseDir = location.current?.directory || data.location.info()?.directory || paths.cwd
    const absolute = path.resolve(filePath)
    const relative = path.relative(baseDir, absolute)

    if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
      return relative.split(path.sep).join("/")
    }

    return absolute.split(path.sep).join("/")
  }

  function insertFileMention(input: { filePath: string; lineStart: number; lineEnd: number }) {
    const item = normalizeMentionPath(input.filePath)
    const lineRange = {
      startLine: input.lineStart,
      endLine: input.lineEnd,
    }
    const { filename, part } = createFilePart({ path: item, type: "file" }, input.filePath, lineRange)
    const index = store.visible === "reference" ? store.index : props.input().cursorOffset

    setStore("visible", false)
    setStore("index", index)
    insertPart(filename, part)
  }

  function insertDirectory(directory: string) {
    const input = props.input()
    deleteCells(input, store.index, input.cursorOffset)
    input.insertText(directory)
  }

  const [files] = createResource(
    () => ({ query: search(), location: location.current, visible: store.visible }),
    async (input, info): Promise<AutocompleteResults> => {
      if (!input.visible || input.visible === "command")
        return { options: [], failed: false, mode: input.visible, query: input.query, resolved: true }
      const { lineRange, base } = parseFileLineRange(input.query ?? "")
      const requestLocation = {
        directory: input.location?.directory,
      }
      const width = props.anchor().width - 4
      if (input.visible === "directory") {
        const result = await directoryAutocomplete(
          client.api.file,
          { ...requestLocation, directory: requestLocation.directory ?? paths.cwd },
          base,
          paths.home,
        ).catch(() => undefined)
        if (!result)
          return info.value?.mode === input.visible
            ? { ...info.value, failed: true }
            : { options: [], failed: true, mode: input.visible, query: input.query, resolved: false }
        return {
          options: result.map((item) => ({
            display: Locale.truncateMiddle(item.value, width),
            value: item.value,
            isDirectory: true,
            path: item.value,
            absolute: item.absolute,
            onSelect: () => insertDirectory(item.value),
          })),
          failed: false,
          mode: input.visible,
          query: input.query,
          resolved: true,
        }
      }
      const result = await client.api.file.find({ query: base, limit: 20, location: requestLocation }).then(
        (result) => result,
        () => undefined,
      )

      if (!result)
        return info.value?.mode === input.visible
          ? { ...info.value, failed: true }
          : { options: [], failed: true, mode: input.visible, query: input.query, resolved: false }

      const options: AutocompleteOption[] = []

      options.push(
        ...result.data.map((item): AutocompleteOption => {
          const { filename, part } = createFilePart(item, path.join(result.location.directory, item.path), lineRange)
          return {
            display: Locale.truncateMiddle(filename, width),
            value: filename,
            isDirectory: item.type === "directory",
            path: item.path,
            onSelect: () => {
              insertPart(filename, part)
            },
          }
        }),
      )

      return { options, failed: false, mode: input.visible, query: input.query, resolved: true }
    },
    {
      initialValue: {
        options: [],
        failed: false,
        mode: false as AutocompleteRef["visible"],
        query: "",
        resolved: false,
      },
    },
  )

  const visibleFiles = createMemo(() => {
    const value = files.loading ? files.latest : files()
    if (value?.mode === store.visible) return value
    return { options: [], failed: false, query: "", resolved: false }
  })

  const agents = createMemo(() => {
    return (data.location.agent.list() ?? [])
      .filter((agent) => !agent.hidden && agent.mode !== "primary")
      .map(
        (agent): AutocompleteOption => ({
          display: "@" + agent.id,
          kind: "agent",
          onSelect: () => {
            insertPart(agent.id, {
              type: "agent",
              value: {
                name: agent.id,
                mention: { start: 0, end: 0, text: "" },
              },
            })
          },
        }),
      )
  })

  const skillOriginLabel = (origin: SkillOrigin | undefined, harnessID: string | undefined) => {
    switch (origin) {
      case "builtin":
        return "mi skill"
      case "shared":
        return "shared skill"
      case "project":
        return "project skill"
      case "harness":
        return harnessID ? `${harnessID} skill` : "harness skill"
      default:
        return "skill"
    }
  }

  // Mi: one entry per command for the current harness: Mi's, styled and renamed, then the harness's and skills.
  const slashCommands = useSlashCatalog()

  const skillOptions = createMemo(() => {
    const harnessLabel = slashCommands().harnessID || undefined
    return (data.location.skill.list(location.current) ?? []).map((skill): AutocompleteOption => {
      const origin = (skill as { origin?: SkillOrigin }).origin
      return {
        display: "@" + skill.id,
        description: skill.description,
        kind: "skill",
        ...(origin ? { skillOrigin: origin, kindLabel: skillOriginLabel(origin, harnessLabel) } : {}),
        onSelect: () => {
          insertPart(skill.id, {
            type: "skill",
            value: { id: Skill.ID.make(skill.id), mention: { start: 0, end: 0, text: "" } },
          })
        },
      }
    })
  })

  function insertSlash(name: string) {
    const newText = `/${name} `
    const cursor = props.input().logicalCursor
    props.input().deleteRange(0, 0, cursor.row, cursor.col)
    props.input().insertText(newText)
    props.input().cursorOffset = measureEditText(newText, { widthMethod: renderer.widthMethod })
  }

  const commands = createMemo((): AutocompleteOption[] => {
    const catalog = slashCommands()
    const harnessLabel = catalog.harnessID || undefined
    const results: AutocompleteOption[] = catalog.entries.map((entry) =>
      entry.kind === "mi"
        ? {
            display: `/${entry.name}`,
            aliases: [...entry.aliases],
            description: entry.description,
            kind: entry.source,
            onSelect: entry.arguments ? () => insertSlash(entry.name) : () => entry.command.run(),
          }
        : entry.kind === "skill"
          ? {
              display: `/${entry.name}`,
              aliases: [...entry.aliases],
              description: entry.description,
              kind: "skill",
              ...(entry.skillOrigin
                ? { skillOrigin: entry.skillOrigin, kindLabel: skillOriginLabel(entry.skillOrigin, harnessLabel) }
                : {}),
              queueable: true,
              onSelect: () => insertSlash(entry.name),
            }
          : {
              display: `/${entry.name}`,
              aliases: [...entry.aliases],
              description: entry.description,
              kind: entry.source,
              ...(entry.source === "harness" && harnessLabel ? { kindLabel: harnessLabel } : {}),
              queueable: true,
              onSelect: () => insertSlash(entry.name),
            },
    )

    results.sort((a, b) => a.display.localeCompare(b.display))

    // Pad for aliases too, since a row shows the alias the search matched.
    const max = firstBy(
      results.flatMap((x) => [x.display, ...(x.aliases ?? []).map((alias) => `/${alias}`)]),
      [(x) => x.length, "desc"],
    )?.length
    if (!max) return results
    return results.map((item) => ({
      ...item,
      display: item.display.padEnd(max + 2),
    }))
  })

  const supplementalDirectoryOptions = createMemo((): AutocompleteOption[] => {
    const results = visibleFiles()
    if (store.visible !== "directory" || !results.resolved) return []
    const width = props.anchor().width - 4
    return (props.directoryOptions?.(results.query) ?? []).map((item) => {
      const value = item.value
      return {
        ...item,
        display: Locale.truncateMiddle(item.display, width),
        onSelect: item.onSelect ?? (value ? () => insertDirectory(value) : undefined),
      }
    })
  })

  const options = createMemo(() => {
    const fileSearch = visibleFiles()
    const agentsValue = agents()
    const commandsValue = commands()
    const searchValue = search()

    if (store.visible === "directory") {
      const supplemental = supplementalDirectoryOptions()
      const paths = new Set(supplemental.map((item) => item.absolute))
      return [...supplemental, ...fileSearch.options.filter((item) => !paths.has(item.absolute))]
    }

    // Files come from fff already fuzzy ranked and filtered
    // it shouldn't be additionally sorted by fuzzysort as it will loose the results
    const fileOptions: AutocompleteOption[] = store.visible === "reference" ? fileSearch.options : []
    const nonFileOptions: AutocompleteOption[] =
      store.visible === "reference"
        ? [...skillOptions(), ...agentsValue]
        : store.index === 0
          ? [...commandsValue]
          : []

    if (!searchValue) {
      return [...nonFileOptions, ...fileOptions]
    }

    return rankAutocompleteOptions({
      mode: store.visible === "reference" ? "reference" : "command",
      search: searchValue,
      nonFileOptions,
      fileOptions,
      getFrecency: (filePath) => frecency.getFrecency(filePath),
    })
  })

  createEffect(() => {
    filter()
    setStore("selected", 0)
    setConfirming(undefined)
  })

  function move(direction: -1 | 1) {
    if (!store.visible) return
    if (!options().length) return
    moveTo(moveSelection(store.selected, { count: options().length, delta: direction, policy: "wrap" }))
  }

  function moveTo(next: number) {
    if (next !== store.selected) setConfirming(undefined)
    setStore("selected", next)
    if (!scroll) return
    const offset = revealSelectionOffset(scroll.scrollTop, {
      count: options().length,
      limit: Math.min(height(), options().length),
      selected: next,
    })
    if (offset === scroll.scrollTop) return
    scroll.scrollBy(offset - scroll.scrollTop)
  }

  function syncSelectionWindow() {
    if (!scroll) return
    const selected = reconcileSelectionWindow(store.selected, {
      count: options().length,
      limit: Math.min(height(), options().length),
      offset: scroll.scrollTop,
    })
    if (selected === store.selected) return
    setConfirming(undefined)
    setStore("selected", selected)
  }

  function select() {
    const selected = options()[store.selected]
    if (!selected) {
      // Nothing selectable (e.g. "No matching ..." popup): close without erasing the token and let Enter submit.
      setDismissedValue(props.input().plainText)
      hide()
      return false
    }
    if (store.visible !== "directory") {
      hide(true)
      selected.onSelect?.()
      return
    }
    const before = props.input().plainText
    selected.onSelect?.()
    const after = props.input().plainText
    setDismissedValue(after)
    hide(true)
    // If the directory argument was already complete (e.g. `/cd ..` or right after `Tab` completion),
    // let Enter execute immediately rather than requiring a second Enter press.
    if (after === before) return false
  }

  function triggerDestructive() {
    const action = options()[store.selected]?.destructive
    if (!action) return false
    if (confirming() !== action.id) {
      setConfirming(action.id)
      return
    }
    action.run()
    setStore("selected", Math.max(0, Math.min(store.selected, options().length - 2)))
    setConfirming(undefined)
  }

  function expandDirectory() {
    const selected = options()[store.selected]
    if (!selected) return

    const input = props.input()
    const currentCursorOffset = input.cursorOffset

    const displayText = (selected.value ?? selected.display).trimEnd()
    const selectedPath = displayText.startsWith("@") ? displayText.slice(1) : displayText

    if (store.visible === "directory") {
      insertDirectory(selectedPath.endsWith(path.sep) ? selectedPath : selectedPath + path.sep)
      setStore("selected", 0)
      return
    }

    deleteCells(input, store.index, currentCursorOffset)
    input.insertText("@" + selectedPath + "/")

    setStore("selected", 0)
  }

  Keymap.createLayer(() => ({
    mode: "autocomplete",
    target: props.input,
    enabled: () => Boolean(store.visible),
    bindings: ["prompt.queue"],
    commands: [
      {
        id: "prompt.autocomplete.prev",
        title: "Previous autocomplete item",
        group: "Autocomplete",
        run() {
          move(-1)
        },
      },
      {
        id: "prompt.autocomplete.next",
        title: "Next autocomplete item",
        group: "Autocomplete",
        run() {
          move(1)
        },
      },
      {
        id: "prompt.autocomplete.hide",
        title: "Hide autocomplete",
        group: "Autocomplete",
        run() {
          hide()
        },
      },
      {
        id: "prompt.clear",
        title: "Dismiss autocomplete",
        group: "Autocomplete",
        run() {
          hide(true)
        },
      },
      {
        id: "prompt.autocomplete.select",
        title: "Select autocomplete item",
        group: "Autocomplete",
        run() {
          return select()
        },
      },
      {
        id: "prompt.autocomplete.complete",
        title: "Complete autocomplete item",
        group: "Autocomplete",
        run() {
          const selected = options()[store.selected]
          if (!selected) return
          if (selected.isDirectory) {
            expandDirectory()
            return
          }

          select()
        },
      },
      {
        id: "prompt.autocomplete.destructive",
        title: "Confirm autocomplete action",
        group: "Autocomplete",
        bind: "ctrl+d",
        run: triggerDestructive,
      },
    ],
  }))

  function show(mode: Exclude<AutocompleteRef["visible"], false>, index = props.input().cursorOffset) {
    setStore({
      visible: mode,
      index,
    })
  }

  function hide(removeToken = false) {
    if (removeToken && store.visible === "command") {
      const input = props.input()
      deleteCells(input, store.index, input.cursorOffset)
      // Sync the prompt store immediately since onContentChange is async
      props.setPrompt((draft) => {
        draft.text = input.plainText
      })
    }
    setConfirming(undefined)
    setStore("visible", false)
  }

  onMount(() => {
    const unsubscribeMention = editor.onMention((mention) => {
      insertFileMention(mention)
    })

    onCleanup(() => {
      unsubscribeMention()
    })

    props.ref({
      get visible() {
        return store.visible
      },
      completeQueueableCommand() {
        if (store.visible !== "command" || !options()[store.selected]?.queueable) return false
        select()
        return true
      },
      onInput(value) {
        if (dismissedValue() === value) return
        setDismissedValue(undefined)
        const input = props.input()
        const offset = input.cursorOffset
        const beforeCursor = input.getTextRange(0, offset)
        const argument = slashArgumentAutocomplete(
          beforeCursor,
          renderer.widthMethod,
          styledCommands(slashCommands()),
          props.argumentAutocomplete,
        )
        if (argument?.type === "directory") {
          show("directory", argument.index)
          return
        }

        if (store.visible) {
          if (
            // Typed text before the trigger
            props.input().cursorOffset <= store.index ||
            // There is a space between the trigger and the cursor
            props.input().getTextRange(store.index, props.input().cursorOffset).match(/\s/)
          ) {
            hide()
          }
          return
        }

        // Check if autocomplete should reopen (e.g., after backspace deleted a space)
        if (offset === 0) return

        const slash = slashTriggerIndex(beforeCursor, renderer.widthMethod)
        if (slash === 0) {
          show("command")
          setStore("index", slash)
          return
        }

        // Check for "@" trigger - find the nearest "@" before cursor with no whitespace between
        const idx = mentionTriggerIndex(beforeCursor, renderer.widthMethod)
        if (idx !== undefined) {
          show("reference")
          setStore("index", idx)
        }
      },
    })
  })

  const height = createMemo(() => {
    const count = options().length || 1
    if (!store.visible) return Math.min(10, count)
    positionTick()
    return Math.min(10, count, Math.max(1, props.anchor().y))
  })

  let scroll: ScrollBoxRenderable | undefined
  onCleanup(() => scroll?.verticalScrollBar.off("change", syncSelectionWindow))
  const scrollAcceleration = createMemo(() => getScrollAcceleration(config))
  const emptyMessage = createMemo(() => {
    const fileSearch = visibleFiles()
    if (store.visible === "command") return "No matching commands"
    if (store.visible === "directory") {
      if (files.loading) return "Searching…"
      if (fileSearch.failed) return "Could not search directories. Keep typing to try again."
      return "No matching directories"
    }
    if (files.loading) return "Searching…"
    if (fileSearch.failed) return "Could not search files. Keep typing to try again."
    return "No matching files, agents, or references"
  })
  const emptyError = createMemo(() => store.visible === "reference" && !files.loading && visibleFiles().failed)
  const rowBackground = () => theme.background.raised.high
  const labels: Record<NonNullable<AutocompleteOption["kind"]>, string> = {
    skill: "skill",
    agent: "agent",
    reference: "reference",
    mi: "mi",
    plugin: "plugin",
    harness: "harness",
    mcp: "mcp",
  }
  const kindColor = (kind: NonNullable<AutocompleteOption["kind"]>, skillOrigin?: SkillOrigin): RGBA | undefined => {
    const categorical = (i: number) => (theme.categorical[i] ?? theme.categorical[0])[400]
    switch (kind) {
      case "mi":
      case "agent":
        return categorical(0)
      case "skill":
        switch (skillOrigin) {
          case "builtin":
            return categorical(0)
          case "project":
            return theme.syntax.type
          case "harness":
            return theme.diff.text.added
          case "shared":
          default:
            return categorical(1)
        }
      case "harness":
        return categorical(2)
      case "plugin":
        return categorical(3)
      case "mcp":
        return theme.syntax.operator
      case "reference":
        return undefined
    }
  }

  return (
    <box
      visible={store.visible !== false}
      position="absolute"
      top={position().y - height()}
      left={position().x}
      width={position().width}
      zIndex={100}
      {...SplitBorder}
      // Each row draws its own left rail so the selected row can show the selection bar.
      border={["right"]}
      borderColor={theme.border.base}
    >
      <scrollbox
        ref={(r: ScrollBoxRenderable) => {
          scroll?.verticalScrollBar.off("change", syncSelectionWindow)
          scroll = r
          scroll.verticalScrollBar.on("change", syncSelectionWindow)
        }}
        // Rows paint the background themselves so the rail cell stays transparent like the border.
        height={height()}
        scrollbarOptions={{ visible: false }}
        scrollAcceleration={scrollAcceleration()}
      >
        <Index
          each={store.visible ? options() : []}
          fallback={
            <AutocompleteRail>
              <box paddingLeft={1} paddingRight={1} flexGrow={1} backgroundColor={rowBackground()}>
                {/* The 1-row popup keeps the message on one line, so it never scrolls past the rail. */}
                <text fg={emptyError() ? theme.text.feedback.error.base : theme.text.muted} wrapMode="none">
                  {Locale.truncate(emptyMessage(), Math.max(1, position().width - 4))}
                </text>
              </box>
            </AutocompleteRail>
          }
        >
          {(option, index) => {
            const destructive = () => option().destructive
            const label = () => {
              const kind = option().kind
              return option().kindLabel ?? (kind ? labels[kind] : undefined)
            }
            const labelColor = () => {
              const kind = option().kind
              return (
                (kind ? kindColor(kind, option().skillOrigin) : undefined) ??
                (index === store.selected ? theme.text.action.primary.focused : theme.text.muted)
              )
            }
            const contentWidth = () => {
              const text = label()
              return Math.max(1, position().width - 4 - (text ? stringWidth(text) + 2 : 0))
            }
            const confirmingAction = () => {
              const action = destructive()
              return action !== undefined && action.id === confirming()
            }
            return (
              <AutocompleteRail
                color={
                  confirmingAction()
                    ? theme.text.feedback.error.base
                    : index === store.selected
                      ? theme.text.formfield.focused
                      : undefined
                }
              >
                <box
                  paddingLeft={1}
                  paddingRight={1}
                  flexGrow={1}
                  backgroundColor={
                    confirmingAction()
                      ? theme.background.action.destructive.focused
                      : index === store.selected
                        ? theme.background.action.primary.focused
                        : rowBackground()
                  }
                  flexDirection="row"
                  onMouseMove={() => moveTo(index)}
                  onMouseDown={() => moveTo(index)}
                  onMouseUp={() => select()}
                >
                  <text
                    fg={
                      confirmingAction()
                        ? theme.text.action.destructive.focused
                        : index === store.selected
                          ? theme.text.action.primary.focused
                          : theme.text.base
                    }
                    flexShrink={0}
                    wrapMode="none"
                  >
                    {Locale.truncateMiddle(
                      confirmingAction() ? (destructive()?.confirm ?? "") : option().display,
                      contentWidth(),
                    )}
                  </text>
                  <Show when={!confirmingAction() && option().description}>
                    <text
                      fg={index === store.selected ? theme.text.action.primary.focused : theme.text.muted}
                      wrapMode="none"
                      flexShrink={1}
                      minWidth={0}
                    >
                      {" " + option().description?.replace(/\s+/g, " ").trim()}
                    </text>
                  </Show>
                  <Show when={!confirmingAction() && label()}>
                    <box flexGrow={1} minWidth={2} />
                    <text flexShrink={0} fg={labelColor()}>
                      {label()}
                    </text>
                  </Show>
                </box>
              </AutocompleteRail>
            )
          }}
        </Index>
      </scrollbox>
    </box>
  )
}

// The popup's left border is drawn per row, so the selected row's segment
// becomes the selection bar, matching dialog rows. `color` overrides the border color.
function AutocompleteRail(props: { color?: RGBA; children: JSX.Element }) {
  const theme = useTheme()
  return (
    <box flexDirection="row">
      <text width={1} flexShrink={0} fg={props.color ?? theme.border.base}>
        ┃
      </text>
      {props.children}
    </box>
  )
}

// Slash commands list one row per command. When the search names an alias rather than the command,
// the row shows that alias so typing /quit lists /quit, not /exit.
function matchedAlias(option: AutocompleteOption, search: string) {
  const lower = search.toLowerCase()
  if (!option.aliases || option.display.trimEnd().toLowerCase().startsWith(`/${lower}`)) return
  return (
    option.aliases.find((alias) => alias.toLowerCase() === lower) ??
    option.aliases.find((alias) => alias.toLowerCase().startsWith(lower))
  )
}

function fileMatchTier(option: AutocompleteOption, queryLower: string): 0 | 1 | 2 {
  const raw = stripFileLineRange((option.path ?? option.value ?? option.display).trimEnd())
    .replaceAll("\\", "/")
    .replace(/\/+$/, "")
    .toLowerCase()
  const base = path.posix.basename(raw)
  const dot = base.lastIndexOf(".")
  const stem = dot > 0 ? base.slice(0, dot) : base
  if (raw === queryLower || base === queryLower || stem === queryLower) return 0
  if (base.startsWith(queryLower) || raw.startsWith(queryLower)) return 1
  return 2
}

function nonFileMatchTier(option: AutocompleteOption, prefix: string, queryLower: string): 0 | 1 | 2 {
  const target = stripFileLineRange((option.value ?? option.display).trimEnd()).toLowerCase()
  if (target === prefix + queryLower) return 0
  if (target.startsWith(prefix + queryLower)) return 1
  return 2
}

export function rankAutocompleteOptions(input: {
  mode: "reference" | "command"
  search: string
  nonFileOptions: AutocompleteOption[]
  fileOptions: AutocompleteOption[]
  getFrecency?: (filePath: string) => number
  limit?: number
}): AutocompleteOption[] {
  const limit = input.limit ?? 10
  if (!input.search) return [...input.nonFileOptions, ...input.fileOptions]

  const cleanQuery = stripFileLineRange(input.search)
  const queryLower = cleanQuery.toLowerCase()
  const prefix = input.mode === "reference" ? "@" : "/"

  const fuzziedNonFiles = fuzzysort
    .go(cleanQuery, input.nonFileOptions, {
      keys: [
        (obj) => stripFileLineRange((obj.value ?? obj.display).trimEnd()),
        // Match description for slash commands only; for "@" it surfaced unrelated items.
        ...(input.mode === "command" ? ["description" as const] : []),
        (obj) => obj.aliases?.join(" ") ?? "",
      ],
      threshold: input.mode === "reference" ? 0.5 : 0,
      limit,
      scoreFn: (objResults) => {
        const displayResult = objResults[0]
        const targetLower = displayResult?.target.toLowerCase() ?? ""
        const exactTarget = targetLower === prefix + queryLower
        const exactAlias =
          input.mode === "command" && (objResults.obj.aliases?.some((a) => a.toLowerCase() === queryLower) ?? false)
        const prefixTarget = targetLower.startsWith(prefix + queryLower)
        const alias = input.mode === "command" ? matchedAlias(objResults.obj, cleanQuery) : undefined
        let score = objResults.score
        if (exactTarget || exactAlias) {
          score = 10 + score
        } else if (prefixTarget || alias) {
          score = 2 + score
        }
        const frecencyScore = objResults.obj.path && input.getFrecency ? input.getFrecency(objResults.obj.path) : 0
        return score * (1 + frecencyScore)
      },
    })
    .map((arr) => {
      const alias = input.mode === "command" ? matchedAlias(arr.obj, cleanQuery) : undefined
      return alias ? { ...arr.obj, display: `/${alias}`.padEnd(arr.obj.display.length) } : arr.obj
    })

  if (input.mode === "command" || input.fileOptions.length === 0) {
    return [...fuzziedNonFiles, ...input.fileOptions].slice(0, limit)
  }

  // Merge @ references by match quality tier while preserving fuzzysort order within non-files and fff order within files.
  const exactNonFiles: AutocompleteOption[] = []
  const prefixNonFiles: AutocompleteOption[] = []
  const looseNonFiles: AutocompleteOption[] = []
  for (const option of fuzziedNonFiles) {
    const tier = nonFileMatchTier(option, prefix, queryLower)
    if (tier === 0) exactNonFiles.push(option)
    else if (tier === 1) prefixNonFiles.push(option)
    else looseNonFiles.push(option)
  }

  const exactFiles: AutocompleteOption[] = []
  const prefixFiles: AutocompleteOption[] = []
  const looseFiles: AutocompleteOption[] = []
  for (const option of input.fileOptions) {
    const tier = fileMatchTier(option, queryLower)
    if (tier === 0) exactFiles.push(option)
    else if (tier === 1) prefixFiles.push(option)
    else looseFiles.push(option)
  }

  return [
    ...exactNonFiles,
    ...exactFiles,
    ...prefixNonFiles,
    ...prefixFiles,
    ...looseFiles,
    ...looseNonFiles,
  ].slice(0, limit)
}
