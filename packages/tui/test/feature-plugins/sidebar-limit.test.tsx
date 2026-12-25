/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin/tui"
import { useTheme } from "../../src/context/theme"
import { SidebarLimit } from "../../src/feature-plugins/sidebar/limit"
import { model, renderLocal } from "../fixture/local"
import { directory, json } from "../fixture/tui-client"

const window = (id: string, label: string, spent: number) => ({
  id: `codex:${id}`,
  limit: 100,
  spent,
  scope: "each",
  per: "set",
  coverage: "models",
  models: [{ providerID: "codex", modelID: "gpt-5-codex", name: "GPT-5 Codex" }],
  vendors: ["Codex"],
  picked: false,
  shared: false,
  resetsAt: 0,
  unit: "percent",
  label,
})

function Limit() {
  const theme = useTheme()
  return <SidebarLimit context={{ theme } as unknown as Plugin.Context} />
}

test("the sidebar lists every plan window of the current model as a percentage", async () => {
  await using setup = await renderLocal({
    models: [{ ...model("gpt-5-codex"), providerID: "codex" }],
    fetch: (url) =>
      url.pathname === "/api/experimental/usage/limits"
        ? json({
            location: { directory },
            data: {
              workspace: { id: "mi", name: "Harness plans", usageURL: "" },
              budgets: [window("session", "Codex · Session", 88), window("weekly", "Codex · Weekly", 40.4)],
            },
          })
        : undefined,
  })
  setup.local.model.set({ providerID: "codex", modelID: "gpt-5-codex" })
  await setup.data.location.usage.sync()
  setup.dialog.replace(() => <Limit />)
  const frame = await setup.waitForFrame((frame) => frame.includes("CODEX LIMITS"))
  expect(frame).toContain("CODEX LIMITS")
  expect(frame).toMatch(/Session\s+12% left/)
  expect(frame).toMatch(/Weekly\s+60% left/)
  expect(frame).toContain("━")
  expect(frame).toContain("─")
  expect(frame).not.toContain("Codex ·")
  expect(frame).not.toContain("$")
})
