// MCP servers' questions as OpenCode forms, and the answers typed back as their schema says.
import { expect, test } from "bun:test"
import { elicitationForm, elicitationResult } from "../src/elicitation"

const schema = {
  type: "object",
  properties: {
    name: { type: "string", title: "Name", minLength: 1 },
    size: { type: "string", enum: ["s", "m"], enumNames: ["Small", "Medium"] },
    count: { type: "integer", minimum: 1 },
    ok: { type: "boolean", default: true },
    tags: { type: "array", items: { anyOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }] } },
    blob: { type: "object" },
  },
  required: ["name"],
}

test("a schema's fields become form fields; the server's message goes with the first", () => {
  const form = elicitationForm({ server: "github", message: "Pick a repo", schema })
  expect(form.title).toBe("github asks")
  expect(form.fields).toEqual([
    { key: "name", title: "Name", description: "Pick a repo", required: true, type: "string", minLength: 1 },
    { key: "size", title: "size", required: false, type: "string", options: [{ value: "s", label: "Small" }, { value: "m", label: "Medium" }], custom: false },
    { key: "count", title: "count", required: false, type: "integer", minimum: 1 },
    { key: "ok", title: "ok", required: false, type: "boolean", default: true },
    { key: "tags", title: "tags", required: false, type: "multiselect", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
  ] as never)
})

test("answers are typed by the schema; no answers decline", () => {
  const request = { server: "github", message: "x", schema }
  expect(elicitationResult(request, { name: "mi", count: "3", ok: "false", tags: "a", size: "" })).toEqual({
    action: "accept",
    content: { name: "mi", count: 3, ok: false, tags: ["a"] },
  })
  expect(elicitationResult(request, undefined)).toEqual({ action: "decline" })
})

test("a link to open asks the user to confirm when done", () => {
  const request = { server: "linear", message: "Sign in", url: "https://linear.app/auth" }
  const form = elicitationForm(request)
  expect(form.fields[0]).toMatchObject({ type: "boolean", description: expect.stringContaining("https://linear.app/auth") })
  expect(elicitationResult(request, { confirmed: true })).toEqual({ action: "accept" })
  expect(elicitationResult(request, { confirmed: false })).toEqual({ action: "decline" })
})

test("malformed schemas, typeless enums, array defaults and invalid numbers are handled safely", () => {
  const messy = {
    required: "not-an-array",
    properties: {
      badProp: null,
      emptyEnum: { type: "string", enum: [] },
      badOneOf: { type: "string", oneOf: [null, "x"] },
      env: { enum: ["dev", "prod"] },
      tags: { type: "array", items: { enum: ["a", "b"] }, default: ["a", 42] },
      num: { type: "number" },
      int: { type: "integer" },
    },
  }
  const form = elicitationForm({ server: "srv", message: "Fill", schema: messy })
  expect(form.fields.map((field) => field.key)).toEqual(["emptyEnum", "badOneOf", "env", "tags", "num", "int"])
  expect(form.fields[0]).not.toHaveProperty("options")
  expect(form.fields[1]).not.toHaveProperty("options")
  expect(form.fields[2]).toMatchObject({ key: "env", type: "string", options: [{ value: "dev", label: "dev" }, { value: "prod", label: "prod" }], custom: false })
  expect(form.fields[3]).toMatchObject({ key: "tags", type: "multiselect", default: ["a"] })

  expect(
    elicitationResult(
      { server: "srv", message: "Fill", schema: messy },
      { env: "prod", num: "not-a-number", int: "Infinity", emptyEnum: null, tags: ["b"] },
    ),
  ).toEqual({
    action: "accept",
    content: { env: "prod", tags: ["b"] },
  })
})
