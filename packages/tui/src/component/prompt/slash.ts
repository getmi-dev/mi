// Mi: the prompt's slash commands for the current harness (see util/slash-commands.ts).
import { createEffect, createMemo, on } from "solid-js"
import { useConfig } from "../../config"
import { useData } from "../../context/data"
import { Keymap, type KeymapCommand } from "../../context/keymap"
import { useLocal } from "../../context/local"
import { useLocation } from "../../context/location"
import { useToast } from "../../ui/toast"
import { slashCatalog, type HarnessSlashCommand, type SkillOrigin } from "../../util/slash-commands"

export function useSlashCatalog() {
  const config = useConfig()
  const data = useData()
  const local = useLocal()
  const location = useLocation()
  const commands = Keymap.useCommands()
  return createMemo(() =>
    slashCatalog({
      commands: commands(),
      harness: (data.location.command.list(location.current) ?? []) as ReadonlyArray<HarnessSlashCommand>,
      skills: (data.location.skill.list(location.current) ?? []).map((skill) => {
        const origin = (skill as { origin?: SkillOrigin }).origin
        return {
          name: skill.name || skill.id,
          description: skill.description,
          ...(origin ? { skillOrigin: origin } : {}),
        }
      }),
      harnessID: local.model.current()?.providerID,
      overrides: config.data.commands,
    }),
  )
}

/** Mi's commands under the names the catalog gives them, for code that matches typed `/name` against commands. */
export function styledCommands(catalog: ReturnType<ReturnType<typeof useSlashCatalog>>): KeymapCommand[] {
  return catalog.entries.flatMap((entry) =>
    entry.kind === "mi"
      ? [{ ...entry.command, slash: { name: entry.name, aliases: [...entry.aliases], ...(entry.arguments ? { arguments: true as const } : {}) } }]
      : [],
  )
}

/** Warns once per change when `commands` gives one name to two commands. */
export function useSlashConflicts(catalog: ReturnType<typeof useSlashCatalog>) {
  const toast = useToast()
  const conflicts = createMemo(() => catalog().conflicts.join(", "))
  createEffect(
    on(conflicts, (value) => {
      if (value) toast.show({ title: "Slash command names", message: `Already taken, not shown: ${value}`, variant: "warning" })
    }),
  )
}
