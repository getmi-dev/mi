// The contract between Mi's core and a harness. A driver only translates: it starts, resumes and forks the
// harness's own sessions, sends prompts, and reports what happens as DriverEvents in Mi's terms. It adds nothing to
// the harness's prompts; its only tools are the MCP servers in StartInput. Permissions and questions go back to the
// core through DriverHost.
import type { FormInfo, TokenUsageInfo } from "./types"
import type { StartAgent } from "./agents"
import type { McpServer } from "./mcp"
import type { ResolvedSandbox } from "./permissions"

/** Build (`default`) or plan mode, as every harness has one. */
export type Agent = "build" | "plan"

export interface ModelInfo {
  readonly id: string
  readonly name: string
  /** Reasoning efforts the model takes, lowest first; the TUI shows them as variants. */
  readonly variants?: ReadonlyArray<string>
  readonly defaultVariant?: string
  readonly contextWindow?: number
}

export type CommandSource = "harness" | "skill" | "mcp"
export type SkillOrigin = "shared" | "project" | "harness"

export interface CommandInfo {
  readonly name: string
  readonly description?: string
  readonly hint?: string
  /** A skill rather than a plain command. */
  readonly skill?: boolean
  /** Finer origin when a harness distinguishes it (e.g. MCP prompt vs built-in command). */
  readonly source?: CommandSource
  /** Where a skill lives: shared (~/.agents/skills), project, or harness-specific. */
  readonly skillOrigin?: SkillOrigin
}

/** One usage window of a plan (five hours, a week…). */
export interface UsageWindow {
  readonly id: string
  readonly label: string
  /** 0–100. */
  readonly usedPercent: number
  readonly resetsAt?: number
}

export interface HarnessStatus {
  readonly installed: boolean
  readonly version?: string
  /** Whether the CLI has a usable sign-in; undefined when unknown. */
  readonly signedIn?: boolean
  readonly account?: string
  readonly plan?: string
  readonly models: ReadonlyArray<ModelInfo>
  readonly defaultModel?: string
  readonly commands?: ReadonlyArray<CommandInfo>
  readonly limits?: ReadonlyArray<UsageWindow>
  /** Why it can't be used, when it can't. */
  readonly problem?: string
  /** Something to know that doesn't stop it working (a version Mi wasn't built for). */
  readonly warning?: string
  readonly checkedAt: number
}

export interface Attachment {
  /** Absolute path of the file on disk. */
  readonly path: string
  readonly mime: string
  readonly name?: string
}

export interface Prompt {
  /** Mi's message ID; drivers echo it in `prompt.delivered`. */
  readonly id: string
  readonly text: string
  readonly files: ReadonlyArray<Attachment>
}

/**
 * How far the harness's own sandbox lets approved actions reach: `full` (Mi's full-access mode) or the project only.
 * Mi's rules decide every action either way; this only sets the harness's second fence.
 */
export type Access = "full" | "project"

export interface StartInput {
  readonly directory: string
  readonly model: string
  readonly variant?: string
  readonly agent: Agent
  readonly access: Access
  /** Resolved OS sandbox policy (from config.json `sandbox` + mode). */
  readonly sandbox?: ResolvedSandbox
  /** True when Mi's permission rules deny `websearch` unconditionally (lets Codex disable native web search). */
  readonly webSearchDenied?: boolean
  /** Resume this native session; a new one when absent. */
  readonly resume?: string
  /** Cumulative USD cost already accounted for on `resume`, when the harness reports session-cumulative totals across resumes. */
  readonly resumeCost?: number
  /** Resume it as it was after this native message (a rewind); the rest is dropped. */
  readonly resumeAt?: string
  /** Mi's own MCP servers, added to the harness's own. */
  readonly mcpServers?: ReadonlyArray<McpServer>
  /** Launching window's shell environment; replaces the shared host's `process.env` as the subprocess base. */
  readonly baseEnv?: Readonly<Record<string, string>>
  /** Extra environment variable overrides layered on top of `baseEnv` (e.g. `MI_MCP_URL`). */
  readonly env?: Readonly<Record<string, string>>
  /**
   * Optional subagent instructions (used when Mi spawns a subagent from a preset in `agents.ts`).
   */
  readonly customAgent?: StartAgent
}

/**
 * A tool call as Mi shows it. `name` is OpenCode's tool name where one fits (bash, read, write, edit, glob, grep,
 * webfetch, websearch, task, todowrite, question, skill), else the harness's own; `input` uses the keys OpenCode's
 * renderers read (command, path, pattern, url, query, todos…).
 */
export interface ToolCall {
  readonly id: string
  readonly name: string
  readonly input: Record<string, unknown>
  /** The harness's own tool name and input, for permission rules. */
  readonly native: { readonly name: string; readonly input: Record<string, unknown> }
}

export type DriverEvent =
  /** The harness named (or renamed, after a reset) its native session. */
  | { readonly type: "native"; readonly id: string }
  /** A turn started: for a prompt Mi sent (`promptId`), or on the harness's own (a background task finished…). */
  | { readonly type: "turn.started"; readonly promptId?: string }
  /** An asynchronous form answer follows the ordinary prompt queue. */
  | { readonly type: "question.answered"; readonly text: string }
  /** A prompt sent while a turn ran reached the model; output after this belongs below it. */
  | { readonly type: "prompt.delivered"; readonly promptId: string }
  /** A prompt sent while a turn ran was dropped by the harness (an interrupt cancelled it); Mi queues it again. */
  | { readonly type: "prompt.dropped"; readonly promptId: string }
  | { readonly type: "text.delta"; readonly id: string; readonly delta: string }
  | { readonly type: "text.done"; readonly id: string; readonly text: string }
  | { readonly type: "reasoning.delta"; readonly id: string; readonly delta: string }
  | { readonly type: "reasoning.done"; readonly id: string; readonly text: string }
  | { readonly type: "tool.started"; readonly call: ToolCall }
  /** Input completed after streaming, or live progress (`metadata.output` for a running command). */
  | { readonly type: "tool.updated"; readonly id: string; readonly input?: Record<string, unknown>; readonly metadata?: Record<string, unknown> }
  | {
      readonly type: "tool.done"
      readonly id: string
      readonly output: string
      readonly error?: string
      readonly metadata?: Record<string, unknown>
      readonly files?: ReadonlyArray<Attachment>
      /** A changed input the renderer needs (an edit's path), when the result tells more than the call did. */
      readonly input?: Record<string, unknown>
    }
  /** The context the last model request used; `cost` in USD is added to the session's, and `nativeCost` records the harness's cumulative total for future resumes. */
  | { readonly type: "usage"; readonly context?: TokenUsageInfo; readonly contextWindow?: number; readonly cost?: number; readonly nativeCost?: number }
  | { readonly type: "limits"; readonly windows: ReadonlyArray<UsageWindow> }
  | { readonly type: "compaction"; readonly status: "started" | "completed" | "failed"; readonly summary?: string; readonly auto?: boolean }
  | { readonly type: "notice"; readonly text: string; readonly level?: "info" | "warning" | "error" }
  | { readonly type: "mcp.blocked"; readonly servers: ReadonlyArray<string>; readonly reason?: string }
  | { readonly type: "commands"; readonly commands: ReadonlyArray<CommandInfo> }
  /** The harness named the session; it replaces a first-prompt title, never one the user gave. */
  | { readonly type: "title"; readonly title: string }
  /** A harness-native subagent started (or was announced). */
  | {
      readonly type: "subagent.started"
      readonly id: string
      readonly parentId?: string
      readonly toolCallId?: string
      readonly title?: string
      readonly agent?: string
      readonly prompt?: string
      readonly model?: string
    }
  /** Metadata or running state changed on a harness-native subagent. */
  | {
      readonly type: "subagent.updated"
      readonly id: string
      readonly title?: string
      readonly agent?: string
      readonly toolCallId?: string
      readonly model?: string
      readonly status?: "running" | "idle"
    }
  /** Live transcript event inside a harness-native subagent. */
  | { readonly type: "subagent.event"; readonly id: string; readonly event: DriverEvent }
  /** A harness-native subagent finished its current run. */
  | {
      readonly type: "subagent.done"
      readonly id: string
      readonly outcome: "succeeded" | "failed" | "interrupted"
      readonly summary?: string
      readonly error?: string
    }
  | {
      readonly type: "turn.completed"
      readonly outcome: "succeeded" | "failed" | "interrupted"
      readonly error?: { readonly type: string; readonly message: string }
      /** The native message a later rewind to this point resumes after. */
      readonly checkpoint?: string
    }

export type PermissionAnswer =
  | { readonly allow: true; readonly input?: Record<string, unknown> }
  | { readonly allow: false; readonly message: string; readonly interrupt?: boolean }

export interface DriverHost {
  emit(event: DriverEvent): void
  /** Mi's rules decide, or the user does. Resolves `allow: false` when the signal aborts. */
  permission(call: ToolCall, signal: AbortSignal): Promise<PermissionAnswer>
  /** Questions for the user; undefined when they dismissed them or the signal aborted. */
  question(form: Pick<FormInfo, "title" | "fields">, signal: AbortSignal): Promise<Record<string, unknown> | undefined>
  log(message: string, extra?: unknown): void
}

export interface DriverSession {
  /** The native session, once the harness named it. */
  readonly nativeId: string | undefined
  /** True when in `plan` mode without native harness plan-mode enforcement (Mi enforces read-only rules). */
  readonly planFallback?: boolean
  /**
   * Starts a turn, or steers the running one: the harness reads it at its next step, or runs it as the next turn
   * when the turn ended first (reported as `turn.started` with its ID). Mi keeps queued prompts itself.
   */
  prompt(prompt: Prompt): Promise<void>
  interrupt(): Promise<void>
  /** Stops a running harness-native subagent by its harness-local ID, when the harness supports it. */
  stopSubagent?(id: string): Promise<void>
  /** Applies to the running session where the harness can; otherwise from the next turn. */
  configure(input: {
    readonly model?: string
    readonly variant?: string
    readonly agent?: Agent
    readonly access?: Access
    readonly sandbox?: ResolvedSandbox
  }): Promise<void>
  /** Compacts the conversation as a turn of its own, reported for the prompt `id`. */
  compact(id: string): Promise<void>
  close(): Promise<void>
}

export interface NativeSession {
  readonly id: string
  readonly title: string
  readonly directory: string
  readonly updated: number
  readonly created?: number
}

/** A native transcript as Mi messages: what the user and the harness said, and the tools it ran. */
export interface NativeMessage {
  readonly id: string
  readonly role: "user" | "assistant"
  readonly time: number
  readonly text?: string
  readonly reasoning?: string
  readonly tools?: ReadonlyArray<ToolCall & { readonly output?: string; readonly error?: string; readonly metadata?: Record<string, unknown> }>
  readonly model?: string
}

export interface Driver {
  /** Stable harness ID, the TUI's provider ID (`claude`, `codex`…). */
  readonly id: string
  readonly name: string
  /**
   * What the harness's own sessions can do. Without `rewind` an undo starts the harness afresh and hands it the
   * transcript; without `forkAt` a fork before a prompt does the same. Both default to true.
   */
  readonly capabilities?: { readonly rewind?: boolean; readonly forkAt?: boolean }
  status(options?: { readonly refresh?: boolean }): Promise<HarnessStatus>
  /** Lightweight rate-limit refresh without a full harness probe. Returns `undefined` when unavailable so cached limits stay. */
  limits?(options?: { readonly force?: boolean }): Promise<ReadonlyArray<UsageWindow> | undefined>
  /** What Mi knows without starting the harness (whether it is installed, its bundled models), before a check. */
  known(): HarnessStatus
  start(input: StartInput, host: DriverHost): DriverSession
  /** A copy of a native session up to (and including) `upTo`, or whole. Returns the copy's ID. */
  fork?(input: { readonly directory: string; readonly id: string; readonly upTo?: string }): Promise<string>
  /** The harness's own sessions, newest first: in a directory, or everywhere. For importing. */
  listNative?(input: { readonly directory?: string; readonly limit: number }): Promise<ReadonlyArray<NativeSession>>
  readNative?(input: { readonly directory: string; readonly id: string }): Promise<ReadonlyArray<NativeMessage>>
}
