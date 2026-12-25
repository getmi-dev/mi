import { unwrap } from "solid-js/store"
import { DialogSelect } from "../../ui/dialog-select"
import { useDialog } from "../../ui/dialog"
import { Locale } from "../../util/locale"
import { emptyPrompt, searchPromptHistory, type PromptInfo } from "../../prompt/history"

function describe(entry: PromptInfo) {
  const files = entry.files?.length ?? 0
  return [entry.mode === "shell" ? "shell" : undefined, files ? `${files} file${files === 1 ? "" : "s"}` : undefined]
    .filter(Boolean)
    .join(", ")
}

/** Picks a sent prompt by fuzzy search. Choosing one hands it over; cancelling leaves the composer as it was. */
export function DialogPromptHistory(props: { entries: readonly PromptInfo[]; onSelect: (prompt: PromptInfo) => void }) {
  const dialog = useDialog()
  return (
    <DialogSelect
      title="Prompt history"
      placeholder="Search"
      options={[]}
      search={(query) =>
        searchPromptHistory(props.entries, query).map(({ entry, index }) => {
          const lines = entry.text.split("\n").length
          return {
            title: Locale.truncate(entry.text.split("\n")[0]!.trim(), 80),
            value: index,
            description: describe(entry) || undefined,
            footer: lines > 1 ? `~${lines} lines` : undefined,
          }
        })
      }
      onSelect={(option) => {
        const entry = props.entries[option.value]
        if (entry) props.onSelect({ ...emptyPrompt(), ...structuredClone(unwrap(entry)) })
        dialog.clear()
      }}
    />
  )
}
