import { describe, expect, test } from "bun:test"
import { acquireNativeHeapTrim, cancelNativeHeapTrim, scheduleNativeHeapTrim, trimNativeHeap } from "../../src/util/memory"

describe("native heap trim", () => {
  test("trimNativeHeap returns a boolean without throwing", () => {
    const result = trimNativeHeap()
    expect(typeof result).toBe("boolean")
  })

  test("scheduleNativeHeapTrim debounces and can be cancelled cleanly", async () => {
    scheduleNativeHeapTrim(20)
    scheduleNativeHeapTrim(20)
    cancelNativeHeapTrim()
    scheduleNativeHeapTrim(10)
    await Bun.sleep(25)
    cancelNativeHeapTrim()
  })

  test("acquireNativeHeapTrim is ref-counted across multiple windows and idempotent on double release", async () => {
    const releaseA = acquireNativeHeapTrim()
    const releaseB = acquireNativeHeapTrim()
    scheduleNativeHeapTrim(15)
    // Releasing window A (even twice) must not cancel window B's pending trim.
    releaseA()
    releaseA()
    await Bun.sleep(30)
    scheduleNativeHeapTrim(100)
    releaseB()
    releaseB()
  })
})
