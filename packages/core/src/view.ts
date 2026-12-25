// A session as the TUI sees it: OpenCode's shapes, built by the core and diffed into OpenCode's events.
import type {
  FormInfo,
  PermissionRequest,
  SessionInboxUser,
  SessionInfo,
  SessionMessageInfo,
  ShellInfo,
  TokenUsageInfo,
} from "@opencode/client"

export interface SessionView {
  readonly info: SessionInfo
  /** Oldest first. A changed message is a new object, so unchanged ones compare equal. */
  readonly messages: ReadonlyArray<SessionMessageInfo>
  readonly permissions: ReadonlyArray<PermissionRequest>
  readonly forms: ReadonlyArray<FormInfo>
  /** Prompts waiting for the running turn: queued behind it, or steered in and not read yet. */
  readonly queued: ReadonlyArray<SessionInboxUser>
  /** IDs of prompts that left the queue to run (not cancelled). */
  readonly started: ReadonlyArray<string>
  /** A turn is running. */
  readonly busy: boolean
  /** Background commands still running. */
  readonly shells: ReadonlyArray<ShellInfo>
}

export const ZERO_TOKENS: TokenUsageInfo = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
