import { beforeEach, expect, test } from "bun:test"
import path from "node:path"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { copyPlugin, tmpdir } from "./fixture/fixture"

beforeEach(() => {
  takeDraft(undefined)
})

test("a component layer ends when its component unmounts while the plugin stays active", async () => {
  await using plugin = await copyPlugin("setup-keymap")
  await using setup = await createAppFixture({ config: { animations: false, plugins: { [plugin.directory]: true } } })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Fixture ready generation 1"))

  setup.mockInput.pressKey("F8")
  await setup.waitForFrame((frame) => frame.includes("Fixture dialog"))
  setup.mockInput.pressKey("F11")
  await setup.waitForFrame((frame) => frame.includes("Dialog keymap ran 1"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("Fixture dialog"))

  setup.mockInput.pressKey("g", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Setup keymap ran 1"))
  setup.mockInput.pressKey("F11")
  await Bun.sleep(50)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("Setup keymap ran 1")
  expect(setup.captureCharFrame()).not.toContain("Dialog keymap ran 2")
})

test("a component layer ends with its activation on reload while the component stays mounted", async () => {
  await using plugin = await copyPlugin("setup-keymap")
  await using setup = await createAppFixture({ config: { animations: false, plugins: { [plugin.directory]: true } } })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Fixture ready generation 1"))

  setup.mockInput.pressKey("F8")
  await setup.waitForFrame((frame) => frame.includes("Fixture dialog"))
  setup.mockInput.pressKey("F11")
  await setup.waitForFrame((frame) => frame.includes("Dialog keymap ran 1"))

  await Bun.write(plugin.entry, (await Bun.file(plugin.entry).text()).replace("generation 1", "generation 2"))
  await setup.waitForFrame((frame) => frame.includes("Fixture ready generation 2"))
  setup.mockInput.pressKey("g", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Setup keymap ran 1"))
  setup.mockInput.pressKey("F11")
  await Bun.sleep(50)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("Setup keymap ran 1")
  expect(setup.captureCharFrame()).toContain("Fixture dialog")
  expect(setup.captureCharFrame()).not.toContain("Dialog keymap ran 2")
})

test("plugin ctx.keymap.layer slash and palette commands are visible without mode: global while bindings stay modal-isolated", async () => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "tui.tsx")
  await Bun.write(
    entry,
    `import { Plugin } from "@opencode/plugin/tui"
export default Plugin.define({
  id: "deploy-default-mode",
  setup(ctx) {
    let runs = 0
    ctx.keymap.layer(() => ({
      commands: [
        {
          id: "deploy.env",
          title: "Switch deploy environment",
          palette: true,
          slash: { name: "deploy-env" },
          bind: "f9",
          run: () => ctx.ui.toast.show({ message: \`Deploy env ran \${++runs}\` }),
        },
      ],
    }))
    ctx.ui.toast.show({ message: "Deploy plugin ready" })
  },
})
`,
  )
  await using setup = await createAppFixture({
    config: { animations: false, plugins: { [dir.path]: true } },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Deploy plugin ready"))

  // 1. Visible and runnable via `/` autocomplete without `mode: "global"`.
  await setup.mockInput.typeText("/deploy-env")
  await setup.waitForFrame((frame) => frame.includes("/deploy-env"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Deploy env ran 1"))

  // 2. Visible in `ctrl+p` Command Palette without `mode: "global"`, while `f9` stays isolated in modal mode.
  setup.mockInput.pressKey("p", { ctrl: true })
  await setup.waitForFrame((frame) => frame.includes("Search commands"))
  setup.mockInput.pressKey("F9")
  await Bun.sleep(40)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("Deploy env ran 2")

  await setup.mockInput.typeText("Switch deploy environment")
  await setup.waitForFrame((frame) => frame.includes("Switch deploy environment"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Deploy env ran 2"))
})
