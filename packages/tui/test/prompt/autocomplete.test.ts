import { describe, expect, test } from "bun:test"
import { rankAutocompleteOptions, type AutocompleteOption } from "../../src/component/prompt/autocomplete"

describe("rankAutocompleteOptions", () => {
  test("ranks exact slash command /mode ahead of prefix match /models", () => {
    const commands: AutocompleteOption[] = [
      { display: "/models  ", description: "Switch model mode", kind: "mi" },
      { display: "/mode    ", description: "Set permission mode", kind: "mi" },
      { display: "/modify  ", description: "Modify settings", kind: "mi" },
    ]
    const ranked = rankAutocompleteOptions({
      mode: "command",
      search: "mode",
      nonFileOptions: commands,
      fileOptions: [],
    })
    expect(ranked[0]?.display.trim()).toBe("/mode")
    expect(ranked.map((item) => item.display.trim())).toContain("/models")
  })

  test("ranks exact slash alias ahead of prefix matches", () => {
    const commands: AutocompleteOption[] = [
      { display: "/quick   ", description: "Quick action", kind: "mi" },
      { display: "/exit    ", aliases: ["quit"], description: "Exit the app", kind: "mi" },
      { display: "/quitter ", description: "Another command", kind: "mi" },
    ]
    const ranked = rankAutocompleteOptions({
      mode: "command",
      search: "quit",
      nonFileOptions: commands,
      fileOptions: [],
    })
    expect(ranked[0]?.display.trim()).toBe("/quit")
  })

  test("ranks exact file basename/stem match math.ts ahead of subsequence skill @omarchy-make-theme", () => {
    const skills: AutocompleteOption[] = [
      { display: "@omarchy-make-theme", kind: "skill", skillOrigin: "shared", kindLabel: "shared skill" },
    ]
    const files: AutocompleteOption[] = [
      { display: "src/utils/math.ts", value: "src/utils/math.ts", path: "src/utils/math.ts" },
      { display: "src/notes.md", value: "src/notes.md", path: "src/notes.md" },
    ]
    const ranked = rankAutocompleteOptions({
      mode: "reference",
      search: "math",
      nonFileOptions: skills,
      fileOptions: files,
    })
    expect(ranked[0]?.path).toBe("src/utils/math.ts")
    expect(ranked.findIndex((item) => item.path === "src/utils/math.ts")).toBeLessThan(
      ranked.findIndex((item) => item.display === "@omarchy-make-theme"),
    )
  })

  test("keeps prefix skill matches ahead of unrelated loose file matches", () => {
    const skills: AutocompleteOption[] = [
      { display: "@omarchy-make-theme", kind: "skill", skillOrigin: "shared" },
    ]
    const files: AutocompleteOption[] = [
      { display: "docs/notes.md", value: "docs/notes.md", path: "docs/notes.md" },
    ]
    const ranked = rankAutocompleteOptions({
      mode: "reference",
      search: "omarchy",
      nonFileOptions: skills,
      fileOptions: files,
    })
    expect(ranked[0]?.display).toBe("@omarchy-make-theme")
  })
})
