// An MCP server asking the user for input (MCP elicitation), as an OpenCode form: its JSON schema's fields become
// form fields, and the answers go back typed as the schema says. A request to open a link becomes a form that names
// it and asks the user to confirm when they are done.
import type { FormField, FormInfo } from "@opencode/client"

export interface Elicitation {
  readonly server: string
  readonly message: string
  readonly schema?: unknown
  readonly url?: string
}

/** An answer to one field, as MCP allows. */
export type ElicitationValue = string | number | boolean | string[]

export type ElicitationResult = {
  readonly action: "accept" | "decline"
  readonly content?: Record<string, ElicitationValue>
}

type Schema = {
  type?: string
  title?: string
  description?: string
  enum?: unknown[]
  enumNames?: string[]
  oneOf?: Array<{ const?: unknown; title?: string }>
  anyOf?: Array<{ const?: unknown; title?: string }>
  items?: Schema
  format?: string
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
  default?: unknown
}

const URL_CONFIRMED = "confirmed"

/** The form for an elicitation; `fields` is empty when the schema has none Mi can show. */
export function elicitationForm(request: Elicitation): Pick<FormInfo, "title" | "fields"> {
  const title = `${request.server} asks`
  if (request.url)
    return {
      title,
      fields: [
        {
          type: "boolean",
          key: URL_CONFIRMED,
          title: "Done",
          description: `${request.message}\n\nOpen ${request.url} and confirm here when you are done.`,
          required: true,
        },
      ] as unknown as FormInfo["fields"],
    }
  const schema = isRecord(request.schema) ? request.schema : {}
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === "string") : [])
  const properties = isRecord(schema.properties) ? schema.properties : {}
  const fields = Object.entries(properties).flatMap(([key, property]) => {
    if (!isRecord(property)) return []
    const field = fieldOf(key, property as Schema, required.has(key))
    return field ? [field] : []
  })
  // The server's message goes with the first field, as the form's description.
  if (fields[0]) fields[0] = { ...fields[0], description: [request.message, fields[0].description].filter(Boolean).join("\n\n") }
  return { title, fields: fields as unknown as FormInfo["fields"] }
}

function fieldOf(key: string, property: Schema, required: boolean): FormField | undefined {
  const base = { key, title: property.title ?? key, ...(property.description ? { description: property.description } : {}), required }
  const options = choices(property)
  const type = property.type ?? (options ? "string" : undefined)
  switch (type) {
    case "string":
      return {
        ...base,
        type: "string",
        ...(options ? { options, custom: false } : {}),
        ...(property.format && ["email", "uri", "date", "date-time"].includes(property.format) ? { format: property.format as "email" } : {}),
        ...(property.minLength !== undefined ? { minLength: property.minLength } : {}),
        ...(property.maxLength !== undefined ? { maxLength: property.maxLength } : {}),
        ...(typeof property.default === "string" ? { default: property.default } : {}),
      }
    case "number":
    case "integer":
      return {
        ...base,
        type,
        ...(property.minimum !== undefined ? { minimum: property.minimum } : {}),
        ...(property.maximum !== undefined ? { maximum: property.maximum } : {}),
        ...(typeof property.default === "number" ? { default: property.default } : {}),
      }
    case "boolean":
      return { ...base, type: "boolean", ...(typeof property.default === "boolean" ? { default: property.default } : {}) }
    case "array": {
      const items = isRecord(property.items) ? choices(property.items as Schema) : undefined
      if (!items) return undefined
      const defaults = Array.isArray(property.default) ? property.default.filter((item): item is string => typeof item === "string") : undefined
      return {
        ...base,
        type: "multiselect",
        options: items,
        ...(property.minItems !== undefined ? { minItems: property.minItems } : {}),
        ...(property.maxItems !== undefined ? { maxItems: property.maxItems } : {}),
        ...(defaults ? { default: defaults } : {}),
      }
    }
    default:
      return undefined
  }
}

/** An enum's values with their titles: `enum` (+ legacy `enumNames`), or `oneOf`/`anyOf` of `const`s. */
function choices(property: Schema) {
  if (Array.isArray(property.enum)) {
    if (property.enum.length === 0) return undefined
    return property.enum.map((value, index) => ({
      value: String(value),
      label: Array.isArray(property.enumNames) && typeof property.enumNames[index] === "string" ? property.enumNames[index]! : String(value),
    }))
  }
  const list = property.oneOf ?? property.anyOf
  if (Array.isArray(list) && list.length > 0 && list.every((item) => isRecord(item) && "const" in item))
    return list.map((item) => ({ value: String(item.const), label: typeof item.title === "string" ? item.title : String(item.const) }))
  return undefined
}

/** The user's answers as the server wants them: typed by its schema; undefined answers decline. */
export function elicitationResult(request: Elicitation, answers: Record<string, unknown> | undefined): ElicitationResult {
  if (!answers) return { action: "decline" }
  if (request.url) return answers[URL_CONFIRMED] === true || answers[URL_CONFIRMED] === "true" ? { action: "accept" } : { action: "decline" }
  const schema = isRecord(request.schema) ? request.schema : {}
  const properties = isRecord(schema.properties) ? schema.properties : {}
  const content: Record<string, ElicitationValue> = {}
  for (const [key, property] of Object.entries(properties)) {
    if (!isRecord(property)) continue
    const value = answers[key]
    if (value === undefined || value === null || value === "") continue
    const parsed = typed(property as Schema, value)
    if (parsed !== undefined) content[key] = parsed
  }
  return { action: "accept", content }
}

function typed(property: Schema, value: unknown): ElicitationValue | undefined {
  switch (property.type) {
    case "number": {
      const num = Number(value)
      return Number.isFinite(num) ? num : undefined
    }
    case "integer": {
      const num = Number(value)
      return Number.isFinite(num) ? Math.trunc(num) : undefined
    }
    case "boolean":
      return value === true || value === "true"
    case "array":
      return [value].flat().map(String)
    default:
      return String(value)
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
