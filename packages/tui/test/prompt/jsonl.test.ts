import { expect, test } from "bun:test"
import { MAX_FRECENCY_ENTRIES, parseFrecency } from "../../src/prompt/frecency"

test("frecency JSONL skips corruption, keeps latest path state, and limits entries", () => {
  const entries = Array.from({ length: MAX_FRECENCY_ENTRIES + 1 }, (_, index) =>
    JSON.stringify({ path: String(index), frequency: 1, lastOpen: index }),
  )
  entries.push("broken", JSON.stringify({ path: "1000", frequency: 2, lastOpen: 2000 }))
  const result = parseFrecency(entries.join("\n"))
  expect(result).toHaveLength(MAX_FRECENCY_ENTRIES)
  expect(result[0]).toEqual({ path: "1000", frequency: 2, lastOpen: 2000 })
  expect(result.some((entry) => entry.path === "0")).toBe(false)
})
