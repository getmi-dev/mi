import type { ModelInfo } from "../client"
import { createEffect, createMemo, createSignal } from "solid-js"
import { useLocal } from "../context/local"
import { DialogSelect } from "../ui/dialog-select"
import { DIALOG_LIST_INSET, useDialog } from "../ui/dialog"
import { useTheme } from "../context/theme"
import { DialogVariant } from "./dialog-variant"
import * as fuzzysort from "fuzzysort"
import { useConnected } from "./use-connected"
import { useData } from "../context/data"
import { modelPreferenceKey } from "../model-preference"
import { useLocation } from "../context/location"
import { FavoriteMarker, isFreeModel, prioritizeFavorites, sortModelOptions } from "./model-options"
import { useHarnesses } from "./dialog-harness"
import { needsCheck } from "../util/harness"

// Mi: providers are harnesses, so the picker has no integration or free-model views.
export function DialogModel() {
  const local = useLocal()
  const dialog = useDialog()

  function select(providerID: string, modelID: string) {
    local.model.set({ providerID, modelID }, { recent: true })
    const list = local.model.variant.list()
    const cur = local.model.variant.current()
    if (cur && list.includes(cur)) {
      dialog.clear()
      return
    }
    if (list.length > 0) {
      dialog.replace(() => <DialogVariant />)
      return
    }
    dialog.clear()
  }

  return <DialogConnectedModels onSelect={select} />
}

function DialogConnectedModels(props: { onSelect: (providerID: string, modelID: string) => void }) {
  const local = useLocal()
  const theme = useTheme().surface("dialog")
  const data = useData()
  const location = useLocation()
  const [query, setQuery] = createSignal("")
  // Favoriting does not reorder the list until the dialog is reopened.
  const favoritesAtOpen = [...local.model.favorite()]
  const favoritePriority = new Set(favoritesAtOpen.map(modelPreferenceKey))
  const isFavorite = (value: { providerID: string; modelID: string } | undefined) =>
    value !== undefined &&
    local.model.favorite().some((item) => item.providerID === value.providerID && item.modelID === value.modelID)
  // The trailing slot only marks favorites.
  const trailing = (_model: ModelInfo, favorite: boolean) => (favorite ? <FavoriteMarker /> : undefined)
  const connected = useConnected()
  const providers = createMemo(
    () => new Map((data.location.provider.list(location.ref) ?? []).map((item) => [item.id, item])),
  )
  const models = createMemo(() => data.location.model.list(location.ref) ?? [])
  const harnesses = useHarnesses()
  const requested = new Set<string>()
  createEffect(() => {
    for (const harness of harnesses.list() ?? [])
      if (needsCheck(harness) && !requested.has(harness.id)) {
        requested.add(harness.id)
        void harnesses.api.refresh(harness.id).catch(() => undefined)
      }
  })
  const checkingRows = createMemo(() =>
    (harnesses.list() ?? [])
      .filter((harness) => harness.status === "idle" && harness.models === 0 && harness.idle?.checking)
      .map((harness) => ({
        value: { providerID: "", modelID: `checking:${harness.id}` },
        title: `Checking ${harness.name}…`,
        category: connected() ? "Checking" : undefined,
        onSelect() {},
      })),
  )

  const showExtra = createMemo(() => connected())

  // Built apart from the query so that typing reuses the same options and the list keeps its rows instead of
  // rebuilding one per model on every key.
  const modelOptions = createMemo(() =>
    sortModelOptions(
      models()
        .filter((model) => model.status !== "deprecated")
        .map((model) => {
          const provider = providers().get(model.providerID)
          const value = { providerID: model.providerID, modelID: model.id }
          const favorite = isFavorite(value)
          return {
            value,
            modelID: model.id,
            providerID: model.providerID,
            providerName: provider?.name ?? model.providerID,
            title: model.name,
            releaseDate: model.time.released,
            category: connected() ? (provider?.name ?? model.providerID) : undefined,
            footer: trailing(model, favorite),
            // Search results name the provider inline. The trailing slot keeps the favorite marker instead of
            // falling back to the provider name.
            searchDescription: provider?.name ?? model.providerID,
            searchFooter: trailing(model, favorite) ?? "",
            free: isFreeModel(model),
            onSelect() {
              props.onSelect(model.providerID, model.id)
            },
          }
        }),
      connected(),
    ),
  )

  const modelRows = createMemo(() => {
    const needle = query().trim()
    if (needle)
      return prioritizeFavorites(
        sortModelOptions(
          fuzzysort.go(needle, modelOptions(), { keys: ["title", "modelID", "category"] }).map((item) => item.obj),
          false,
        ),
        favoritePriority,
      )

    const showSections = showExtra()
    const favorites = connected() ? favoritesAtOpen : []
    const recents = local.model.recent()

    function toOptions(items: typeof favorites, category: string) {
      if (!showSections) return []
      return items.flatMap((item) => {
        const model = models().find((model) => model.providerID === item.providerID && model.id === item.modelID)
        if (!model) return []
        const provider = providers().get(model.providerID)
        return [
          {
            key: item,
            value: { providerID: model.providerID, modelID: model.id },
            title: model.name,
            releaseDate: model.time.released,
            description: provider?.name ?? model.providerID,
            category,
            footer: trailing(model, isFavorite(item)),
            onSelect: () => {
              props.onSelect(model.providerID, model.id)
            },
          },
        ]
      })
    }

    const favoriteOptions = toOptions(favorites, "Favorites")
    const recentOptions = toOptions(
      recents.filter(
        (item) => !favorites.some((fav) => fav.providerID === item.providerID && fav.modelID === item.modelID),
      ),
      "Recent",
    )

    const listed = modelOptions().filter((option) => {
      if (!showSections) return true
      if (
        favorites.some((item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID)
      )
        return false
      if (recents.some((item) => item.providerID === option.value.providerID && item.modelID === option.value.modelID))
        return false
      return true
    })

    if (!connected()) return prioritizeFavorites(listed, favoritePriority)

    return [
      ...favoriteOptions,
      ...recentOptions,
      ...listed.filter((option) => option.category !== "Free"),
      ...listed.filter((option) => option.category === "Free"),
    ]
  })

  const options = createMemo(() => [...modelRows(), ...(query().trim() ? [] : checkingRows())])

  return (
    <DialogSelect<ReturnType<typeof options>[number]["value"]>
      searchInTitle
      titlePlaceholder="Search models"
      options={options()}
      actions={[
        {
          command: "model.dialog.favorite",
          title: (option) => (isFavorite(option?.value) ? "unfavorite" : "favorite"),
          disabled: (option) => !option?.value.providerID,
          onTrigger: (option) => {
            local.model.toggleFavorite(option.value as { providerID: string; modelID: string })
          },
        },
      ]}
      onFilter={setQuery}
      flat={true}
      skipFilter={true}
      title="Select model"
      emptyView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={theme.text.muted} wrapMode="word">
            No harness ready. Check /harnesses, or install Claude Code, Codex, Antigravity, Copilot or OpenCode.
          </text>
        </box>
      }
      current={local.model.current()}
    />
  )
}
