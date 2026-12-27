// Mi's sessions on disk: one SQLite database for every session in every directory. A session is its record (title,
// harness, model, the harnesses' own sessions behind it…) and its transcript in OpenCode's message shapes.
import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import path from "node:path"
import type { SessionMessageInfo, TokenUsageInfo } from "@opencode/client"
import type { Mode, Rule } from "./permissions"
import type { WorktreeRecord } from "./worktrees"

/** A harness's own session behind a Mi session. A session that moved between harnesses has several. */
export interface NativeRef {
  readonly harness: string
  readonly id: string
  /** Messages of the Mi transcript this native session has seen; later ones are handed to it on return. */
  seen: number
  /** The native message the conversation stood at after the last turn, for rewinds and forks. */
  checkpoint?: string
  /** An undo moved the conversation back to this native message; the next start resumes there. */
  rewindTo?: string
  /** The custom agent the native session runs as; it keeps it for good. */
  agent?: string
  /** Cumulative USD cost this native session has already reported to Mi, so resuming it counts only the delta. */
  cost?: number
}

export interface SessionRecord {
  readonly id: string
  /** Where the session works: the project, or a worktree of it. */
  directory: string
  /** The directory Mi was started in, when it differs from `directory` (a worktree). */
  project?: string
  title: string
  /** The user or a harness named it; a first-prompt title may still be replaced. */
  named?: boolean
  harness: string
  model: string
  variant?: string
  /** Build/plan on top-level sessions (a custom agent's mode), or a subagent's role/type name on child sessions. */
  agent: string
  /** The user's custom agent (`agents.ts`) the session runs as, by name. */
  customAgent?: string
  mode: Mode
  created: number
  updated: number
  archived?: number
  /** Patterns the user allowed for this session ("Allow always"). */
  approved: Rule[]
  natives: NativeRef[]
  /** Summed over every turn. */
  tokens: TokenUsageInfo
  cost: number
  /** The context the last model request used, and the model's window. */
  context?: { tokens: TokenUsageInfo; window?: number }
  /**
   * An undo the user staged: the transcript is cut before this prompt once they commit it. Its files are restored at
   * once; `redo` is the snapshot taken before, which redo puts back.
   */
  revert?: { messageID: string; files: boolean; redo?: string; restored?: string[] }
  /** Context the next prompt carries ahead of the user's text: editor selections, `!` command output. */
  pending?: string[]
  /** Where an imported session came from. */
  imported?: { harness: string; id: string }
  /** The session whose agent started this one as a subagent. */
  parent?: string
  /** A hidden one-shot utility turn (Mi's writer): never shown, deleted when done. */
  utility?: boolean
  /** Allows cross-project `session_read` (set for developer-scoped / all-project `/improve` investigations). */
  allowCrossProjectRead?: boolean
}

/** The files a turn changed, between the snapshots before and after it. */
export interface TurnRecord {
  readonly sessionID: string
  /** The prompt that started the turn. */
  readonly messageID: string
  readonly harness: string
  /** The directory whose shadow snapshot repo owns `before`/`after`. */
  readonly directory?: string
  readonly before?: string
  after?: string
  files?: string[]
  /** The native conversation before this turn, so an undo can resume the harness there. */
  readonly checkpointBefore?: string
}

/**
 * What `mi stats` counts that a transcript loses: a finished turn's usage (its messages may be undone later) and an
 * undo. Aggregates only: no prompt or output text.
 */
export type StatsEvent =
  | {
      readonly kind: "turn"
      readonly time: number
      readonly session: string
      /** The prompt that started the turn, when the user did. */
      readonly message?: string
      readonly harness: string
      readonly model: string
      readonly started: number
      readonly outcome: "succeeded" | "failed" | "interrupted"
      readonly cost: number
      /** Summed over the turn's model requests: prompt (with cache) and output (with reasoning) tokens. */
      readonly tokens: {
        readonly input: number
        readonly output: number
        readonly cacheRead?: number
        readonly cacheWrite?: number
        readonly uncachedInput?: number
        readonly reasoning?: number
      }
      readonly requests: number
    }
  | { readonly kind: "undo"; readonly time: number; readonly session: string; readonly harness: string; readonly turns: number }

let memoryTemplate: Uint8Array | undefined

function initSchema(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, directory TEXT NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL)`)
  db.run(`CREATE TABLE IF NOT EXISTS messages (
    session TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session, seq))`)
  db.run(`CREATE TABLE IF NOT EXISTS turns (
    session TEXT NOT NULL, message TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session, message))`)
  db.run("CREATE INDEX IF NOT EXISTS sessions_directory ON sessions (directory, updated)")
  db.run("CREATE INDEX IF NOT EXISTS sessions_parent ON sessions (json_extract(data, '$.parent')) WHERE json_extract(data, '$.parent') IS NOT NULL")
  db.run("CREATE INDEX IF NOT EXISTS sessions_utility ON sessions (id) WHERE json_extract(data, '$.utility') = 1")
  db.run("CREATE TABLE IF NOT EXISTS events (time INTEGER NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)")
  db.run("CREATE INDEX IF NOT EXISTS events_time ON events (time)")
  db.run("CREATE TABLE IF NOT EXISTS worktrees (directory TEXT PRIMARY KEY, data TEXT NOT NULL)")
}

function openMemoryDatabase(): Database {
  if (!memoryTemplate) {
    const db = new Database(":memory:", { strict: true })
    initSchema(db)
    memoryTemplate = db.serialize()
    db.close()
  }
  return Database.deserialize(memoryTemplate, { strict: true })
}

export class Store {
  private readonly db: Database
  private readonly hasEventsTable: boolean

  /** `readonly` opens an existing database as it is (a database of an earlier Mi may lack the events table). */
  constructor(file: string, options: { readonly?: boolean } = {}) {
    if (options.readonly) {
      this.db = new Database(file, { readonly: true, strict: true })
      this.db.run("PRAGMA busy_timeout = 5000")
      this.db.run("PRAGMA cache_size = -8000")
      this.hasEventsTable = Boolean(this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").get())
      return
    }
    if (file === ":memory:") {
      this.db = openMemoryDatabase()
      this.hasEventsTable = true
      return
    }
    mkdirSync(path.dirname(file), { recursive: true })
    this.db = new Database(file, { create: true, strict: true })
    this.db.run("PRAGMA busy_timeout = 5000")
    this.db.run("PRAGMA journal_mode = WAL")
    this.db.run("PRAGMA synchronous = NORMAL")
    this.db.run("PRAGMA temp_store = MEMORY")
    this.db.run("PRAGMA cache_size = -8000")
    initSchema(this.db)
    this.hasEventsTable = true
  }

  /** The worktrees Mi created and may clean up. */
  worktrees(): WorktreeRecord[] {
    return this.db.query<{ data: string }, []>("SELECT data FROM worktrees").all().map((row) => JSON.parse(row.data) as WorktreeRecord)
  }

  saveWorktree(record: WorktreeRecord) {
    this.db.query("INSERT OR REPLACE INTO worktrees (directory, data) VALUES (?, ?)").run(record.directory, JSON.stringify(record))
  }

  deleteWorktree(directory: string) {
    this.db.query("DELETE FROM worktrees WHERE directory = ?").run(directory)
  }

  addEvent(event: StatsEvent) {
    this.db.query("INSERT INTO events (time, session, kind, data) VALUES (?, ?, ?, ?)").run(event.time, event.session, event.kind, JSON.stringify(event))
  }

  /** Events from `since` on, oldest first. They outlive their session, as spend does. */
  events(since = 0): StatsEvent[] {
    if (!this.hasEventsTable) return []
    return this.db
      .query<{ data: string }, [number]>("SELECT data FROM events WHERE time >= ? ORDER BY time")
      .all(since)
      .map((row) => JSON.parse(row.data) as StatsEvent)
  }

  oldestEventTime(): number | undefined {
    if (!this.hasEventsTable) return undefined
    const row = this.db.query<{ time: number | null }, []>("SELECT MIN(time) AS time FROM events").get()
    return row?.time ?? undefined
  }

  sessions(directory?: string): SessionRecord[] {
    const rows = directory
      ? this.db.query<{ data: string }, [string]>("SELECT data FROM sessions WHERE directory = ? ORDER BY updated DESC").all(directory)
      : this.db.query<{ data: string }, []>("SELECT data FROM sessions ORDER BY updated DESC").all()
    return rows.map((row) => JSON.parse(row.data) as SessionRecord)
  }

  sessionsByProject(project: string): SessionRecord[] {
    return this.db
      .query<{ data: string }, [string, string]>(
        "SELECT data FROM sessions WHERE directory = ? OR json_extract(data, '$.project') = ? ORDER BY updated DESC",
      )
      .all(project, project)
      .map((row) => JSON.parse(row.data) as SessionRecord)
  }

  childSessionIds(parent: string): string[] {
    return this.db
      .query<{ id: string }, [string]>("SELECT id FROM sessions WHERE json_extract(data, '$.parent') = ?")
      .all(parent)
      .map((row) => row.id)
  }

  utilitySessionIds(): string[] {
    return this.db
      .query<{ id: string }, []>("SELECT id FROM sessions WHERE json_extract(data, '$.utility') = 1")
      .all()
      .map((row) => row.id)
  }

  shrinkMemory() {
    try {
      this.db.run("PRAGMA shrink_memory")
    } catch {}
  }

  session(id: string): SessionRecord | undefined {
    const row = this.db.query<{ data: string }, [string]>("SELECT data FROM sessions WHERE id = ?").get(id)
    return row ? (JSON.parse(row.data) as SessionRecord) : undefined
  }

  saveSession(record: SessionRecord) {
    this.db
      .query("INSERT OR REPLACE INTO sessions (id, directory, updated, data) VALUES (?, ?, ?, ?)")
      .run(record.id, record.directory, record.updated, JSON.stringify(record))
  }

  deleteSession(id: string) {
    this.db.transaction(() => {
      this.db.query("DELETE FROM sessions WHERE id = ?").run(id)
      this.db.query("DELETE FROM messages WHERE session = ?").run(id)
      this.db.query("DELETE FROM turns WHERE session = ?").run(id)
    })()
  }

  messages(session: string): SessionMessageInfo[] {
    return this.db
      .query<{ data: string }, [string]>("SELECT data FROM messages WHERE session = ? ORDER BY seq")
      .all(session)
      .map((row) => JSON.parse(row.data) as SessionMessageInfo)
  }

  /** Writes messages from `from` on and drops any after them when truncated. */
  saveMessages(session: string, messages: ReadonlyArray<SessionMessageInfo>, from: number, truncated = true) {
    this.db.transaction(() => {
      const upsert = this.db.query("INSERT OR REPLACE INTO messages (session, seq, id, data) VALUES (?, ?, ?, ?)")
      for (let seq = from; seq < messages.length; seq++) upsert.run(session, seq, messages[seq]!.id, JSON.stringify(messages[seq]))
      if (truncated) this.db.query("DELETE FROM messages WHERE session = ? AND seq >= ?").run(session, messages.length)
    })()
  }

  /** Saves session metadata and dirty messages in a single transaction. */
  saveSessionAndMessages(record: SessionRecord, messages: ReadonlyArray<SessionMessageInfo>, from: number, truncated = true) {
    this.db.transaction(() => {
      this.db
        .query("INSERT OR REPLACE INTO sessions (id, directory, updated, data) VALUES (?, ?, ?, ?)")
        .run(record.id, record.directory, record.updated, JSON.stringify(record))
      if (from < messages.length || truncated) {
        const upsert = this.db.query("INSERT OR REPLACE INTO messages (session, seq, id, data) VALUES (?, ?, ?, ?)")
        for (let seq = from; seq < messages.length; seq++) upsert.run(record.id, seq, messages[seq]!.id, JSON.stringify(messages[seq]))
        if (truncated) this.db.query("DELETE FROM messages WHERE session = ? AND seq >= ?").run(record.id, messages.length)
      }
    })()
  }

  turns(session: string): TurnRecord[] {
    return this.db
      .query<{ data: string }, [string]>("SELECT data FROM turns WHERE session = ?")
      .all(session)
      .map((row) => JSON.parse(row.data) as TurnRecord)
  }

  saveTurn(turn: TurnRecord) {
    this.db.query("INSERT OR REPLACE INTO turns (session, message, data) VALUES (?, ?, ?)").run(turn.sessionID, turn.messageID, JSON.stringify(turn))
  }

  deleteTurns(session: string, messages: ReadonlyArray<string>) {
    const remove = this.db.query("DELETE FROM turns WHERE session = ? AND message = ?")
    this.db.transaction(() => {
      for (const message of messages) remove.run(session, message)
    })()
  }

  close() {
    this.db.close()
  }
}
