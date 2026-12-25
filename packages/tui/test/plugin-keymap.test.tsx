import { beforeEach, expect, test } from "bun:test"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { copyPlugin } from "./fixture/fixture"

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
