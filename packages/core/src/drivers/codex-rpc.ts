// JSON-RPC with `codex app-server` over its stdio, built on the shared `StdioRpc` transport.
import { StdioRpc, StdioRpcError, type RpcError, type StdioRpcOptions } from "./stdio-rpc"

export type { RpcError }

export class CodexRpcError extends StdioRpcError {}

export type CodexRpcOptions = Omit<StdioRpcOptions, "label" | "jsonrpcVersion">

export class CodexRpc extends StdioRpc {
  constructor(options: CodexRpcOptions) {
    super({ ...options, label: "Codex" })
  }

  override request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    return super.request<T>(method, params, timeoutMs).catch((error: unknown) => {
      if (error instanceof StdioRpcError && !(error instanceof CodexRpcError)) {
        throw new CodexRpcError(error.method, error.error)
      }
      throw error
    })
  }
}
