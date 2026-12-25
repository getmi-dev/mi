import type { Renderable } from "@opentui/core"
// Mi: the simulation package is not a dependency; this mirrors its SemanticNode shape loosely.
type Definition = { readonly role: string; readonly label?: string; readonly [key: string]: unknown }

const key = Symbol.for("opencode.simulation.semantics")

const bind = (definition: () => Definition) => (renderable: Renderable) => {
  Object.defineProperty(renderable, key, { value: definition, configurable: true })
}

export const SimulationSemantics = { bind }
