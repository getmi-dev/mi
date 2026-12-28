import type {
  AgentInfo,
  CatalogCommandInfo,
  CatalogModelInfo,
  FileDiffInfo,
  FileSystemEntry,
  FormAnswer,
  FormField,
  FormInfo,
  FormValue,
  HarnessStatusKind,
  HarnessView,
  InstallMcpSkillResult,
  InstructionAdoptResult,
  InstructionsStatusReport,
  InstructionSyncResult,
  ListedNativeSession,
  LocationGetOutput,
  LocationPublicInfo,
  LocationPublicRef,
  LocationRef,
  MiEvent,
  MiEventInput,
  ModelRef,
  PermissionReply,
  PermissionReplyInput,
  PermissionRequest,
  Project,
  Prompt,
  PromptAgentAttachment,
  PromptAttachment,
  PromptFileAttachment,
  PromptFileInput,
  PromptFileSource,
  PromptInput,
  PromptMediaFileAttachment,
  PromptMention,
  PromptSkillAttachment,
  PromptSkillInput,
  ProviderInfo,
  SessionFormCancelInput,
  SessionFormReplyInput,
  SessionInboxCompaction,
  SessionInboxDelivery,
  SessionInboxEnqueued,
  SessionInboxInfo,
  SessionInboxItem,
  SessionInboxMove,
  SessionInboxSynthetic,
  SessionInboxUser,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageAssistantReasoning,
  SessionMessageAssistantText,
  SessionMessageAssistantTool,
  SessionMessageCompaction,
  SessionMessageIdle,
  SessionMessageInfo,
  SessionMessageShell,
  SessionMessageSkill,
  SessionMessageSynthetic,
  SessionMessageSystem,
  SessionMessageToolStateCompleted,
  SessionMessageToolStateError,
  SessionMessageToolStateRunning,
  SessionMessageToolStateStreaming,
  SessionMessageUser,
  SessionRevert,
  SessionStructuredError,
  ShellInfo,
  SkillAdoptResult,
  SkillInfo,
  SkillsStatusReport,
  SkillSyncResult,
  SkillToggleResult,
  TokenUsageInfo,
  ToolContent,
  UsageLimitsBudget,
  UsageLimitsInfo,
  VcsBranch,
  VcsFileStatus,
  VcsInfo,
  WorktreeCleanup,
  WorktreeItem,
} from "@mi-code/core"
import { mediaHashFromUri } from "@mi-code/core"

export type {
  AgentInfo,
  CatalogCommandInfo as CommandInfo,
  CatalogModelInfo as ModelInfo,
  FileDiffInfo,
  FileSystemEntry,
  FormAnswer,
  FormField,
  FormInfo,
  FormValue,
  HarnessStatusKind,
  HarnessView,
  InstallMcpSkillResult,
  InstructionAdoptResult,
  InstructionsStatusReport,
  InstructionSyncResult,
  ListedNativeSession as NativeSession,
  LocationGetOutput,
  LocationPublicInfo,
  LocationPublicRef,
  LocationRef,
  MiEvent,
  MiEventInput,
  ModelRef,
  PermissionReply,
  PermissionReplyInput,
  PermissionRequest,
  Project,
  Prompt,
  PromptAgentAttachment,
  PromptAttachment,
  PromptFileAttachment,
  PromptFileInput,
  PromptFileSource,
  PromptInput,
  PromptMediaFileAttachment,
  PromptMention,
  PromptSkillAttachment,
  PromptSkillInput,
  ProviderInfo,
  SessionFormCancelInput,
  SessionFormReplyInput,
  SessionInboxCompaction,
  SessionInboxDelivery,
  SessionInboxEnqueued,
  SessionInboxInfo,
  SessionInboxItem,
  SessionInboxMove,
  SessionInboxSynthetic,
  SessionInboxUser,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageAssistantReasoning,
  SessionMessageAssistantText,
  SessionMessageAssistantTool,
  SessionMessageCompaction,
  SessionMessageIdle,
  SessionMessageInfo,
  SessionMessageShell,
  SessionMessageSkill,
  SessionMessageSynthetic,
  SessionMessageSystem,
  SessionMessageToolStateCompleted,
  SessionMessageToolStateError,
  SessionMessageToolStateRunning,
  SessionMessageToolStateStreaming,
  SessionMessageUser,
  SessionRevert,
  SessionStructuredError,
  ShellInfo,
  SkillAdoptResult,
  SkillInfo,
  SkillsStatusReport,
  SkillSyncResult,
  SkillToggleResult,
  TokenUsageInfo,
  ToolContent,
  UsageLimitsBudget,
  UsageLimitsInfo,
  VcsBranch,
  VcsFileStatus,
  VcsInfo,
  WorktreeCleanup,
  WorktreeItem,
}

export { mediaHashFromUri }

export type FormWithLocation = FormInfo & {
  readonly location?: LocationRef
}

export type DataSessionStatus = "idle" | "running"
export type DataPendingStatus = "starting" | "steering" | "stranded" | "queued"

export class MiClientError extends Error {
  constructor(
    readonly tag: string,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message)
    this.name = tag
  }
}

export function isLocationNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const tag = (error as { tag?: string; _tag?: string })._tag ?? (error as { tag?: string }).tag ?? error.name
  return tag === "LocationNotFoundError"
}

export function isFileNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const tag = (error as { tag?: string; _tag?: string })._tag ?? (error as { tag?: string }).tag ?? error.name
  return tag === "FileNotFoundError"
}

export function isFormNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const tag = (error as { tag?: string; _tag?: string })._tag ?? (error as { tag?: string }).tag ?? error.name
  return tag === "FormNotFoundError"
}

export function isFormAlreadySettledError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const tag = (error as { tag?: string; _tag?: string })._tag ?? (error as { tag?: string }).tag ?? error.name
  return tag === "FormAlreadySettledError"
}

export function isSessionNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const tag = (error as { tag?: string; _tag?: string })._tag ?? (error as { tag?: string }).tag ?? error.name
  return tag === "SessionNotFoundError" || (error as { status?: number }).status === 404
}

export type ConfigDocumentEntry =
  | {
      readonly type: "document"
      readonly info: {
        readonly model?: string | { readonly providerID: string; readonly model: string; readonly variant?: string }
        readonly [key: string]: unknown
      }
    }
  | { readonly type: "other" | (string & {}); readonly info?: never }

export type SessionPromptInput = {
  readonly sessionID: string
  readonly id?: string
  readonly text?: string
  readonly files?: PromptFileInput[]
  readonly agents?: PromptAgentAttachment[]
  readonly skills?: PromptSkillInput[]
  readonly delivery?: SessionInboxDelivery
}

export interface MiClient {
  /** Subscribe to live host and local events. Returns an unsubscribe function. */
  subscribe(listener: (event: MiEvent) => void): () => void
  /** Optional cleanup when the window closes. */
  close?(): void
  /** Emit a local toast notification into this window. */
  notify?(toast: {
    title?: string
    message: string
    variant: "info" | "success" | "warning" | "error"
    duration?: number
  }): void
  /** Optional reconnect callback for managed connections/tests. */
  readonly disconnected?: () => void

  info(): Promise<{
    version: string
    pid: number
    urls: string[]
    paths: { tmp: string }
    capabilities: { persistentPty: boolean }
  }>
  location: {
    get(input?: { location?: LocationRef }): Promise<LocationPublicInfo>
  }
  config?: {
    get(input?: { location?: LocationRef }): Promise<ConfigDocumentEntry[]>
  }
  project: {
    list(): Promise<Project[]>
  }
  file: {
    find(input: {
      query?: string
      type?: "file" | "directory"
      limit?: number
      location?: LocationRef
    }): Promise<{ location: LocationRef; data: FileSystemEntry[] }>
    list(input?: { path?: string; location?: LocationRef }): Promise<{ location: LocationRef; data: FileSystemEntry[] }>
    read(input: { path: string; location?: LocationRef }): Promise<Uint8Array>
  }
  media: {
    get(input: { hash: string }): Promise<Uint8Array>
  }
  vcs: {
    get(input?: { location?: LocationRef }): Promise<{ location: LocationRef; data: VcsInfo | null }>
    status(input?: { location?: LocationRef }): Promise<{ location: LocationRef; data: VcsFileStatus[] }>
  }
  worktree: {
    list(): Promise<WorktreeItem[]>
    cleanup(input: { apply: boolean; manual?: boolean }): Promise<WorktreeCleanup>
    remove(input: { projectID?: string; directory: string; force?: boolean }): Promise<void>
    refresh(input?: { projectID?: string }): Promise<void>
  }
  agent: {
    list(input?: { location?: LocationRef }): Promise<{ location: LocationRef; data: AgentInfo[] }>
  }
  provider: {
    list(input?: { location?: LocationRef }): Promise<{ location: LocationRef; data: ProviderInfo[] }>
  }
  model: {
    list(input?: { location?: LocationRef }): Promise<{ location: LocationRef; data: CatalogModelInfo[] }>
    default(input?: { location?: LocationRef }): Promise<{ location: LocationRef; data: ModelRef }>
  }
  command: {
    list(input?: { location?: LocationRef }): Promise<{ location: LocationRef; data: CatalogCommandInfo[] }>
  }
  skill: {
    list(input?: { location?: LocationRef }): Promise<{ location: LocationRef; data: SkillInfo[] }>
  }
  usage: {
    limits(input?: { location?: LocationRef; refresh?: boolean }): Promise<{ location: LocationRef; data: UsageLimitsInfo | null }>
  }
  harness: {
    list(): Promise<HarnessView[]>
    refresh(id?: string): Promise<HarnessView[]>
    get(id: string): Promise<HarnessView>
  }
  native: {
    list(input: { directory?: string; all?: boolean }): Promise<ListedNativeSession[]>
    import(input: { harness: string; id: string; directory: string; title?: string }): Promise<SessionInfo>
  }
  host: {
    info(): Promise<{ pid: number; build: string; working: boolean }>
    restart(): Promise<{ restarting: boolean }>
  }
  instructions: {
    status(): Promise<InstructionsStatusReport>
    sync(input?: {
      harnesses?: ReadonlyArray<string>
      force?: boolean
      backup?: boolean
      dryRun?: boolean
    }): Promise<InstructionSyncResult>
    unlink(input?: { harnesses?: ReadonlyArray<string>; dryRun?: boolean }): Promise<InstructionSyncResult>
    adopt(input: { from: string; force?: boolean; backup?: boolean }): Promise<InstructionAdoptResult>
  }
  skills: {
    status(): Promise<SkillsStatusReport>
    sync(input?: {
      harnesses?: ReadonlyArray<string>
      force?: boolean
      backup?: boolean
      dryRun?: boolean
    }): Promise<SkillSyncResult>
    toggle(input: { name: string; enabled?: boolean }): Promise<SkillToggleResult>
    adopt(input: { from: string; force?: boolean; backup?: boolean; move?: boolean }): Promise<SkillAdoptResult[]>
    unlink(input?: { harnesses?: ReadonlyArray<string>; dryRun?: boolean }): Promise<SkillSyncResult>
  }
  mcp?: {
    installSkill(input?: { blockedServers?: ReadonlyArray<string>; sync?: boolean }): Promise<InstallMcpSkillResult>
  }
  shell: {
    list?(input?: { location?: LocationRef }): Promise<{ location: LocationRef; data: ShellInfo[] }>
    output(input: {
      id: string
      cursor?: number
      limit?: number
      location?: LocationRef
    }): Promise<{ data: { output: string; cursor: number; size: number; truncated: boolean } }>
  }
  session: {
    list(input?: {
      parentID?: string | null
      archived?: boolean
      search?: string
      directory?: string
      project?: string
      limit?: number
      order?: "asc" | "desc"
    }): Promise<{ data: SessionInfo[] }>
    active(): Promise<{ data: Record<string, { type: "running" }> }>
    get(input: { sessionID: string }): Promise<SessionInfo>
    create(input: {
      id?: string
      title?: string
      agent?: string
      model?: ModelRef
      metadata?: { permissionMode?: string }
      location?: LocationRef
    }): Promise<SessionInfo>
    update(input: {
      sessionID: string
      title?: string
      archived?: boolean
      metadata?: { permissionMode?: string }
    }): Promise<void>
    delete(input: { sessionID: string }): Promise<void>
    remove(input: { sessionID: string }): Promise<void>
    view(input: { sessionID: string; idle?: number }): Promise<void>
    export(input: { sessionID: string }): Promise<{ info: SessionInfo; messages: SessionMessageInfo[] }>
    interrupt(input: { sessionID: string; resume?: boolean }): Promise<{ interrupted: boolean }>
    wait(input: { sessionID: string }): Promise<void>
    switchAgent(input: { sessionID: string; agent: string }): Promise<void>
    switchModel(input: { sessionID: string; model: ModelRef }): Promise<void>
    prompt(input: SessionPromptInput): Promise<{ data: SessionInboxUser }>
    command(input: {
      sessionID: string
      name: string
      text?: string
      files?: PromptFileInput[]
      agents?: PromptAgentAttachment[]
      skills?: PromptSkillInput[]
      delivery?: SessionInboxDelivery
    }): Promise<void>
    skill(input: { sessionID: string; id: string }): Promise<void>
    context(input: {
      sessionID: string
      text: string
      description?: string
      delivery?: SessionInboxDelivery
    }): Promise<{ data: SessionInboxSynthetic }>
    shell(input: { sessionID: string; id?: string; command: string }): Promise<void>
    compact(input: {
      sessionID: string
      id?: string
      model?: ModelRef
      delivery?: SessionInboxDelivery
    }): Promise<{ data: SessionInboxCompaction }>
    fork(input: { sessionID: string; before?: string }): Promise<SessionInfo>
    diff(input: { sessionID: string }): Promise<{ data: FileDiffInfo[] }>
    revert: {
      stage(input: { sessionID: string; messageID: string; files?: boolean }): Promise<{ data: { messageID: string } }>
      clear(input: { sessionID: string }): Promise<void>
      commit(input: { sessionID: string }): Promise<void>
    }
    message: {
      list(input: {
        sessionID: string
        limit?: number
        before?: string
        signal?: AbortSignal
      }): Promise<{ data: SessionMessageInfo[]; cursor?: { next?: string } }>
      get(input: { sessionID: string; messageID: string }): Promise<{ data: SessionMessageInfo }>
    }
    inbox: {
      list(input: { sessionID: string }): Promise<{ data: SessionInboxInfo[] }>
      update(input: { sessionID: string; inboxID: string; delivery: SessionInboxDelivery }): Promise<void>
      cancel(input: { sessionID: string; inboxID: string }): Promise<void>
    }
    permission: {
      list(input: { sessionID: string }): Promise<{ data: PermissionRequest[] }>
      reply(input: PermissionReplyInput): Promise<void>
    }
    form: {
      list(input: { sessionID: string; location?: LocationRef }): Promise<{ data: FormInfo[] }>
      reply(input: SessionFormReplyInput & { location?: LocationRef }): Promise<void>
      cancel(input: SessionFormCancelInput & { location?: LocationRef }): Promise<void>
    }
  }
}
