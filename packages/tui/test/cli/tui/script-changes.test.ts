import { expect, test } from "bun:test"
import { changeCounts } from "../../../src/routes/session"

test("a change without its diff shows its counts, or only its path", () => {
  const text = (file: { additions?: number; deletions?: number }) => {
    const counts = changeCounts(file)
    return counts ? [counts.additions, counts.deletions].filter(Boolean).join(" ") + counts.unit : undefined
  }
  expect(text({ additions: 2, deletions: 0 })).toBe("+2 lines")
  expect(text({ deletions: 40 })).toBe("-40 lines")
  expect(text({ deletions: 1 })).toBe("-1 line")
  expect(text({ additions: 5, deletions: 1 })).toBe("+5 -1 lines")
  expect(text({ additions: 0, deletions: 0 })).toBeUndefined()
  expect(text({})).toBeUndefined()
})
