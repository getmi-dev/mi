import { CliRenderEvents, InputRenderable, RGBA, ScrollBoxRenderable, TextAttributes } from "@opentui/core"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import * as fuzzysort from "fuzzysort"
import os from "node:os"
import path from "node:path"
import { batch, createEffect, createMemo, createSignal, For, Match, on, onCleanup, onMount, Show, Switch, useContext } from "solid-js"
import { useConfig } from "../config"
import { DataContext } from "../context/data"
import { Keymap } from "../context/keymap"
import { LocationContext } from "../context/location"
import { useTuiTerminalEnvironment } from "../context/runtime"
import { useTheme, useThemes } from "../context/theme"
import { openFileInEditor } from "../editor"
import { useCursorStyle, useStyle } from "../style/context"
import { DIALOG_INSET, DIALOG_LIST_INSET, DialogBleed, DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { Locale } from "../util/locale"
import { getScrollAcceleration } from "../util/scroll"
import {
  BUILTIN_TOOL_KEYS,
  SETTINGS_SECTIONS,
  buildSavePlan,
  buildSettingsList,
  effectiveSettingValue,
  formatSettingValue,
  parseInlineEdit,
  resolveDraftStyle,
  settingID,
  settingValues,
  settings,
  type Setting,
  type SettingsReadEnv,
  type SettingsSectionId,
} from "./settings-catalog"

export { settingID, settings, type Setting }

type FormMode = "browse" | "search" | "edit" | "checklist" | "theme-picker"

type DisplayRow = { readonly kind: "header"; readonly title: string } | { readonly kind: "setting"; readonly setting: Setting; readonly index: number }

function resolveConfigFilePath(
  configPath: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (configPath) return configPath
  if (env.MI_HOME) return path.join(path.resolve(env.MI_HOME), "config", "config.json")
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "mi", "config.json")
}

function resolveStyleFilePath(
  styleFile: string | undefined,
  configPath: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (styleFile) return styleFile
  return path.join(path.dirname(resolveConfigFilePath(configPath, env)), "style.toml")
}

function settingSourceLabel(setting: Setting): string {
  if (setting.storage === "theme") {
    const key = settingID(setting) === "theme.name" ? "theme" : "mode"
    return `style.toml · [colors] ${key}`
  }
  if (setting.storage === "style" && setting.styleKey) {
    return setting.styleKey.section
      ? `style.toml · [${setting.styleKey.section}] ${setting.styleKey.key}`
      : `style.toml · ${setting.styleKey.key}`
  }
  return `config.json · ${settingID(setting)}`
}

export function DialogConfig(props: { current?: string }) {
  const config = useConfig()
  const styleCtx = useStyle()
  const dialog = useDialog()
  const toast = useToast()
  const themes = useThemes()
  const theme = useTheme().surface("dialog")
  const cursorStyle = useCursorStyle()
  const renderer = useRenderer()
  const dimensions = useTerminalDimensions()
  const runtimeEnv = useTuiTerminalEnvironment().variables ?? process.env
  const data = useContext(DataContext)
  const location = useContext(LocationContext)
  const scrollAcceleration = createMemo(() => getScrollAcceleration(config.data))

  const discoveredAgentNames = createMemo(() =>
    (data?.location.agent.list(location?.ref) ?? [])
      .filter((item) => !item.hidden && item.mode !== "primary")
      .map((item) => item.id),
  )

  const allSettings = createMemo(() => buildSettingsList(config.data, discoveredAgentNames()))

  const initialSetting = props.current
    ? allSettings().find((item) => settingID(item) === props.current)
    : undefined

  const [activeSection, setActiveSection] = createSignal<SettingsSectionId>(
    initialSetting?.section ?? SETTINGS_SECTIONS[0]!.id,
  )
  const [selectedId, setSelectedId] = createSignal<string>(
    initialSetting ? settingID(initialSetting) : settingID(allSettings()[0]!),
  )
  const [searchQuery, setSearchQuery] = createSignal("")
  const [mode, setMode] = createSignal<FormMode>("browse")
  const [draftValues, setDraftValues] = createSignal<Record<string, unknown>>({})
  const [resets, setResets] = createSignal<Set<string>>(new Set())
  const [saving, setSaving] = createSignal(false)
  const [confirmDiscard, setConfirmDiscard] = createSignal(false)

  // Inline text/number/list edit state
  const [editText, setEditText] = createSignal("")
  const [editError, setEditError] = createSignal("")
  // Checklist sub-panel state
  const [checklistCursor, setChecklistCursor] = createSignal(0)
  // Theme picker sub-panel state
  const [themeQuery, setThemeQuery] = createSignal("")
  const [themeCursor, setThemeCursor] = createSignal(0)

  // Remember original saved theme so live preview can cleanly revert on Discard / Esc.
  // Signal so an external style.toml edit via `openExternal("style")` updates the baseline instead of reverting.
  const [initialThemeName, setInitialThemeName] = createSignal(themes.selected)
  let savedThemeApplied = false

  let searchInput: InputRenderable | undefined
  let editInput: InputRenderable | undefined
  let themeSearchInput: InputRenderable | undefined
  let formScroll: ScrollBoxRenderable | undefined
  let themeScroll: ScrollBoxRenderable | undefined

  onMount(() => {
    dialog.setSize("xlarge")
    dialog.setCentered(true)
    dialog.setBeforeClose(() => {
      if (dirtyCount() > 0 && !confirmDiscard()) {
        setConfirmDiscard(true)
        return false
      }
      return true
    })
  })

  onCleanup(() => {
    dialog.setBeforeClose(undefined)
    if (!savedThemeApplied && themes.selected !== initialThemeName()) {
      themes.set(initialThemeName(), false)
    }
  })

  const availableThemes = createMemo(() =>
    Object.keys(themes.all()).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })),
  )
  const supportedThemeModes = createMemo(() =>
    (["dark", "light"] as const).filter((m) => themes.supports(m)),
  )

  const readEnv = createMemo<SettingsReadEnv>(() => {
    const snap = styleCtx.snapshot()
    return {
      config: config.data,
      style: styleCtx.style,
      customPresets: snap.presets,
      themeName: initialThemeName(),
      themeMode: themes.locked() ? themes.mode() : "system",
      availableThemes: availableThemes(),
      supportedThemeModes: supportedThemeModes(),
      hasStyleOverride: styleCtx.hasOverride,
    }
  })

  const draftStyle = createMemo(() => resolveDraftStyle(allSettings(), readEnv(), draftValues(), resets()))

  const savePlan = createMemo(() => buildSavePlan(allSettings(), readEnv(), draftValues(), resets()))
  const dirtyCount = createMemo(() => savePlan().dirtyIds.size)

  const dirtyCountBySection = createMemo(() => {
    const dirty = savePlan().dirtyIds
    const counts = new Map<SettingsSectionId, number>()
    for (const item of allSettings()) {
      if (dirty.has(settingID(item))) {
        counts.set(item.section, (counts.get(item.section) ?? 0) + 1)
      }
    }
    return counts
  })

  const currentValue = (setting: Setting) =>
    effectiveSettingValue(setting, readEnv(), draftValues(), resets(), draftStyle())

  const isSearching = createMemo(() => searchQuery().trim().length > 0)

  const visibleSettings = createMemo<Setting[]>(() => {
    const query = searchQuery().trim()
    const items = allSettings()
    if (!query) return items.filter((item) => item.section === activeSection())

    const indexed = items.map((item) => ({
      item,
      title: item.title,
      category: item.category,
      meta: [settingID(item), item.description, ...(item.keywords ?? [])].join(" "),
    }))
    return fuzzysort
      .go(query, indexed, {
        keys: ["title", "category", "meta"],
        scoreFn: (r) => r[0].score * 2 + r[1].score * 1.2 + r[2].score,
        threshold: 0.4,
      })
      .map((match) => match.obj.item)
  })

  const displayRows = createMemo<DisplayRow[]>(() => {
    const list = visibleSettings()
    const rows: DisplayRow[] = []
    let lastCategory: string | undefined
    list.forEach((setting, index) => {
      const header = isSearching()
        ? `${SETTINGS_SECTIONS.find((s) => s.id === setting.section)?.title ?? setting.section} · ${setting.category}`
        : setting.category
      if (header !== lastCategory) {
        rows.push({ kind: "header", title: header })
        lastCategory = header
      }
      rows.push({ kind: "setting", setting, index })
    })
    return rows
  })

  const selectedIndex = createMemo(() => {
    const list = visibleSettings()
    if (list.length === 0) return -1
    const idx = list.findIndex((item) => settingID(item) === selectedId())
    return idx >= 0 ? idx : 0
  })

  const selectedSetting = createMemo(() => {
    const idx = selectedIndex()
    return idx >= 0 ? visibleSettings()[idx] : undefined
  })

  // Keep selectedId synced when switching tabs or filtering
  createEffect(() => {
    const list = visibleSettings()
    if (list.length === 0) return
    if (!list.some((item) => settingID(item) === selectedId())) {
      setSelectedId(settingID(list[0]!))
    }
  })

  // Auto-scroll selected setting into view (deferred to post-layout frame so initial props.current works too)
  let pendingScroll: (() => void) | undefined
  function scrollSelectedIntoView() {
    if (pendingScroll) renderer.off(CliRenderEvents.FRAME, pendingScroll)
    pendingScroll = () => {
      pendingScroll = undefined
      if (!formScroll || formScroll.isDestroyed) return
      const rows = displayRows()
      const rowIndex = rows.findIndex((row) => row.kind === "setting" && settingID(row.setting) === selectedId())
      if (rowIndex < 0) return
      const target = formScroll.getChildren()[rowIndex]
      if (!target) return
      const relY = target.y - formScroll.y
      if (relY < 0) formScroll.scrollBy(relY)
      else if (relY >= formScroll.height) formScroll.scrollBy(relY - formScroll.height + 1)
    }
    renderer.once(CliRenderEvents.FRAME, pendingScroll)
    renderer.requestRender()
  }

  onCleanup(() => {
    if (pendingScroll) {
      renderer.off(CliRenderEvents.FRAME, pendingScroll)
      pendingScroll = undefined
    }
  })

  createEffect(
    on([selectedId, activeSection, searchQuery], () => {
      scrollSelectedIntoView()
    }),
  )

  // Manage focus of inputs synchronously when mounted, with a microtask fallback for newly mounted inputs
  function focusRenderable(target: InputRenderable | undefined, expectedMode: FormMode) {
    if (!target || target.isDestroyed || mode() !== expectedMode) return
    target.focus()
  }

  createEffect(() => {
    const current = mode()
    if (current === "search") {
      focusRenderable(searchInput, "search")
    } else if (searchInput && !searchInput.isDestroyed) {
      searchInput.blur()
    }

    if (current === "edit") {
      focusRenderable(editInput, "edit")
    } else if (editInput && !editInput.isDestroyed) {
      editInput.blur()
    }

    if (current === "theme-picker") {
      focusRenderable(themeSearchInput, "theme-picker")
    } else if (themeSearchInput && !themeSearchInput.isDestroyed) {
      themeSearchInput.blur()
    }
  })

  // ── Draft mutation helpers ──────────────────────────────────────────────────────────────────

  function setDraftValue(setting: Setting, value: unknown) {
    const id = settingID(setting)
    setConfirmDiscard(false)
    batch(() => {
      const nextDraft = { ...draftValues(), [id]: value }
      const nextResets = new Set(resets())
      nextResets.delete(id)

      // Keep builtinTools master & individual tool toggles coherent
      if (id === "builtinTools") {
        if (value === true) {
          for (const tool of BUILTIN_TOOL_KEYS) {
            nextDraft[`builtinTools.${tool}`] = true
            nextResets.delete(`builtinTools.${tool}`)
          }
        } else {
          for (const tool of BUILTIN_TOOL_KEYS) {
            nextDraft[`builtinTools.${tool}`] = false
            nextResets.delete(`builtinTools.${tool}`)
          }
        }
      } else if (setting.path[0] === "builtinTools" && setting.path.length === 2) {
        const master = Boolean(
          effectiveSettingValue(
            allSettings().find((s) => settingID(s) === "builtinTools")!,
            readEnv(),
            nextDraft,
            nextResets,
            draftStyle(),
          ),
        )
        if (value === true && !master) {
          nextDraft["builtinTools"] = true
          nextResets.delete("builtinTools")
          for (const tool of BUILTIN_TOOL_KEYS) {
            const toolId = `builtinTools.${tool}`
            if (toolId !== id && !Object.hasOwn(nextDraft, toolId)) {
              nextDraft[toolId] = false
            }
          }
        }
      }

      // Keep subagents master & individual preset toggles coherent (mirroring builtinTools)
      if (id === "subagents") {
        const presetSettings = allSettings().filter((s) => s.path[0] === "subagents" && s.path.length === 2)
        for (const preset of presetSettings) {
          const presetId = settingID(preset)
          nextDraft[presetId] = Boolean(value)
          nextResets.delete(presetId)
        }
      } else if (setting.path[0] === "subagents" && setting.path.length === 2) {
        const masterSetting = allSettings().find((s) => settingID(s) === "subagents")!
        const master = Boolean(effectiveSettingValue(masterSetting, readEnv(), nextDraft, nextResets, draftStyle()))
        if (value === true && !master) {
          nextDraft["subagents"] = true
          nextResets.delete("subagents")
          const presetSettings = allSettings().filter((s) => s.path[0] === "subagents" && s.path.length === 2)
          for (const preset of presetSettings) {
            const presetId = settingID(preset)
            if (presetId !== id && !Object.hasOwn(nextDraft, presetId)) {
              nextDraft[presetId] = false
            }
          }
        }
      }

      setDraftValues(nextDraft)
      setResets(nextResets)
    })

    // Live preview when cycling theme.name directly
    if (id === "theme.name" && typeof value === "string") {
      themes.set(value, false)
    }
  }

  function resetSetting(setting: Setting) {
    const id = settingID(setting)
    setConfirmDiscard(false)
    batch(() => {
      const nextDraft = { ...draftValues() }
      delete nextDraft[id]
      const nextResets = new Set(resets())
      nextResets.add(id)

      if (id === "builtinTools") {
        for (const tool of BUILTIN_TOOL_KEYS) {
          delete nextDraft[`builtinTools.${tool}`]
          nextResets.add(`builtinTools.${tool}`)
        }
      }

      if (id === "subagents") {
        const presetSettings = allSettings().filter((s) => s.path[0] === "subagents" && s.path.length === 2)
        for (const preset of presetSettings) {
          const presetId = settingID(preset)
          delete nextDraft[presetId]
          nextResets.add(presetId)
        }
      }

      setDraftValues(nextDraft)
      setResets(nextResets)
    })

    if (id === "theme.name") {
      themes.set(String(setting.default), false)
    }
  }

  function stepSetting(setting: Setting, direction: 1 | -1) {
    const current = currentValue(setting)
    if (setting.kind === "number") {
      const step = setting.step ?? 1
      const min = setting.min ?? 0
      const max = setting.max ?? 100
      const raw = Number(current) + direction * step
      const clamped = Math.min(max, Math.max(min, raw))
      const next = setting.integer ? Math.round(clamped) : Number(clamped.toFixed(4))
      if (next !== current) setDraftValue(setting, next)
      return
    }
    const choices = settingValues(setting, readEnv())
    if (!choices || choices.length === 0) return
    const currentIdx = choices.indexOf(current)
    const nextIdx =
      currentIdx < 0
        ? direction > 0
          ? 0
          : choices.length - 1
        : (currentIdx + direction + choices.length) % choices.length
    const next = choices[nextIdx]
    if (next !== current) setDraftValue(setting, next)
  }

  function activateSetting(setting: Setting) {
    const id = settingID(setting)
    if (id === "theme.name") {
      openThemePicker()
      return
    }
    if (setting.kind === "boolean" || setting.kind === "select") {
      stepSetting(setting, 1)
      return
    }
    if (setting.kind === "checklist") {
      setChecklistCursor(0)
      setMode("checklist")
      return
    }
    if (setting.kind === "text" || setting.kind === "number" || setting.kind === "list" || setting.kind === "cleanup") {
      const val = currentValue(setting)
      const raw = Array.isArray(val) ? val.join(", ") : String(val ?? "")
      setEditText(raw)
      setEditError("")
      setMode("edit")
    }
  }

  function commitInlineEdit(): boolean {
    const setting = selectedSetting()
    if (!setting) {
      setMode("browse")
      return true
    }
    const result = parseInlineEdit(setting, editText())
    if (!result.ok) {
      setEditError(result.error)
      return false
    }
    setDraftValue(setting, result.value)
    setEditError("")
    setMode("browse")
    return true
  }

  // ── Checklist helpers ───────────────────────────────────────────────────────────────────────

  const checklistItems = createMemo(() => {
    const setting = selectedSetting()
    if (!setting || setting.kind !== "checklist" || !setting.values) return [] as Array<{ id: string; enabled: boolean }>
    const all = setting.values.map(String)
    const current = Array.isArray(currentValue(setting)) ? (currentValue(setting) as string[]) : []
    const enabled = current.filter((item) => all.includes(item))
    const disabled = all.filter((item) => !enabled.includes(item))
    return [...enabled.map((id) => ({ id, enabled: true })), ...disabled.map((id) => ({ id, enabled: false }))]
  })

  function toggleChecklistItem(itemId: string) {
    const setting = selectedSetting()
    if (!setting || setting.kind !== "checklist") return
    const current = Array.isArray(currentValue(setting)) ? [...(currentValue(setting) as string[])] : []
    const idx = current.indexOf(itemId)
    if (idx >= 0) current.splice(idx, 1)
    else current.push(itemId)
    setDraftValue(setting, current)
  }

  function reorderChecklistItem(direction: -1 | 1) {
    const setting = selectedSetting()
    if (!setting || setting.kind !== "checklist") return
    const items = checklistItems()
    const item = items[checklistCursor()]
    if (!item || !item.enabled) return
    const current = Array.isArray(currentValue(setting)) ? [...(currentValue(setting) as string[])] : []
    const idx = current.indexOf(item.id)
    const target = idx + direction
    if (idx < 0 || target < 0 || target >= current.length) return
    const [moved] = current.splice(idx, 1)
    current.splice(target, 0, moved!)
    setDraftValue(setting, current)
    setChecklistCursor(target)
  }

  // ── Theme picker helpers ────────────────────────────────────────────────────────────────────

  const filteredThemes = createMemo(() => {
    const query = themeQuery().trim()
    const all = availableThemes()
    if (!query) return all
    return fuzzysort.go(query, all, { threshold: 0.4 }).map((m) => m.target)
  })

  function openThemePicker() {
    const setting = allSettings().find((s) => settingID(s) === "theme.name")
    const current = setting ? String(currentValue(setting)) : themes.selected
    setThemeQuery("")
    const idx = availableThemes().indexOf(current)
    setThemeCursor(Math.max(0, idx))
    setMode("theme-picker")
  }

  function moveThemePicker(delta: number) {
    const list = filteredThemes()
    if (list.length === 0) return
    const next = (themeCursor() + delta + list.length) % list.length
    setThemeCursor(next)
    const picked = list[next]
    if (picked) themes.set(picked, false)
  }

  function confirmThemePicker() {
    const list = filteredThemes()
    const picked = list[themeCursor()]
    const setting = allSettings().find((s) => settingID(s) === "theme.name")
    if (picked && setting) {
      setDraftValue(setting, picked)
    }
    setMode("browse")
  }

  function cancelThemePicker() {
    const setting = allSettings().find((s) => settingID(s) === "theme.name")
    const prev = setting ? String(currentValue(setting)) : initialThemeName()
    themes.set(prev, false)
    setMode("browse")
  }

  // Keep theme picker scroll in view
  createEffect(
    on([themeCursor, themeQuery], () => {
      if (mode() !== "theme-picker" || !themeScroll) return
      const target = themeScroll.getChildren()[themeCursor()]
      if (!target) return
      const relY = target.y - themeScroll.y
      if (relY < 0) themeScroll.scrollBy(relY)
      else if (relY >= themeScroll.height) themeScroll.scrollBy(relY - themeScroll.height + 1)
    }),
  )

  // ── Save, Discard, and External Editor ──────────────────────────────────────────────────────

  async function save() {
    if (saving()) return
    const plan = savePlan()
    if (plan.dirtyIds.size === 0) {
      dialog.clear()
      return
    }
    setSaving(true)
    try {
      if (plan.hasConfigChanges) {
        await config.update((draft) => {
          plan.applyConfig(draft)
        })
      }
      if (plan.styleChanges.length > 0) {
        styleCtx.apply(plan.styleChanges)
      }
      if (plan.themeName !== undefined) {
        themes.set(plan.themeName)
        savedThemeApplied = true
      }
      if (plan.themeMode !== undefined) {
        if (plan.themeMode === "system") themes.unlock()
        else themes.setMode(plan.themeMode)
      }
      dialog.clear()
    } catch (error) {
      toast.error(error)
    } finally {
      setSaving(false)
    }
  }

  function discardAndClose() {
    if (themes.selected !== initialThemeName()) {
      themes.set(initialThemeName(), false)
    }
    dialog.clear()
  }

  function requestClose() {
    if (dirtyCount() > 0 && !confirmDiscard()) {
      setConfirmDiscard(true)
      return
    }
    discardAndClose()
  }

  async function openExternal(which: "config" | "style") {
    const filePath =
      which === "config"
        ? resolveConfigFilePath(config.path, runtimeEnv)
        : resolveStyleFilePath(styleCtx.file, config.path, runtimeEnv)
    try {
      await openFileInEditor({ filePath, renderer, env: runtimeEnv })
      if (which === "style" && !Object.hasOwn(draftValues(), "theme.name") && !resets().has("theme.name")) {
        setInitialThemeName(themes.selected)
      }
      toast.show({ variant: "info", message: `Closed ${path.basename(filePath)}` })
    } catch (error) {
      toast.error(error)
    }
  }

  // ── Navigation helpers ──────────────────────────────────────────────────────────────────────

  function moveRow(delta: number) {
    const list = visibleSettings()
    if (list.length === 0) return
    const next = (selectedIndex() + delta + list.length) % list.length
    setSelectedId(settingID(list[next]!))
  }

  function switchSection(delta: number) {
    const idx = SETTINGS_SECTIONS.findIndex((s) => s.id === activeSection())
    const next = SETTINGS_SECTIONS[(idx + delta + SETTINGS_SECTIONS.length) % SETTINGS_SECTIONS.length]!
    batch(() => {
      setSearchQuery("")
      setActiveSection(next.id)
      const first = allSettings().find((item) => item.section === next.id)
      if (first) setSelectedId(settingID(first))
    })
  }

  function selectSection(sectionId: SettingsSectionId) {
    batch(() => {
      setSearchQuery("")
      setActiveSection(sectionId)
      const first = allSettings().find((item) => item.section === sectionId)
      if (first) setSelectedId(settingID(first))
      if (mode() !== "browse") setMode("browse")
    })
  }

  // ── Keymap layers ───────────────────────────────────────────────────────────────────────────

  // Highest-priority modal layer for inline edit / search / checklist / theme-picker / discard confirm
  Keymap.createLayer(() => {
    const currentMode = mode()
    const confirming = confirmDiscard()

    if (confirming) {
      return {
        mode: "modal",
        priority: 3,
        commands: [
          { bind: "ctrl+s", title: "Save settings", group: "Settings", run: () => { void save() } },
          { bind: "s", title: "Save settings", group: "Settings", run: () => { void save() } },
          { bind: "return", title: "Save settings", group: "Settings", run: () => { void save() } },
          { bind: "d", title: "Discard changes", group: "Settings", run: () => { discardAndClose() } },
          { bind: "escape", title: "Keep editing", group: "Settings", run: () => { setConfirmDiscard(false) } },
        ],
      }
    }

    if (currentMode === "edit") {
      return {
        mode: "modal",
        priority: 2,
        commands: [
          { bind: "return", title: "Apply field edit", group: "Settings", run: () => { commitInlineEdit() } },
          {
            bind: "ctrl+s",
            title: "Apply and save settings",
            group: "Settings",
            run: () => {
              if (commitInlineEdit()) void save()
            },
          },
          {
            bind: "escape",
            title: "Cancel field edit",
            group: "Settings",
            run: () => {
              setEditError("")
              setMode("browse")
            },
          },
        ],
      }
    }

    if (currentMode === "search") {
      return {
        mode: "modal",
        priority: 2,
        commands: [
          {
            bind: "return",
            title: "Focus search results",
            group: "Settings",
            run: () => {
              setMode("browse")
            },
          },
          {
            bind: "down",
            title: "Next result",
            group: "Settings",
            run: () => {
              setMode("browse")
              moveRow(1)
            },
          },
          {
            bind: "up",
            title: "Previous result",
            group: "Settings",
            run: () => {
              setMode("browse")
              moveRow(-1)
            },
          },
          {
            bind: "escape",
            title: "Clear search",
            group: "Settings",
            run: () => {
              setSearchQuery("")
              if (searchInput && !searchInput.isDestroyed) searchInput.value = ""
              setMode("browse")
            },
          },
          { bind: "ctrl+s", title: "Save settings", group: "Settings", run: () => { void save() } },
        ],
      }
    }

    if (currentMode === "checklist") {
      return {
        mode: "modal",
        priority: 2,
        commands: [
          {
            bind: "up",
            title: "Previous item",
            group: "Settings",
            run: () => {
              const count = checklistItems().length
              if (count > 0) setChecklistCursor((c) => (c - 1 + count) % count)
            },
          },
          {
            bind: "k",
            title: "Previous item",
            group: "Settings",
            run: () => {
              const count = checklistItems().length
              if (count > 0) setChecklistCursor((c) => (c - 1 + count) % count)
            },
          },
          {
            bind: "down",
            title: "Next item",
            group: "Settings",
            run: () => {
              const count = checklistItems().length
              if (count > 0) setChecklistCursor((c) => (c + 1) % count)
            },
          },
          {
            bind: "j",
            title: "Next item",
            group: "Settings",
            run: () => {
              const count = checklistItems().length
              if (count > 0) setChecklistCursor((c) => (c + 1) % count)
            },
          },
          {
            bind: "space",
            title: "Toggle item",
            group: "Settings",
            run: () => {
              const item = checklistItems()[checklistCursor()]
              if (item) toggleChecklistItem(item.id)
            },
          },
          {
            bind: "return",
            title: "Toggle item",
            group: "Settings",
            run: () => {
              const item = checklistItems()[checklistCursor()]
              if (item) toggleChecklistItem(item.id)
            },
          },
          { bind: "shift+up", title: "Move up", group: "Settings", run: () => { reorderChecklistItem(-1) } },
          { bind: "[", title: "Move up", group: "Settings", run: () => { reorderChecklistItem(-1) } },
          { bind: "shift+down", title: "Move down", group: "Settings", run: () => { reorderChecklistItem(1) } },
          { bind: "]", title: "Move down", group: "Settings", run: () => { reorderChecklistItem(1) } },
          { bind: "escape", title: "Done", group: "Settings", run: () => { setMode("browse") } },
          { bind: "ctrl+s", title: "Save settings", group: "Settings", run: () => { void save() } },
        ],
      }
    }

    if (currentMode === "theme-picker") {
      return {
        mode: "modal",
        priority: 2,
        commands: [
          { bind: "up", title: "Previous theme", group: "Settings", run: () => { moveThemePicker(-1) } },
          { bind: "down", title: "Next theme", group: "Settings", run: () => { moveThemePicker(1) } },
          { bind: "return", title: "Choose theme", group: "Settings", run: () => { confirmThemePicker() } },
          { bind: "escape", title: "Cancel theme picker", group: "Settings", run: () => { cancelThemePicker() } },
        ],
      }
    }

    // Default browse mode
    return {
      mode: "modal",
      priority: 1,
      commands: [
        { bind: "up", title: "Previous setting", group: "Settings", run: () => { moveRow(-1) } },
        { bind: "k", title: "Previous setting", group: "Settings", run: () => { moveRow(-1) } },
        { bind: "down", title: "Next setting", group: "Settings", run: () => { moveRow(1) } },
        { bind: "j", title: "Next setting", group: "Settings", run: () => { moveRow(1) } },
        { bind: "pageup", title: "Page up", group: "Settings", run: () => { moveRow(-8) } },
        { bind: "pagedown", title: "Page down", group: "Settings", run: () => { moveRow(8) } },
        {
          bind: "left",
          title: "Previous value",
          group: "Settings",
          run: () => {
            const setting = selectedSetting()
            if (setting) stepSetting(setting, -1)
          },
        },
        {
          bind: "right",
          title: "Next value",
          group: "Settings",
          run: () => {
            const setting = selectedSetting()
            if (setting) stepSetting(setting, 1)
          },
        },
        {
          bind: "return",
          title: "Edit or toggle setting",
          group: "Settings",
          run: () => {
            const setting = selectedSetting()
            if (setting) activateSetting(setting)
          },
        },
        {
          bind: "space",
          title: "Toggle setting",
          group: "Settings",
          run: () => {
            const setting = selectedSetting()
            if (!setting) return
            if (setting.kind === "boolean" || setting.kind === "select" || setting.kind === "cleanup") {
              stepSetting(setting, 1)
            } else {
              activateSetting(setting)
            }
          },
        },
        { bind: "tab", title: "Next section", group: "Settings", run: () => { switchSection(1) } },
        { bind: "shift+tab", title: "Previous section", group: "Settings", run: () => { switchSection(-1) } },
        { bind: "]", title: "Next section", group: "Settings", run: () => { switchSection(1) } },
        { bind: "[", title: "Previous section", group: "Settings", run: () => { switchSection(-1) } },
        {
          bind: "/",
          title: "Search settings",
          group: "Settings",
          run: () => {
            setMode("search")
            if (searchInput && !searchInput.isDestroyed) searchInput.focus()
          },
        },
        {
          bind: "r",
          title: "Reset setting to default",
          group: "Settings",
          run: () => {
            const setting = selectedSetting()
            if (setting) resetSetting(setting)
          },
        },
        { bind: "ctrl+s", title: "Save settings", group: "Settings", run: () => { void save() } },
        { bind: "ctrl+e", title: "Open config.json", group: "Settings", run: () => { void openExternal("config") } },
        { bind: "ctrl+t", title: "Open style.toml", group: "Settings", run: () => { void openExternal("style") } },
        {
          bind: "escape",
          title: "Close settings",
          group: "Settings",
          run: () => {
            if (renderer.getSelection()) {
              renderer.clearSelection()
              return
            }
            if (searchQuery().length > 0) {
              setSearchQuery("")
              if (searchInput && !searchInput.isDestroyed) searchInput.value = ""
              return
            }
            requestClose()
          },
        },
      ],
    }
  })

  // ── Layout metrics ──────────────────────────────────────────────────────────────────────────

  const wide = createMemo(() => dimensions().width >= 92)
  const listMaxHeight = createMemo(() => Math.max(8, Math.min(20, dimensions().height - 14)))

  // ── Render helpers ──────────────────────────────────────────────────────────────────────────

  function renderValueControl(setting: Setting, active: boolean) {
    const val = currentValue(setting)
    const id = settingID(setting)
    const formatted = formatSettingValue(setting, val)
    const fg = active ? theme.text.action.primary.focused : theme.text.muted

    if (setting.kind === "boolean") {
      const on = Boolean(val)
      const indicator = on ? "● on " : "○ off"
      const text = active ? `‹ ${indicator.trim()} ›` : `  ${indicator.trim()}  `
      return (
        <span style={{ fg: active ? theme.text.action.primary.focused : on ? theme.text.formfield.selected : theme.text.muted }}>
          {text}
        </span>
      )
    }

    if (id === "theme.name") {
      const text = active ? `  ${formatted} ↵` : `  ${formatted}  `
      return <span style={{ fg }}>{text}</span>
    }

    if (setting.kind === "select" || setting.kind === "number" || setting.kind === "cleanup") {
      const text = active ? `‹ ${formatted} ›` : `  ${formatted}  `
      return <span style={{ fg }}>{text}</span>
    }

    // text, list, checklist
    const truncated = Locale.truncate(formatted, wide() ? 32 : 22)
    const isEmpty =
      (setting.kind === "text" && (val === "" || val === undefined)) ||
      ((setting.kind === "list" || setting.kind === "checklist") && Array.isArray(val) && val.length === 0)
    const text = active ? `${truncated} ↵` : `${truncated}  `
    return (
      <span style={{ fg: active ? theme.text.action.primary.focused : isEmpty ? theme.text.muted : theme.text.base }}>
        {text}
      </span>
    )
  }

  return (
    <DialogLayout
      footerGap={1}
      header={
        <box gap={1}>
          <DialogHeader
            titleView={
              <box flexDirection="row" gap={2}>
                <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                  Settings
                </text>
                <Show when={dirtyCount() > 0}>
                  <text fg={theme.text.feedback.warning.base}>
                    {dirtyCount()} unsaved
                  </text>
                </Show>
              </box>
            }
            closeLabel={dirtyCount() > 0 ? "esc · discard?" : "esc"}
            onClose={requestClose}
          />
          <box
            flexDirection="row"
            gap={1}
            backgroundColor={
              mode() === "search" ? theme.background.formfield.focused : theme.background.raised.base
            }
            paddingLeft={1}
            paddingRight={1}
            onMouseUp={() => setMode("search")}
          >
            <text fg={mode() === "search" ? theme.text.formfield.focused : theme.text.muted}>/</text>
            <input
              flexGrow={1}
              value={searchQuery()}
              onInput={(value) => {
                setSearchQuery(value)
              }}
              focusedBackgroundColor={theme.background.formfield.focused}
              cursorColor={theme.text.base}
              cursorStyle={cursorStyle()}
              focusedTextColor={theme.text.formfield.base}
              placeholder="Search settings"
              placeholderColor={theme.text.muted}
              ref={(r) => {
                searchInput = r
                searchInput.traits = { status: "FILTER" }
              }}
            />
            <Show when={isSearching()}>
              <text fg={theme.text.muted} flexShrink={0}>
                {visibleSettings().length} match{visibleSettings().length === 1 ? "" : "es"}
              </text>
            </Show>
          </box>
        </box>
      }
      footer={{
        inset: 0,
        children: (
          <Show
            when={!confirmDiscard()}
            fallback={
              <box flexDirection="row" justifyContent="space-between" flexGrow={1} gap={2}>
                <text fg={theme.text.feedback.warning.base}>
                  Discard {dirtyCount()} unsaved change{dirtyCount() === 1 ? "" : "s"}?
                </text>
                <box flexDirection="row" gap={1} flexShrink={0}>
                  <box
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={theme.background.action.primary.focused}
                    onMouseUp={() => void save()}
                  >
                    <text fg={theme.text.action.primary.focused}>Save ^S</text>
                  </box>
                  <box
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={theme.background.raised.base}
                    onMouseUp={discardAndClose}
                  >
                    <text fg={theme.text.feedback.error.base}>Discard d</text>
                  </box>
                  <box paddingLeft={1} paddingRight={1} onMouseUp={() => setConfirmDiscard(false)}>
                    <text fg={theme.text.muted}>Keep esc</text>
                  </box>
                </box>
              </box>
            }
          >
            <box flexDirection="row" justifyContent="space-between" flexGrow={1} gap={2}>
              <box flexDirection="row" gap={2} flexWrap="wrap" flexShrink={1} minWidth={0}>
                <text fg={theme.text.muted} onMouseUp={() => setMode("search")}>
                  <span style={{ fg: theme.text.base }}>/</span> search
                </text>
                <text fg={theme.text.muted} onMouseUp={() => switchSection(1)}>
                  <span style={{ fg: theme.text.base }}>tab</span> section
                </text>
                <text
                  fg={theme.text.muted}
                  onMouseUp={() => {
                    const s = selectedSetting()
                    if (s) resetSetting(s)
                  }}
                >
                  <span style={{ fg: theme.text.base }}>r</span> reset
                </text>
                <text fg={theme.text.muted} onMouseUp={() => void openExternal("config")}>
                  <span style={{ fg: theme.text.base }}>^e</span> config.json
                </text>
                <text fg={theme.text.muted} onMouseUp={() => void openExternal("style")}>
                  <span style={{ fg: theme.text.base }}>^t</span> style.toml
                </text>
              </box>
              <box flexDirection="row" gap={1} flexShrink={0}>
                <box paddingLeft={1} paddingRight={1} onMouseUp={discardAndClose}>
                  <text fg={dirtyCount() > 0 ? theme.text.base : theme.text.muted}>
                    {dirtyCount() > 0 ? "Discard" : "Close"}
                  </text>
                </box>
                <box
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={dirtyCount() > 0 ? theme.background.action.primary.focused : undefined}
                  onMouseUp={() => void save()}
                >
                  <text
                    fg={
                      dirtyCount() > 0
                        ? theme.text.action.primary.focused
                        : theme.text.action.primary.disabled
                    }
                  >
                    {saving() ? "Saving…" : dirtyCount() > 0 ? `Save (${dirtyCount()}) ^S` : "Save ^S"}
                  </text>
                </box>
              </box>
            </box>
          </Show>
        ),
      }}
    >
      <DialogBleed>
        <box flexDirection={wide() ? "row" : "column"} gap={wide() ? 0 : 1}>
          {/* Section navigation: left rail when wide, compact tab bar when narrow */}
          <Show
            when={wide()}
            fallback={
              <box
                flexDirection="row"
                flexWrap="wrap"
                gap={1}
                paddingLeft={DIALOG_LIST_INSET}
                paddingRight={DIALOG_LIST_INSET}
              >
                <For each={SETTINGS_SECTIONS}>
                  {(section) => {
                    const active = () => !isSearching() && activeSection() === section.id
                    const count = () => dirtyCountBySection().get(section.id) ?? 0
                    return (
                      <box
                        paddingLeft={1}
                        paddingRight={1}
                        backgroundColor={active() ? theme.background.action.primary.focused : theme.background.raised.base}
                        onMouseUp={() => selectSection(section.id)}
                      >
                        <text fg={active() ? theme.text.action.primary.focused : theme.text.muted}>
                          {section.shortTitle}
                          <Show when={count() > 0}>
                            <span style={{ fg: active() ? theme.text.action.primary.focused : theme.text.feedback.warning.base }}>
                              {`•${count()}`}
                            </span>
                          </Show>
                        </text>
                      </box>
                    )
                  }}
                </For>
              </box>
            }
          >
            <box width={26} flexShrink={0} paddingLeft={DIALOG_INSET - 1} paddingRight={1} gap={0}>
              <For each={SETTINGS_SECTIONS}>
                {(section) => {
                  const active = () => !isSearching() && activeSection() === section.id
                  const count = () => dirtyCountBySection().get(section.id) ?? 0
                  return (
                    <box
                      flexDirection="row"
                      backgroundColor={active() ? theme.background.raised.high : RGBA.fromInts(0, 0, 0, 0)}
                      onMouseUp={() => selectSection(section.id)}
                    >
                      <text width={1} flexShrink={0} fg={theme.text.formfield.focused}>
                        {active() ? "┃" : " "}
                      </text>
                      <box
                        flexDirection="row"
                        flexGrow={1}
                        justifyContent="space-between"
                        gap={1}
                        paddingLeft={1}
                        paddingRight={1}
                      >
                        <text
                          fg={active() ? theme.text.base : theme.text.muted}
                          attributes={active() ? TextAttributes.BOLD : undefined}
                          wrapMode="none"
                        >
                          {section.title}
                        </text>
                        <Show when={count() > 0}>
                          <text fg={theme.text.feedback.warning.base} flexShrink={0}>{`•${count()}`}</text>
                        </Show>
                      </box>
                    </box>
                  )
                }}
              </For>
            </box>
          </Show>

          {/* Main form pane / sub-panels */}
          <box flexGrow={1} minWidth={0} gap={1}>
            <Switch>
              {/* Inline Theme Picker */}
              <Match when={mode() === "theme-picker"}>
                <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET} gap={1}>
                  <box flexDirection="row" justifyContent="space-between">
                    <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                      Choose Theme (live preview)
                    </text>
                    <text fg={theme.text.muted}>enter select · esc cancel</text>
                  </box>
                  <box
                    flexDirection="row"
                    gap={1}
                    backgroundColor={theme.background.formfield.focused}
                    paddingLeft={1}
                    paddingRight={1}
                  >
                    <input
                      flexGrow={1}
                      value={themeQuery()}
                      onInput={(v) => {
                        setThemeQuery(v)
                        setThemeCursor(0)
                        const first = filteredThemes()[0]
                        if (first) themes.set(first, false)
                      }}
                      focusedBackgroundColor={theme.background.formfield.focused}
                      cursorColor={theme.text.base}
                      cursorStyle={cursorStyle()}
                      focusedTextColor={theme.text.formfield.base}
                      placeholder="Filter themes"
                      placeholderColor={theme.text.muted}
                      ref={(r) => {
                        themeSearchInput = r
                        if (mode() === "theme-picker") r.focus()
                      }}
                    />
                  </box>
                  <scrollbox
                    maxHeight={Math.max(6, listMaxHeight() - 3)}
                    scrollbarOptions={{ visible: false }}
                    scrollAcceleration={scrollAcceleration()}
                    ref={(r: ScrollBoxRenderable) => {
                      themeScroll = r
                    }}
                  >
                    <For each={filteredThemes()}>
                      {(name, idx) => {
                        const active = () => idx() === themeCursor()
                        return (
                          <box
                            flexDirection="row"
                            backgroundColor={
                              active() ? theme.background.action.primary.focused : RGBA.fromInts(0, 0, 0, 0)
                            }
                            paddingLeft={1}
                            paddingRight={1}
                            onMouseMove={() => {
                              if (themeCursor() === idx()) return
                              setThemeCursor(idx())
                              themes.set(name, false)
                            }}
                            onMouseUp={() => {
                              setThemeCursor(idx())
                              confirmThemePicker()
                            }}
                          >
                            <text fg={active() ? theme.text.action.primary.focused : theme.text.base}>
                              {name}
                            </text>
                          </box>
                        )
                      }}
                    </For>
                  </scrollbox>
                </box>
              </Match>

              {/* Inline Checklist / Reorder Panel */}
              <Match when={mode() === "checklist" && selectedSetting()}>
                {(setting) => (
                  <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET} gap={1}>
                    <box flexDirection="row" justifyContent="space-between">
                      <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                        {setting().title}
                      </text>
                      <text fg={theme.text.muted}>space toggle · [/] reorder · esc done</text>
                    </box>
                    <text fg={theme.text.muted} wrapMode="word">
                      {setting().description}
                    </text>
                    <box gap={0}>
                      <For each={checklistItems()}>
                        {(item, idx) => {
                          const active = () => idx() === checklistCursor()
                          return (
                            <box
                              flexDirection="row"
                              gap={1}
                              paddingLeft={1}
                              paddingRight={1}
                              backgroundColor={
                                active() ? theme.background.action.primary.focused : RGBA.fromInts(0, 0, 0, 0)
                              }
                              onMouseMove={() => setChecklistCursor(idx())}
                              onMouseUp={() => {
                                setChecklistCursor(idx())
                                toggleChecklistItem(item.id)
                              }}
                            >
                              <text
                                fg={
                                  active()
                                    ? theme.text.action.primary.focused
                                    : item.enabled
                                      ? theme.text.formfield.selected
                                      : theme.text.muted
                                }
                              >
                                {item.enabled ? "[✓]" : "[ ]"}
                              </text>
                              <text fg={active() ? theme.text.action.primary.focused : theme.text.base}>
                                {item.id}
                              </text>
                            </box>
                          )
                        }}
                      </For>
                    </box>
                  </box>
                )}
              </Match>

              {/* Default Form Field List */}
              <Match when={true}>
                <Show
                  when={visibleSettings().length > 0}
                  fallback={
                    <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET} height={listMaxHeight()}>
                      <text fg={theme.text.muted}>No settings match "{searchQuery()}"</text>
                    </box>
                  }
                >
                  <scrollbox
                    paddingLeft={0}
                    paddingRight={0}
                    scrollbarOptions={{ visible: false }}
                    scrollAcceleration={scrollAcceleration()}
                    maxHeight={listMaxHeight()}
                    ref={(r: ScrollBoxRenderable) => {
                      formScroll = r
                    }}
                  >
                    <For each={displayRows()}>
                      {(row, rowIndex) => {
                        if (row.kind === "header") {
                          return (
                            <box paddingTop={rowIndex() === 0 ? 0 : 1} paddingLeft={DIALOG_LIST_INSET}>
                              <text fg={theme.text.muted} attributes={TextAttributes.BOLD}>
                                {row.title}
                              </text>
                            </box>
                          )
                        }
                        const setting = row.setting
                        const id = settingID(setting)
                        const active = createMemo(() => mode() !== "search" && selectedId() === id)
                        const dirty = createMemo(() => savePlan().dirtyIds.has(id))
                        return (
                          <box
                            flexDirection="row"
                            onMouseMove={() => {
                              if (mode() === "edit") return
                              if (selectedId() !== id) setSelectedId(id)
                            }}
                            onMouseUp={() => {
                              if (mode() === "edit") return
                              setSelectedId(id)
                              if (mode() === "search") setMode("browse")
                              activateSetting(setting)
                            }}
                          >
                            <text width={1} flexShrink={0} fg={theme.text.formfield.focused}>
                              {active() ? "┃" : " "}
                            </text>
                            <box
                              flexDirection="row"
                              flexGrow={1}
                              paddingLeft={DIALOG_LIST_INSET - 1}
                              paddingRight={DIALOG_LIST_INSET}
                              gap={1}
                              backgroundColor={
                                active() ? theme.background.action.primary.focused : RGBA.fromInts(0, 0, 0, 0)
                              }
                            >
                              <text
                                flexGrow={1}
                                fg={active() ? theme.text.action.primary.focused : theme.text.base}
                                overflow="hidden"
                                wrapMode="none"
                              >
                                <Show when={dirty()}>
                                  <span
                                    style={{
                                      fg: active()
                                        ? theme.text.action.primary.focused
                                        : theme.text.feedback.warning.base,
                                    }}
                                  >
                                    {"• "}
                                  </span>
                                </Show>
                                {setting.title}
                              </text>
                              <box flexShrink={0}>
                                <text>{renderValueControl(setting, active())}</text>
                              </box>
                            </box>
                          </box>
                        )
                      }}
                    </For>
                  </scrollbox>
                </Show>

                {/* Description or Inline Editor Strip */}
                <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET} minHeight={2} flexShrink={0}>
                  <Show
                    when={mode() === "edit" && selectedSetting()}
                    fallback={
                      <Show when={selectedSetting()}>
                        {(setting) => (
                          <box gap={0}>
                            <text fg={theme.text.muted} wrapMode="word">
                              {setting().description}
                            </text>
                            <text fg={theme.text.muted}>
                              {settingSourceLabel(setting())}
                            </text>
                          </box>
                        )}
                      </Show>
                    }
                  >
                    {(setting) => (
                      <box gap={0}>
                        <box flexDirection="row" justifyContent="space-between">
                          <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                            Edit {setting().title}
                          </text>
                          <text fg={theme.text.muted}>enter apply · esc cancel</text>
                        </box>
                        <box
                          flexDirection="row"
                          backgroundColor={theme.background.formfield.focused}
                          paddingLeft={1}
                          paddingRight={1}
                        >
                          <input
                            flexGrow={1}
                            value={editText()}
                            onInput={(val) => {
                              setEditText(val)
                              if (editError()) setEditError("")
                            }}
                            focusedBackgroundColor={theme.background.formfield.focused}
                            cursorColor={theme.text.base}
                            cursorStyle={cursorStyle()}
                            focusedTextColor={theme.text.formfield.base}
                            placeholder={setting().placeholder ?? "Enter value"}
                            placeholderColor={theme.text.muted}
                            ref={(r) => {
                              editInput = r
                              if (mode() === "edit") r.focus()
                            }}
                          />
                        </box>
                        <Show
                          when={editError()}
                          fallback={
                            <text fg={theme.text.muted} wrapMode="word">
                              {setting().description}
                            </text>
                          }
                        >
                          <text fg={theme.text.feedback.error.base}>{editError()}</text>
                        </Show>
                      </box>
                    )}
                  </Show>
                </box>
              </Match>
            </Switch>
          </box>
        </box>
      </DialogBleed>
    </DialogLayout>
  )
}
