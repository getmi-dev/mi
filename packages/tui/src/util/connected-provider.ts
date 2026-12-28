import type { ModelInfo, ProviderInfo } from "../client"

// Any listed provider (harness) with at least one active model.
export function hasConnectedProvider(input: {
  integrations?: readonly { connections: readonly unknown[] }[]
  providers: readonly Pick<ProviderInfo, "id">[]
  models: readonly Pick<ModelInfo, "providerID" | "status">[]
}) {
  if (input.integrations?.some((integration) => integration.connections.length > 0)) return true
  const providers = new Set(input.providers.map((provider) => provider.id))
  return input.models.some((model) => model.status !== "deprecated" && providers.has(model.providerID))
}
