// Direct HTTP + SSE client for `opencode serve` (zero `@opencode/client` dependency).
import type {
  AgentInfo,
  CatalogCommandInfo,
  CatalogModelInfo,
  FormInfo,
  ModelRef,
  PermissionRequest,
  ProviderInfo as CoreProviderInfo,
  SessionFormReplyInput,
  SessionInfo as CoreSessionInfo,
  SessionMessageInfo,
  SkillInfo,
  TokenUsageInfo,
  ToolContent,
  UsageLimitsInfo,
} from "../types"

export interface PermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "ask" | "deny"
}

export type OpenCodeProviderInfo = CoreProviderInfo & { readonly integrationID?: string }
export type OpenCodeModelInfo = CatalogModelInfo & { readonly type?: string }
export type OpenCodeSessionInfo = CoreSessionInfo & { readonly permissions?: ReadonlyArray<PermissionRule> }

export interface IntegrationConnection {
  readonly id?: string
  readonly type: "env" | "credential" | string
  readonly status?: { readonly status: string; readonly message?: string }
}

export interface IntegrationInfo {
  readonly id: string
  readonly name?: string
  readonly connections?: ReadonlyArray<IntegrationConnection>
}

export interface CredentialEntry {
  readonly id: string
  readonly integrationID: string
  readonly label?: string
  readonly active?: boolean
  readonly value:
    | { readonly type: "oauth"; readonly expires: number; readonly refresh?: string; readonly methodID?: string; readonly access?: string }
    | { readonly type: "api" | "token" | "key" | "env"; readonly [key: string]: unknown }
}

export type OpenCodeUsageMeter = {
  readonly limited: boolean
  readonly percent: number
  readonly resetsAt: number
}

export type OpenCodeUsageLimitsInfo = UsageLimitsInfo & {
  readonly go?: {
    readonly rolling: OpenCodeUsageMeter
    readonly weekly: OpenCodeUsageMeter
    readonly monthly: OpenCodeUsageMeter
  }
}

export type OpenCodeEvent =
  | { readonly id?: string; readonly created?: number; readonly type: "server.connected"; readonly data: Record<string, unknown> }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.created"
      readonly data: {
        readonly sessionID: string
        readonly parentID?: string
        readonly title?: string
        readonly agent?: string
        readonly model?: ModelRef
      }
    }
  | { readonly id?: string; readonly created?: number; readonly type: "session.renamed"; readonly data: { readonly sessionID: string; readonly title: string } }
  | { readonly id?: string; readonly created?: number; readonly type: "session.execution.started"; readonly data: { readonly sessionID: string } }
  | { readonly id?: string; readonly created?: number; readonly type: "session.execution.succeeded"; readonly data: { readonly sessionID: string } }
  | { readonly id?: string; readonly created?: number; readonly type: "session.execution.interrupted"; readonly data: { readonly sessionID: string } }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.execution.failed"
      readonly data: { readonly sessionID: string; readonly error: { readonly type?: string; readonly message?: string } }
    }
  | { readonly id?: string; readonly created?: number; readonly type: "session.inbox.delivered"; readonly data: { readonly sessionID: string; readonly inboxID: string } }
  | { readonly id?: string; readonly created?: number; readonly type: "session.inbox.cancelled"; readonly data: { readonly sessionID: string; readonly inboxID: string } }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.step.started"
      readonly data: { readonly sessionID: string; readonly assistantMessageID: string; readonly model: ModelRef }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.step.ended" | "session.step.failed"
      readonly data: { readonly sessionID: string; readonly assistantMessageID: string; readonly tokens?: TokenUsageInfo; readonly cost?: number }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.text.delta" | "session.reasoning.delta"
      readonly data: { readonly sessionID: string; readonly assistantMessageID: string; readonly ordinal: number; readonly delta: string }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.text.ended" | "session.reasoning.ended"
      readonly data: { readonly sessionID: string; readonly assistantMessageID: string; readonly ordinal: number; readonly text: string }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.tool.input.started"
      readonly data: { readonly sessionID: string; readonly assistantMessageID: string; readonly id: string; readonly name: string }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.tool.called"
      readonly data: { readonly sessionID: string; readonly assistantMessageID: string; readonly id: string; readonly input: unknown }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.tool.progress"
      readonly data: { readonly sessionID: string; readonly id: string; readonly metadata?: unknown }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.tool.success"
      readonly data: { readonly sessionID: string; readonly id: string; readonly content: ReadonlyArray<ToolContent>; readonly metadata?: unknown }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.tool.failed"
      readonly data: {
        readonly sessionID: string
        readonly id: string
        readonly content?: ReadonlyArray<ToolContent>
        readonly error: { readonly message?: string }
        readonly metadata?: unknown
      }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.compaction.started"
      readonly data: { readonly sessionID: string; readonly reason?: string }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.compaction.ended"
      readonly data: { readonly sessionID: string; readonly text?: string; readonly reason?: string; readonly tokens?: TokenUsageInfo; readonly cost?: number }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.compaction.failed"
      readonly data: { readonly sessionID: string; readonly reason?: string; readonly error: { readonly message?: string } }
    }
  | {
      readonly id?: string
      readonly created?: number
      readonly type: "session.retry.scheduled"
      readonly data: { readonly sessionID: string; readonly attempt: number; readonly error: { readonly message?: string } }
    }
  | { readonly id?: string; readonly created?: number; readonly type: "permission.asked"; readonly data: PermissionRequest }
  | { readonly id?: string; readonly created?: number; readonly type: "permission.replied"; readonly data: { readonly sessionID: string; readonly requestID: string } }
  | { readonly id?: string; readonly created?: number; readonly type: "form.created"; readonly data: { readonly form: FormInfo } }
  | { readonly id?: string; readonly created?: number; readonly type: "form.replied" | "form.cancelled"; readonly data: { readonly sessionID: string; readonly id: string } }
  | { readonly id?: string; readonly created?: number; readonly type: "other"; readonly data: Record<string, unknown> }

export class OpenCodeHttpError extends Error {
  constructor(
    readonly tag: string,
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = tag
  }
}

const errorTag = (error: unknown): string | undefined => {
  if (error instanceof OpenCodeHttpError) return error.tag
  if (typeof error === "object" && error !== null) {
    const rec = error as { _tag?: unknown; tag?: unknown; name?: unknown }
    if (typeof rec._tag === "string") return rec._tag
    if (typeof rec.tag === "string") return rec.tag
    if (typeof rec.name === "string") return rec.name
  }
  return undefined
}

export const isUnauthorizedError = (error: unknown): boolean =>
  errorTag(error) === "UnauthorizedError" || (error instanceof OpenCodeHttpError && error.status === 401)
export const isAgentNotFoundError = (error: unknown): boolean => errorTag(error) === "AgentNotFoundError"
export const isPermissionNotFoundError = (error: unknown): boolean => errorTag(error) === "PermissionNotFoundError"
export const isFormNotFoundError = (error: unknown): boolean => errorTag(error) === "FormNotFoundError"
export const isFormAlreadySettledError = (error: unknown): boolean => errorTag(error) === "FormAlreadySettledError"

type LocationInput = { readonly location: { readonly directory: string } }

export interface OpenCodeClient {
  readonly server: {
    info(): Promise<{ readonly version?: string; readonly pid: number; readonly urls: ReadonlyArray<string>; readonly paths: { readonly tmp: string } }>
  }
  readonly event: {
    subscribe(options?: { readonly signal?: AbortSignal }): AsyncIterable<OpenCodeEvent>
  }
  readonly model: {
    list(input: LocationInput): Promise<{ readonly data: ReadonlyArray<OpenCodeModelInfo> }>
    default(input: LocationInput): Promise<{ readonly data: ModelRef | null }>
  }
  readonly provider: {
    list(input: LocationInput): Promise<{ readonly data: ReadonlyArray<OpenCodeProviderInfo> }>
  }
  readonly integration: {
    list(input: LocationInput): Promise<{ readonly data: ReadonlyArray<IntegrationInfo> }>
  }
  readonly credential: {
    list(): Promise<ReadonlyArray<CredentialEntry>>
  }
  readonly agent: {
    list(input: LocationInput): Promise<{ readonly data: ReadonlyArray<AgentInfo> }>
  }
  readonly command: {
    list(input: LocationInput): Promise<{ readonly data: ReadonlyArray<CatalogCommandInfo> }>
  }
  readonly skill: {
    list(input: LocationInput): Promise<{ readonly data: ReadonlyArray<SkillInfo> }>
  }
  readonly usage: {
    limits(input: LocationInput): Promise<{ readonly data: OpenCodeUsageLimitsInfo | null }>
  }
  readonly permission: {
    reply(input: { readonly sessionID: string; readonly requestID: string; readonly decision: "once" | "always" | "reject"; readonly message?: string }): Promise<void>
  }
  readonly message: {
    list(input: { readonly sessionID: string; readonly limit?: number; readonly cursor?: string; readonly order?: "asc" | "desc" }): Promise<{
      readonly data: ReadonlyArray<SessionMessageInfo>
      readonly cursor: { readonly next?: string | null }
    }>
  }
  readonly session: {
    list(input: { readonly limit?: number; readonly order?: "asc" | "desc"; readonly parentID?: string | null; readonly directory?: string }): Promise<{
      readonly data: ReadonlyArray<OpenCodeSessionInfo>
    }>
    get(input: { readonly sessionID: string }): Promise<OpenCodeSessionInfo>
    create(input: {
      readonly location: { readonly directory: string }
      readonly agent?: string
      readonly model?: ModelRef
      readonly permissions?: ReadonlyArray<PermissionRule>
    }): Promise<OpenCodeSessionInfo>
    update(input: { readonly sessionID: string; readonly permissions?: ReadonlyArray<PermissionRule> }): Promise<void>
    switchAgent(input: { readonly sessionID: string; readonly agent: string }): Promise<void>
    switchModel(input: { readonly sessionID: string; readonly model: ModelRef }): Promise<void>
    prompt(input: {
      readonly sessionID: string
      readonly id?: string
      readonly text: string
      readonly files?: ReadonlyArray<{ readonly uri: string; readonly name?: string }>
      readonly delivery?: "steer" | "queue"
    }): Promise<unknown>
    compact(input: { readonly sessionID: string; readonly id?: string }): Promise<unknown>
    interrupt(input: { readonly sessionID: string }): Promise<unknown>
    fork(input: { readonly sessionID: string; readonly before?: string }): Promise<OpenCodeSessionInfo>
    revert: {
      stage(input: { readonly sessionID: string; readonly messageID: string; readonly files?: boolean }): Promise<unknown>
      commit(input: { readonly sessionID: string }): Promise<void>
    }
    form: {
      reply(input: { readonly sessionID: string; readonly formID: string; readonly answer: SessionFormReplyInput["answer"] }): Promise<void>
      cancel(input: { readonly sessionID: string; readonly formID: string }): Promise<void>
    }
  }
  readonly experimental: {
    session: {
      instructions: {
        entry: {
          put(input: { readonly sessionID: string; readonly key: string; readonly value: string }): Promise<void>
        }
      }
    }
  }
}

export function createOpenCodeClient(options: { readonly baseUrl: string; readonly headers?: Readonly<Record<string, string>> }): OpenCodeClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "")
  const baseHeaders = options.headers ?? {}

  const locParams = (input: LocationInput) => {
    const params = new URLSearchParams()
    params.set("location[directory]", input.location.directory)
    return params
  }

  async function request<T = unknown>(
    method: string,
    pathname: string,
    opts?: { readonly params?: URLSearchParams; readonly body?: unknown },
  ): Promise<T> {
    const query = opts?.params && [...opts.params.keys()].length > 0 ? `?${opts.params.toString()}` : ""
    const headers: Record<string, string> = { ...baseHeaders }
    const init: RequestInit = { method, headers }
    if (opts?.body !== undefined) {
      headers["content-type"] = "application/json"
      init.body = JSON.stringify(opts.body)
    }
    const response = await fetch(`${baseUrl}${pathname}${query}`, init)
    if (!response.ok) {
      const text = await response.text().catch(() => "")
      let tag = response.status === 401 ? "UnauthorizedError" : "RequestError"
      let message = text || `HTTP ${response.status}`
      try {
        const parsed = JSON.parse(text) as { _tag?: string; name?: string; message?: string }
        if (parsed._tag) tag = parsed._tag
        else if (parsed.name) tag = parsed.name
        if (parsed.message) message = parsed.message
      } catch {
        // Keep raw body text.
      }
      throw new OpenCodeHttpError(tag, response.status, message)
    }
    if (response.status === 204) return undefined as T
    const text = await response.text()
    return (text ? JSON.parse(text) : undefined) as T
  }

  return {
    server: {
      info: () => request("GET", "/api/info"),
    },
    event: {
      async *subscribe(opts) {
        const response = await fetch(`${baseUrl}/api/event`, {
          headers: { ...baseHeaders, accept: "text/event-stream" },
          signal: opts?.signal,
        })
        if (!response.ok || !response.body) {
          throw new OpenCodeHttpError(
            response.status === 401 ? "UnauthorizedError" : "EventStreamError",
            response.status,
            `Failed to subscribe to OpenCode event stream (HTTP ${response.status})`,
          )
        }
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ""
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let sep = buffer.indexOf("\n\n")
            while (sep >= 0) {
              const block = buffer.slice(0, sep)
              buffer = buffer.slice(sep + 2)
              const dataLines: string[] = []
              for (const line of block.split("\n")) {
                if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart())
              }
              if (dataLines.length > 0) {
                const raw = dataLines.join("\n").trim()
                if (raw) {
                  try {
                    yield JSON.parse(raw) as OpenCodeEvent
                  } catch {
                    // Ignore malformed SSE frames.
                  }
                }
              }
              sep = buffer.indexOf("\n\n")
            }
          }
        } finally {
          reader.releaseLock()
        }
      },
    },
    model: {
      list: (input) => request("GET", "/api/model", { params: locParams(input) }),
      default: (input) => request("GET", "/api/model/default", { params: locParams(input) }),
    },
    provider: {
      list: (input) => request("GET", "/api/provider", { params: locParams(input) }),
    },
    integration: {
      list: (input) => request("GET", "/api/integration", { params: locParams(input) }),
    },
    credential: {
      list: async () => (await request<{ readonly data?: ReadonlyArray<CredentialEntry> }>("GET", "/api/credential"))?.data ?? [],
    },
    agent: {
      list: (input) => request("GET", "/api/agent", { params: locParams(input) }),
    },
    command: {
      list: (input) => request("GET", "/api/command", { params: locParams(input) }),
    },
    skill: {
      list: (input) => request("GET", "/api/skill", { params: locParams(input) }),
    },
    usage: {
      limits: (input) => request("GET", "/api/experimental/usage/limits", { params: locParams(input) }),
    },
    permission: {
      reply: (input) =>
        request("POST", `/api/session/${encodeURIComponent(input.sessionID)}/permission/${encodeURIComponent(input.requestID)}/reply`, {
          body: { decision: input.decision, ...(input.message ? { message: input.message } : {}) },
        }),
    },
    message: {
      list: (input) => {
        const params = new URLSearchParams()
        if (input.limit !== undefined) params.set("limit", String(input.limit))
        if (input.cursor !== undefined) params.set("cursor", input.cursor)
        if (input.order !== undefined) params.set("order", input.order)
        return request("GET", `/api/session/${encodeURIComponent(input.sessionID)}/message`, { params })
      },
    },
    session: {
      list: (input) => {
        const params = new URLSearchParams()
        if (input.limit !== undefined) params.set("limit", String(input.limit))
        if (input.order !== undefined) params.set("order", input.order)
        if (input.parentID !== undefined) params.set("parentID", input.parentID === null ? "null" : input.parentID)
        if (input.directory !== undefined) params.set("directory", input.directory)
        return request("GET", "/api/session", { params })
      },
      get: async (input) => (await request<{ readonly data: OpenCodeSessionInfo }>("GET", `/api/session/${encodeURIComponent(input.sessionID)}`)).data,
      create: async (input) => (await request<{ readonly data: OpenCodeSessionInfo }>("POST", "/api/session", { body: input })).data,
      update: (input) => {
        const { sessionID, ...body } = input
        return request("PATCH", `/api/session/${encodeURIComponent(sessionID)}`, { body })
      },
      switchAgent: (input) =>
        request("POST", `/api/session/${encodeURIComponent(input.sessionID)}/agent`, { body: { agent: input.agent } }),
      switchModel: (input) =>
        request("POST", `/api/session/${encodeURIComponent(input.sessionID)}/model`, { body: { model: input.model } }),
      prompt: (input) => {
        const { sessionID, ...body } = input
        return request("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, { body })
      },
      compact: (input) => {
        const { sessionID, ...body } = input
        return request("POST", `/api/session/${encodeURIComponent(sessionID)}/compact`, { body })
      },
      interrupt: (input) => request("POST", `/api/session/${encodeURIComponent(input.sessionID)}/interrupt`),
      fork: async (input) => {
        const { sessionID, ...body } = input
        return (await request<{ readonly data: OpenCodeSessionInfo }>("POST", `/api/session/${encodeURIComponent(sessionID)}/fork`, { body })).data
      },
      revert: {
        stage: (input) => {
          const { sessionID, ...body } = input
          return request("POST", `/api/session/${encodeURIComponent(sessionID)}/revert/stage`, { body })
        },
        commit: (input) => request("POST", `/api/session/${encodeURIComponent(input.sessionID)}/revert/commit`),
      },
      form: {
        reply: (input) =>
          request("POST", `/api/session/${encodeURIComponent(input.sessionID)}/form/${encodeURIComponent(input.formID)}/reply`, {
            body: { answer: input.answer },
          }),
        cancel: (input) => request("DELETE", `/api/session/${encodeURIComponent(input.sessionID)}/form/${encodeURIComponent(input.formID)}`),
      },
    },
    experimental: {
      session: {
        instructions: {
          entry: {
            put: (input) =>
              request(
                "PUT",
                `/api/experimental/session/${encodeURIComponent(input.sessionID)}/instructions/entries/${encodeURIComponent(input.key)}`,
                { body: { value: input.value } },
              ),
          },
        },
      },
    },
  }
}
