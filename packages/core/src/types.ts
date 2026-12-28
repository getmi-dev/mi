// Mi's shared domain types across `core`, `tui`, and `cli`.
// Kept dependency-free so TUI windows import types without pulling SQLite or harness SDKs.

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue | undefined }

export type TokenUsageInfo = {
  input: number
  output: number
  reasoning: number
  cache: {
    read: number
    write: number
  }
}

export type FileDiffInfo = {
  file: string
  patch: string
  additions: number
  deletions: number
  status: "added" | "deleted" | "modified"
  more?: true
}

export type VcsBranch = {
  current?: string
  default?: string
}

export type VcsInfo = {
  provider?: string
  branch: VcsBranch
}

export type VcsFileStatus = {
  file: string
  additions: number
  deletions: number
  status: "added" | "deleted" | "modified"
}

export type FileSystemEntry = {
  path: string
  type: "file" | "directory"
}

export type LocationRef = {
  directory: string
  workspaceID?: string
}

export type LocationPublicRef = {
  directory: string
}

export type LocationPublicInfo = {
  directory: string
  project: {
    id: string
    directory: string
    canonical: string
  }
}

export type LocationGetOutput = LocationPublicInfo

export type Project = {
  id: string
  canonical: string
  vcs?: string
  name?: string
  icon?: { url?: string; override?: string; color?: string }
  commands?: { start?: string }
  time: {
    created: number
    updated: number
    active: number
    archived?: number
  }
  sandboxes: Array<string>
}

export type ModelRef = {
  id: string
  providerID: string
  variant?: string
}

export type PromptMention = {
  start: number
  end: number
  text: string
}

export type PromptFileSource =
  | { type: "inline" }
  | { type: "uri"; uri: string }

export type PromptFileAttachment = {
  data: string
  mime: string
  source: PromptFileSource
  name?: string
  description?: string
  mention?: PromptMention
}

export type PromptMediaFileAttachment = {
  uri: string
  mime: string
  source: PromptFileSource
  name?: string
  description?: string
  mention?: PromptMention
  bytes?: number
  width?: number
  height?: number
}

export type PromptAttachment = PromptFileAttachment | PromptMediaFileAttachment

export type PromptFileInput = {
  uri: string
  name?: string
  description?: string
  mention?: PromptMention
  source?: PromptFileSource
  mime?: string
}

export type PromptAgentAttachment = {
  name: string
  mention?: PromptMention
}

export type PromptSkillAttachment = {
  id: string
  name: string
  text?: string
  mention?: PromptMention
}

export type PromptSkillInput = {
  id: string
  mention?: PromptMention
}

export namespace PromptInput {
  export type FileAttachment = PromptFileInput
  export type AgentAttachment = PromptAgentAttachment
  export type SkillAttachment = PromptSkillInput
  export type Prompt = {
    text: string
    files?: Array<PromptFileInput>
    agents?: Array<PromptAgentAttachment>
    skills?: Array<PromptSkillInput>
    metadata?: Record<string, unknown>
  }
}

export type Prompt = {
  text: string
  files?: Array<PromptAttachment>
  agents?: Array<PromptAgentAttachment>
  skills?: Array<PromptSkillAttachment>
  metadata?: Record<string, unknown>
}

export type SessionRevert = {
  messageID: string
  partID?: string
  snapshot?: string
  files?: Array<FileDiffInfo>
}

export type SessionInfo = {
  id: string
  parentID?: string
  fork?: {
    sessionID: string
    boundary: {
      messageID: string
      partID?: string
    }
  }
  projectID: string
  agent?: string
  model?: ModelRef
  cost: number
  tokens: TokenUsageInfo
  outcome?: "succeeded" | "failed" | "interrupted"
  time: {
    created: number
    updated: number
    busy?: number
    idle?: number
    viewed?: number
    archived?: number
  }
  title?: string
  subpath?: string
  metadata?: Record<string, unknown>
  permissions?: Array<unknown>
  revert?: SessionRevert
  location: LocationPublicRef
}

export type SessionStructuredError = {
  type: string
  message: string
  status?: number
  response?: {
    body: string
  }
  retryAfterMs?: number
}

export type ToolTextContent = {
  type: "text"
  text: string
}

export type ToolFileContent = {
  type: "file"
  uri: string
  mime: string
  name?: string | null
}

export type ToolContent = ToolTextContent | ToolFileContent

export type SessionMessageToolStateStreaming = {
  status: "streaming"
  input: string
}

export type SessionMessageToolStateRunning = {
  status: "running"
  input: Record<string, any>
  metadata: Record<string, any>
  data?: unknown
}

export type SessionMessageToolStateCompleted = {
  status: "completed"
  input: Record<string, any>
  content: [ToolContent, ...Array<ToolContent>]
  metadata?: Record<string, any>
}

export type SessionMessageToolStateError = {
  status: "error"
  input: Record<string, any>
  error: SessionStructuredError
  content?: [ToolContent, ...Array<ToolContent>]
  metadata?: Record<string, any>
}

export type SessionMessageAssistantTool = {
  type: "tool"
  id: string
  name: string
  executed?: boolean
  native?: Record<string, unknown>
  state:
    | SessionMessageToolStateStreaming
    | SessionMessageToolStateRunning
    | SessionMessageToolStateCompleted
    | SessionMessageToolStateError
  time: {
    created: number
    ran?: number
    completed?: number
  }
}

export type SessionMessageAssistantText = {
  type: "text"
  text: string
  native?: Record<string, unknown>
}

export type SessionMessageAssistantReasoning = {
  type: "reasoning"
  text: string
  native?: Record<string, unknown>
  time?: {
    created: number
    completed?: number
  }
}

export type SessionMessageAssistantRetry = {
  attempt: number
  at: number
  error: SessionStructuredError
}

export type SessionMessageAssistant = {
  id: string
  metadata?: Record<string, unknown>
  time: {
    created: number
    firstToken?: number
    streamed?: number
    completed?: number
  }
  type: "assistant"
  agent: string
  model: ModelRef
  content: Array<SessionMessageAssistantText | SessionMessageAssistantReasoning | SessionMessageAssistantTool>
  snapshot?: {
    start?: string
    end?: string
    files?: Array<string>
  }
  finish?: "stop" | "length" | "tool-calls" | "content-filter" | "error" | "unknown"
  rawFinish?: string
  native?: Record<string, unknown>
  cost?: number
  tokens?: TokenUsageInfo
  error?: SessionStructuredError
  retry?: SessionMessageAssistantRetry
}

export type SessionMessageUser = {
  id: string
  metadata?: Record<string, unknown>
  time: {
    created: number
  }
  text: string
  files?: Array<PromptAttachment>
  agents?: Array<PromptAgentAttachment>
  skills?: Array<PromptSkillAttachment>
  type: "user"
}

export type SessionMessageSynthetic = {
  id: string
  metadata?: Record<string, any>
  time: {
    created: number
  }
  text: string
  description?: string
  type: "synthetic"
}

export type SessionMessageSystem = {
  id: string
  metadata?: Record<string, unknown>
  time: {
    created: number
  }
  type: "system"
  text: string
  description?: string
}

export type SessionMessageSkill = {
  id: string
  metadata?: Record<string, unknown>
  time: {
    created: number
  }
  type: "skill"
  skill: string
  name: string
  text: string
}

export type SessionMessageShell = {
  id: string
  metadata?: Record<string, unknown>
  time: {
    created: number
    completed?: number
  }
  type: "shell"
  shellID: string
  command: string
  status: "running" | "exited" | "timeout" | "killed"
  exit?: number | "Infinity" | "-Infinity" | "NaN"
  output?: {
    output: string
    cursor: number
    size: number
    truncated: boolean
  }
}

export type SessionMessageCompactionRunning = {
  type: "compaction"
  id: string
  metadata?: Record<string, unknown>
  time: { created: number }
  status: "running"
  reason: "auto" | "manual"
  summary: string
}

export type SessionMessageCompactionCompleted = {
  type: "compaction"
  id: string
  metadata?: Record<string, unknown>
  time: { created: number }
  status: "completed"
  reason: "auto" | "manual"
  model?: ModelRef
  native?: Record<string, unknown>
  summary: string
  cost?: number
  tokens?: TokenUsageInfo
}

export type SessionMessageCompactionFailed = {
  type: "compaction"
  id: string
  metadata?: Record<string, unknown>
  time: { created: number }
  status: "failed"
  reason: "auto" | "manual"
  error: SessionStructuredError
  cost?: number
  tokens?: TokenUsageInfo
}

export type SessionMessageCompaction =
  | SessionMessageCompactionRunning
  | SessionMessageCompactionCompleted
  | SessionMessageCompactionFailed

export type SessionMessageIdle = {
  id: string
  metadata?: Record<string, unknown>
  time: { created: number }
  type: "idle"
  outcome: "succeeded" | "failed" | "interrupted"
  error?: SessionStructuredError
}

export type SessionMessageAgentSelected = {
  id: string
  metadata?: Record<string, unknown>
  time: { created: number }
  type: "agent-switched"
  agent: string
  previous?: string
}

export type SessionMessageModelSelected = {
  id: string
  metadata?: Record<string, unknown>
  time: { created: number }
  type: "model-switched"
  model: ModelRef
  previous?: ModelRef
}

export type SessionMessageLocationSwitched = {
  id: string
  metadata?: Record<string, unknown>
  time: { created: number }
  type: "location-switched"
  projectID?: string
  subpath?: string
  location: LocationPublicRef
  previous?: {
    location: LocationPublicRef
    projectID?: string
    subpath?: string
  } | null
}

export type SessionMessageInfo =
  | SessionMessageAgentSelected
  | SessionMessageModelSelected
  | SessionMessageLocationSwitched
  | SessionMessageUser
  | SessionMessageSynthetic
  | SessionMessageSystem
  | SessionMessageSkill
  | SessionMessageShell
  | SessionMessageAssistant
  | SessionMessageCompaction
  | SessionMessageIdle

export type SessionInboxDelivery = "steer" | "queue"

export type SessionInboxUserPayload = {
  text: string
  files?: Array<PromptAttachment>
  agents?: Array<PromptAgentAttachment>
  skills?: Array<PromptSkillAttachment>
  metadata?: Record<string, unknown>
}

export type SessionInboxUser = {
  id: string
  sessionID: string
  time: { created: number }
  type: "user"
  payload: SessionInboxUserPayload
  delivery: SessionInboxDelivery
}

export type SessionInboxSynthetic = {
  id: string
  sessionID: string
  time: { created: number }
  type: "synthetic"
  payload: { text: string; description?: string; metadata?: Record<string, unknown> }
  delivery: SessionInboxDelivery
}

export type SessionInboxCompaction = {
  id: string
  sessionID: string
  time: { created: number }
  type: "compaction"
  payload: { model?: ModelRef }
  delivery: SessionInboxDelivery
}

export type SessionInboxMove = {
  id: string
  sessionID: string
  time: { created: number }
  type: "move"
  payload: { location: LocationPublicRef }
  delivery: SessionInboxDelivery
}

export type SessionInboxInfo =
  | SessionInboxUser
  | SessionInboxSynthetic
  | SessionInboxCompaction
  | SessionInboxMove

export type SessionInboxItem =
  | { type: "user"; payload: SessionInboxUserPayload; delivery: SessionInboxDelivery }
  | { type: "synthetic"; payload: { text: string; description?: string; metadata?: Record<string, unknown> }; delivery: SessionInboxDelivery }
  | { type: "compaction"; payload: { model?: ModelRef }; delivery: SessionInboxDelivery }
  | { type: "move"; payload: { location: LocationPublicRef }; delivery: SessionInboxDelivery }

export type SessionInboxEnqueued = {
  id: string
  created: number
  type: "session.inbox.enqueued"
  location?: LocationRef
  data: {
    sessionID: string
    inboxID: string
    item: SessionInboxItem
  }
}

export type PermissionSource = {
  type: "tool"
  messageID: string
  id: string
}

export type PermissionRequest = {
  id: string
  sessionID: string
  action: string
  resources: Array<string>
  save?: Array<string>
  metadata?: Record<string, any>
  source?: PermissionSource
  message?: string
}

export type PermissionReply = "once" | "always" | "project" | "global" | "reject"

export type PermissionReplyInput = {
  readonly sessionID: string
  readonly requestID: string
  readonly decision: PermissionReply
  readonly message?: string
}

export type FormOption = {
  value: string
  label: string
  description?: string
}

export type FormWhen = {
  key: string
  op: "eq" | "neq"
  value: string | number | "Infinity" | "-Infinity" | "NaN" | boolean
}

export type FormStringField = {
  key: string
  title?: string
  description?: string
  required?: boolean
  hidden?: boolean
  when?: Array<FormWhen>
  type: "string"
  format?: "email" | "uri" | "date" | "date-time"
  minLength?: number
  maxLength?: number
  pattern?: string
  placeholder?: string
  default?: string
  options?: Array<FormOption>
  custom?: boolean
}

export type FormNumberField = {
  key: string
  title?: string
  description?: string
  required?: boolean
  hidden?: boolean
  when?: Array<FormWhen>
  type: "number"
  minimum?: number | "Infinity" | "-Infinity" | "NaN"
  maximum?: number | "Infinity" | "-Infinity" | "NaN"
  default?: number | "Infinity" | "-Infinity" | "NaN"
}

export type FormIntegerField = {
  key: string
  title?: string
  description?: string
  required?: boolean
  hidden?: boolean
  when?: Array<FormWhen>
  type: "integer"
  minimum?: number | "Infinity" | "-Infinity" | "NaN"
  maximum?: number | "Infinity" | "-Infinity" | "NaN"
  default?: number | "Infinity" | "-Infinity" | "NaN"
}

export type FormBooleanField = {
  key: string
  title?: string
  description?: string
  required?: boolean
  hidden?: boolean
  when?: Array<FormWhen>
  type: "boolean"
  default?: boolean
}

export type FormMultiselectField = {
  key: string
  title?: string
  description?: string
  required?: boolean
  hidden?: boolean
  when?: Array<FormWhen>
  type: "multiselect"
  options: Array<FormOption>
  minItems?: number
  maxItems?: number
  custom?: boolean
  default?: Array<string>
}

export type FormExternalField = {
  key: string
  type: "external"
  url: string
  title?: string
  description?: string
}

export type FormField =
  | FormStringField
  | FormNumberField
  | FormIntegerField
  | FormBooleanField
  | FormMultiselectField
  | FormExternalField

export type FormValue = string | number | "Infinity" | "-Infinity" | "NaN" | boolean | Array<string>
export type FormAnswer = Record<string, FormValue>

export type FormInfo = {
  id: string
  sessionID: string
  title: string
  metadata?: Record<string, unknown>
  fields: Array<FormField>
}

export type SessionFormReplyInput = {
  readonly sessionID: string
  readonly formID: string
  readonly answer: FormAnswer
}

export type SessionFormCancelInput = {
  readonly sessionID: string
  readonly formID: string
}

export type ShellInfo = {
  id: string
  status: "running" | "exited" | "timeout" | "killed"
  command: string
  cwd: string
  shell: string
  file: string
  pid?: number
  exit?: number
  signal?: string
  metadata: Record<string, any>
  time: {
    started: number
    completed?: number
  }
}

export type AgentInfo = {
  id: string
  name: string
  model?: ModelRef
  description?: string
  mode: "subagent" | "primary" | "all"
  hidden: boolean
  color?: string
  steps?: number
  permissions: Array<unknown>
}

export type ProviderInfo = {
  id: string
  canonical?: string
  name: string
  activation: "auto" | "enabled" | "disabled"
  package: string
}

export type CatalogModelCost = {
  input: number
  output: number
  cache?: {
    read?: number
    write?: number
  }
  contextOver?: number
}

export type CatalogModelInfo = {
  id: string
  modelID: string
  providerID: string
  canonical?: string
  family?: string
  name: string
  capabilities: {
    tools?: boolean
    reasoning?: boolean
    input: Array<string>
    output: Array<string>
  }
  variants: Array<{ id: string }>
  experimental?: {
    speed?: unknown
    promotion?: unknown
  }
  time: {
    released: number
  }
  cost: Array<CatalogModelCost>
  status: "alpha" | "beta" | "deprecated" | "active"
  enabled: boolean
  limit: {
    context: number
    input?: number
    output: number
  }
}

export type CatalogCommandInfo = {
  name: string
  description?: string
  source?: "harness" | "skill" | "mcp"
}

export type SkillInfo = {
  id: string
  name: string
  description?: string
  origin?: "shared" | "project" | "harness"
  autoinvoke?: boolean
  path: string
  content: string
}

export type UsageLimitsBudget = {
  id: string
  limit: number
  spent: number
  scope: "each" | "combined"
  per: "set" | "model"
  coverage: "all" | "models"
  models: Array<{ providerID: string; modelID: string; name?: string; spent?: number }>
  vendors: Array<string>
  inputPriceAtLeast?: number
  picked: boolean
  shared: boolean
  resetsAt: number
  unit?: string
  label?: string
}

export type UsageLimitsInfo = {
  workspace: {
    id: string
    name?: string
    usageURL: string
  }
  budgets: Array<UsageLimitsBudget>
}

export type HarnessStatusKind =
  | "not-installed"
  | "disabled"
  | "signed-in"
  | "signed-out"
  | "error"
  | "warning"
  | "ready"
  | "idle"

export type HarnessView = {
  id: string
  name: string
  status: HarnessStatusKind
  signedIn?: boolean
  account?: string
  plan?: string
  message?: string
  models: number
  idle?: {
    status: HarnessStatusKind
    checkedAt: string | null
    checking: boolean
  }
}

export type WorktreeItem = {
  directory: string
  repo: string
  branch?: string
  managed: boolean
  dirty: boolean
  unpushed: boolean
  merged: boolean
  busy: boolean
  created?: number
}

export type WorktreeCleanup = {
  remove: Array<{ directory: string; branch: string; reason: "merged" | "inactive"; deleteBranch: boolean }>
  kept: Array<{ directory: string; reason: "dirty" | "unpushed" | "busy" }>
  removed: string[]
  failed: Array<{ directory: string; error: string }>
}

export type ListedNativeSession = {
  readonly id: string
  readonly harness: string
  readonly harnessName: string
  readonly title: string
  readonly directory: string
  readonly updated: number
}

export type MiEvent = {
  readonly id: string
  readonly created: number
  readonly type: string
  readonly data: any
  readonly location?: LocationRef
  readonly durable?: { readonly aggregateID: string; readonly seq: number; readonly version?: number }
  readonly metadata?: Record<string, unknown>
}

export type MiEventInput = Omit<MiEvent, "id" | "created"> & {
  readonly id?: string
  readonly created?: number
}

const MEDIA_REF = /^media:([0-9a-f]{64})$/

export function mediaHashFromUri(uri: string | undefined): string | undefined {
  if (!uri) return undefined
  return MEDIA_REF.exec(uri)?.[1]
}
