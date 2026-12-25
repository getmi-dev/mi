import { describe, expect, test } from "bun:test"
import { homeFooterVisibility } from "../../src/feature-plugins/home/footer"

describe("home footer visibility", () => {
  test("shows the version once there is room", () => {
    expect(homeFooterVisibility(44)).toEqual({ version: false })
    expect(homeFooterVisibility(64)).toEqual({ version: true })
  })
})
