// Incremental reader and parsers for Antigravity's on-disk brain transcripts
// (`~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl`).
// agy 1.5.x does not emit ACP `subagent_update` events or stream subagent text/done signals over ACP, so the
// driver pairs ACP's `<conversationId>:` tool prefixes with these transcripts to link subagents, stream their
// thoughts/text/usage, and detect when they finish or fail.
import { closeSync, openSync, readSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const MAX_CHUNK_BYTES = 2 * 1024 * 1024
const INITIAL_PROMPT_READ_BYTES = 64 * 1024
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CREATED_JSON_RE = /Created the following subagent:\s*(\{[\s\S]*?\})/
const CREATED_CONV_RE = /Created the following subagent:[\s\S]*?"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i
const CREATED_LOG_RE = /"logAbsoluteUri"\s*:\s*"([^"]+)"/
const SYSTEM_MESSAGE_RE = /\[Message\]\s+[^\n]*?\bsender=([^\s]+)[^\n]*?\bcontent=([\s\S]*)$/
const SUBAGENT_ERROR_RE = /with id "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})" encountered an error[^:]*:\s*([\s\S]+)/i
const SUBAGENT_STOPPED_RE = /with id "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"\s+([^\n]*(?:error|failed|stopped)[^\n]*)/i
const RESTART_NOTICE_RE = /All your subagents and background tasks have been stopped/i

export interface BrainStep {
  readonly step_index?: number
  readonly source?: string
  readonly type?: string
  readonly status?: string
  readonly model?: string
  readonly thinking?: string
  readonly content?: string
  readonly input_tokens?: number
  readonly cache_read_tokens?: number
  readonly output_tokens?: number
  readonly tool_calls?: ReadonlyArray<{ readonly name?: string; readonly args?: Record<string, unknown> }>
}

export const defaultBrainDir = () => path.join(os.homedir(), ".gemini", "antigravity-cli", "brain")

export const transcriptPath = (brainDir: string, convId: string) =>
  path.join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl")

export function fileUriToPath(uri: string): string | undefined {
  if (!uri.startsWith("file://")) return undefined
  try {
    return Bun.fileURLToPath(uri)
  } catch {
    return undefined
  }
}

/** Byte-offset JSONL tail that only advances past complete newline-terminated lines. */
export class JsonlTail {
  private offset: number

  constructor(
    readonly filePath: string,
    initialOffset = 0,
  ) {
    this.offset = Math.max(0, initialOffset)
  }

  static sizeOf(filePath: string): number {
    try {
      return statSync(filePath).size
    } catch {
      return 0
    }
  }

  read(): BrainStep[] {
    let size: number
    try {
      size = statSync(this.filePath).size
    } catch {
      return []
    }
    if (size < this.offset) this.offset = 0
    if (size === this.offset) return []
    const steps: BrainStep[] = []
    let fd: number | undefined
    try {
      fd = openSync(this.filePath, "r")
      let remaining = Math.min(size - this.offset, MAX_CHUNK_BYTES)
      while (remaining > 0) {
        const toRead = Math.min(remaining, 256 * 1024)
        const buf = Buffer.allocUnsafe(toRead)
        const bytes = readSync(fd, buf, 0, toRead, this.offset)
        if (bytes <= 0) break
        const slice = buf.subarray(0, bytes)
        const lastNewline = slice.lastIndexOf(0x0a)
        if (lastNewline < 0) {
          // Incomplete line still being written; if a single line exceeds our read window, read larger or skip if >MAX_CHUNK_BYTES.
          if (bytes < toRead) break
          const full = readLongLine(fd, this.offset, size - this.offset)
          if (full.kind === "wait") break
          this.offset += full.advance
          if (full.kind === "skip") {
            remaining = Math.min(remaining, size - this.offset)
            continue
          }
          remaining -= Math.min(remaining, full.advance)
          const parsed = parseStepLine(full.line)
          if (parsed) steps.push(parsed)
          continue
        }
        const chunk = slice.subarray(0, lastNewline + 1).toString("utf8")
        this.offset += lastNewline + 1
        remaining -= lastNewline + 1
        for (const line of chunk.split("\n")) {
          const parsed = parseStepLine(line)
          if (parsed) steps.push(parsed)
        }
      }
    } catch {
      return steps
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {}
      }
    }
    return steps
  }
}

type LongLineResult =
  | { readonly kind: "line"; readonly line: string; readonly advance: number }
  | { readonly kind: "skip"; readonly advance: number }
  | { readonly kind: "wait" }

function readLongLine(fd: number, offset: number, available: number): LongLineResult {
  const cap = Math.min(available, MAX_CHUNK_BYTES)
  const buf = Buffer.allocUnsafe(cap)
  const bytes = readSync(fd, buf, 0, cap, offset)
  if (bytes <= 0) return { kind: "wait" }
  const nl = buf.subarray(0, bytes).indexOf(0x0a)
  if (nl >= 0) return { kind: "line", line: buf.subarray(0, nl).toString("utf8"), advance: nl + 1 }
  if (available < MAX_CHUNK_BYTES || bytes < MAX_CHUNK_BYTES) return { kind: "wait" }
  // Oversized line (>= MAX_CHUNK_BYTES without a newline): scan forward in chunks to skip past its terminating newline.
  const scan = Buffer.allocUnsafe(256 * 1024)
  let pos = offset + bytes
  const end = offset + available
  while (pos < end) {
    const toRead = Math.min(scan.length, end - pos)
    const n = readSync(fd, scan, 0, toRead, pos)
    if (n <= 0) return { kind: "wait" }
    const found = scan.subarray(0, n).indexOf(0x0a)
    if (found >= 0) return { kind: "skip", advance: pos + found + 1 - offset }
    pos += n
  }
  return { kind: "wait" }
}

function parseStepLine(line: string): BrainStep | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith("{")) return undefined
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as BrainStep) : undefined
  } catch {
    return undefined
  }
}

/** Extracts `{ convId, logPath }` from a parent `GENERIC` step created by `invoke_subagent`. */
export function parseCreatedSubagent(content: string): { convId: string; logPath?: string } | undefined {
  if (!content.includes("Created the following subagent:")) return undefined
  const jsonMatch = CREATED_JSON_RE.exec(content)
  if (jsonMatch?.[1]) {
    try {
      const parsed = JSON.parse(jsonMatch[1]) as { conversationId?: unknown; logAbsoluteUri?: unknown }
      if (typeof parsed.conversationId === "string" && UUID_RE.test(parsed.conversationId)) {
        const logPath = typeof parsed.logAbsoluteUri === "string" ? fileUriToPath(parsed.logAbsoluteUri) : undefined
        return { convId: parsed.conversationId.toLowerCase(), ...(logPath ? { logPath } : {}) }
      }
    } catch {}
  }
  const convMatch = CREATED_CONV_RE.exec(content)
  if (!convMatch?.[1]) return undefined
  const logMatch = CREATED_LOG_RE.exec(content)
  const logPath = logMatch?.[1] ? fileUriToPath(logMatch[1]) : undefined
  return { convId: convMatch[1].toLowerCase(), ...(logPath ? { logPath } : {}) }
}

/** Extracts `{ sender, content }` from agy's `<SYSTEM_MESSAGE>\n[Message] ...` envelope. */
export function parseSystemMessage(content: string): { sender: string; content: string } | undefined {
  const match = SYSTEM_MESSAGE_RE.exec(content)
  if (!match?.[1]) return undefined
  const body = (match[2] ?? "").replace(/\s*<\/SYSTEM_MESSAGE>\s*$/, "").trim()
  return { sender: match[1], content: body }
}

/** Extracts `{ convId, error }` from agy's system error notice for a failed subagent. */
export function parseSubagentError(messageContent: string): { convId: string; error: string } | undefined {
  const match = SUBAGENT_ERROR_RE.exec(messageContent) ?? SUBAGENT_STOPPED_RE.exec(messageContent)
  if (!match?.[1]) return undefined
  return { convId: match[1].toLowerCase(), error: (match[2] ?? "Subagent failed").trim() }
}

export const isSubagentsRestartNotice = (messageContent: string) => RESTART_NOTICE_RE.test(messageContent)

/** Reads step 0 of a child's `transcript.jsonl` to get its parent `sender` and initial `prompt`. */
export function readInitialPrompt(filePath: string): { sender?: string; prompt?: string } | undefined {
  let fd: number | undefined
  try {
    fd = openSync(filePath, "r")
    const buf = Buffer.allocUnsafe(INITIAL_PROMPT_READ_BYTES)
    const bytes = readSync(fd, buf, 0, INITIAL_PROMPT_READ_BYTES, 0)
    if (bytes <= 0) return undefined
    const nl = buf.subarray(0, bytes).indexOf(0x0a)
    const line = buf.subarray(0, nl >= 0 ? nl : bytes).toString("utf8")
    const step = parseStepLine(line)
    if (!step || step.type !== "SYSTEM_MESSAGE" || typeof step.content !== "string") return undefined
    const parsed = parseSystemMessage(step.content)
    if (!parsed) return undefined
    return { sender: parsed.sender.toLowerCase(), prompt: parsed.content }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

/** Matches an `invoke_subagent` prompt against a child's step-0 prompt (handling middle truncation). */
export function promptsMatch(expected: string | undefined, actual: string | undefined): boolean {
  const a = expected?.trim()
  const b = actual?.trim()
  if (!a || !b) return false
  if (a === b) return true
  const prefixLen = Math.min(200, a.length, b.length)
  return prefixLen >= 24 && a.slice(0, prefixLen) === b.slice(0, prefixLen)
}
