import { Database, type SQLQueryBindings } from "bun:sqlite";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type {
  AppendSharedUtteranceInput,
  CreateSharedConversationInput,
  SharedConversationRecord,
  SharedRequestRecord,
  SharedUtteranceRecord,
} from "../conversation/types";
import { randomUUID } from "node:crypto";
import { nextNapMarker, type NapOutcome } from "../session/nap-marker";
import type { NewRunCheckpoint, RunCheckpoint, RunCheckpointStatus } from "../agents/run-checkpoint";
import { configureMemoryWal } from "./sqlite-wal";
import { addColumnIfMissing, applyMigrations } from "./schema-version";

/** Current on-disk schema version for sessions.db (see `schema-version.ts`). */
const SCHEMA_VERSION = 1;

// Match the CLI's session path so background consumers see the same sessions.
const DEFAULT_DB_PATH = process.env.ANIMA_SESSIONS_DB
  ?? join(process.env.ANIMA_HOME ?? join(homedir(), ".anima"), "sessions.db");

export interface SessionRecord {
  id: string;
  agent: string;
  channel: string;
  started: string;
  ended: string | null;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface TurnRecord {
  id: number;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  ts: string;
}

export interface SessionSummary {
  summary: string;
  coversThroughTurn: number;
  version: number;
}

export interface BranchRecord {
  id: number;
  sessionId: string;
  name: string;
  parentBranchId: number | null;
  forkFromTurnId: number | null;
  createdAt: string;
}

/**
 * A fresh opaque token for a claim in this store (#631): a rotation claim, a summary/beam write
 * claim, or a foreground-turn marker. The claim tables and this mint live together so every crypto
 * use in the session path stays in one place, and a token can never be confused with another
 * claim's.
 */
export function newClaimToken(): string {
  return randomUUID();
}

export class SessionStore {
  private db: Database;

  /** Whether two handles refer to the same physical database, including path aliases. */
  isSameDatabase(other: SessionStore): boolean {
    if (this === other) return true;
    const first = this.db.filename;
    const second = other.db.filename;
    if (!first || !second || first === ":memory:" || second === ":memory:") return false;
    try {
      const a = statSync(first);
      const b = statSync(second);
      return a.dev === b.dev && a.ino === b.ino;
    } catch {
      return first === second;
    }
  }

  constructor(
    dbPath: string = DEFAULT_DB_PATH,
    preparedDb?: Database,
    options: { readOnly?: boolean } = {},
  ) {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    if (options.readOnly) {
      // A preview must not create, migrate or switch journal mode on the database it inspects.
      this.db = preparedDb ?? new Database(dbPath, { readonly: true });
      this.db.run("PRAGMA busy_timeout=5000");
      return;
    }
    this.db = preparedDb ?? new Database(dbPath);
    if (!preparedDb) {
      this.db.run("PRAGMA busy_timeout=5000");
      this.db.run("PRAGMA journal_mode=WAL");
    }
    this.db.run("PRAGMA foreign_keys=ON");

    applyMigrations(this.db, {
      dbPath,
      version: SCHEMA_VERSION,
      migrate: () => this.migrateSchema(),
    });
    // A database already at SCHEMA_VERSION skips migrateSchema, so additions made since it was stamped are
    // applied here. The version stays: previous binaries can still open the file, and the additions are safe for them.
    if (this.lacksLaterSchema()) this.db.transaction(() => this.addLaterSchema()).immediate();
  }

  private lacksLaterSchema(): boolean {
    return !this.db.query("SELECT 1 FROM pragma_table_info('turns') WHERE name = 'deleted_at'").get()
      || !this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_context_breakdowns'").get()
      || !this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_nap_marks'").get();
  }

  /** Idempotent. Anything added to the schema after version 1 was first stamped belongs here. */
  private addLaterSchema(): void {
    // Invariant: one tombstone, one timestamp, idempotent on reruns. Every write that sets
    // `deleted = 1` sets `deleted_at` in the *same* statement (compaction, branch deletion,
    // windowed deletion, publishSummary; the backfill below covers rows tombstoned before the
    // column existed). A row that is already deleted is never re-stamped: the soft-delete
    // statements filter on `deleted = 0` and the backfill on `deleted_at IS NULL`, so running
    // any path twice leaves the first tombstone time intact and the grace period is not reset.
    //
    // `deleted_at` is when a turn was tombstoned, which is not its `ts` (creation). Rows tombstoned
    // before this column existed have no known deletion time: they get the migration time, so an old
    // turn compacted long ago still waits out the full grace period instead of expiring immediately.
    addColumnIfMissing(this.db, "turns", "deleted_at", "TEXT");
    // A tombstone with no recorded deletion time is treated as "deleted now": withholding the
    // purge from it for a full grace period is the conservative reading of an unknown date.
    this.db.run("UPDATE turns SET deleted_at = ? WHERE deleted = 1 AND deleted_at IS NULL", [new Date().toISOString()]);
    // Latest per-turn context breakdown per session (one row, overwritten each turn).
    this.db.run(`
      CREATE TABLE IF NOT EXISTS session_context_breakdowns (
        session_id  TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        sections    TEXT NOT NULL,
        model       TEXT,
        recorded_at TEXT NOT NULL
      )
    `);
    // Highest turn id already napped (beams classified) per agent, session and channel (#1427).
    this.db.run(`
      CREATE TABLE IF NOT EXISTS session_nap_marks (
        agent                  TEXT NOT NULL,
        session_id             TEXT NOT NULL,
        channel                TEXT NOT NULL,
        napped_through_turn_id INTEGER NOT NULL,
        PRIMARY KEY (agent, session_id, channel)
      )
    `);
  }

  /**
   * Create or upgrade the schema. Every statement is idempotent so a database
   * from before versioning (version 0) migrates in place; the whole body runs
   * in one transaction (see `applyMigrations`).
   */
  private migrateSchema(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS sessions (
        id      TEXT PRIMARY KEY,
        agent   TEXT NOT NULL,
        channel TEXT NOT NULL,
        started TEXT NOT NULL,
        ended   TEXT
      )
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS turns (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role       TEXT NOT NULL CHECK(role IN ('user','assistant')),
        content    TEXT NOT NULL,
        ts         TEXT NOT NULL,
        deleted    INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT
      )
    `);

    this.db.run(`
      CREATE TABLE IF NOT EXISTS branches (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        name              TEXT NOT NULL,
        parent_branch_id  INTEGER REFERENCES branches(id),
        fork_from_turn_id INTEGER REFERENCES turns(id),
        created_at        TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(session_id, name)
      )
    `);
    addColumnIfMissing(this.db, "turns", "branch_id", "INTEGER REFERENCES branches(id)");
    addColumnIfMissing(this.db, "sessions", "active_branch_id", "INTEGER REFERENCES branches(id)");
    addColumnIfMissing(this.db, "turns", "deleted", "INTEGER NOT NULL DEFAULT 0");
    this.addLaterSchema();
    addColumnIfMissing(this.db, "sessions", "cache_read_tokens", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(this.db, "sessions", "cache_write_tokens", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(this.db, "sessions", "foreground_version", "INTEGER NOT NULL DEFAULT 0");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS session_foreground_turns (
        token TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        started_at TEXT NOT NULL
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_foreground_session ON session_foreground_turns(session_id)");

    // A talk session is rotated by exactly one process (#631). The claim is taken *before* the
    // session-end summary runs, so a second talk that sees the same over-limit session cannot
    // summarize it again; it waits for the replacement instead.
    try {
      this.db.run("ALTER TABLE sessions ADD COLUMN rotation_claim TEXT");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("duplicate column name")) throw error;
    }
    try {
      this.db.run("ALTER TABLE sessions ADD COLUMN rotation_claim_at TEXT");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("duplicate column name")) throw error;
    }

    // Exactly one durable effect per (session, covered turns) (#631): the cross-session summary and
    // the LightNap beam pass. The rotation claim is a lease: a rotator paused past the stale window
    // loses it while its end handler keeps running. This table is the write-boundary fence instead —
    // claimed atomically right before each effect, and durable once it lands, so two handlers cannot
    // persist the same summary or append the same beams. Each effect uses its own key, so a crash
    // between them retries the one that did not land.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS session_summary_writes (
        summary_key  TEXT PRIMARY KEY,
        session_id   TEXT NOT NULL,
        last_turn_id INTEGER NOT NULL,
        claim_token  TEXT,
        claimed_at   TEXT NOT NULL,
        state        TEXT NOT NULL DEFAULT 'claiming'
      )
    `);

    // One durable summary per castle session (rfcclub/anima#127): the earlier conversation that compaction
    // folded away. `version` lets a compaction publish only if no other one published since its snapshot.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS session_summaries (
        session_id          TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        summary             TEXT NOT NULL,
        covers_through_turn INTEGER NOT NULL,
        version             INTEGER NOT NULL,
        updated_at          TEXT NOT NULL
      )
    `);

    // Narrative choices table — records user choices for branching narrative
    this.db.run(`
      CREATE TABLE IF NOT EXISTS narrative_choices (
        id               TEXT PRIMARY KEY,
        session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        branch_id        INTEGER REFERENCES branches(id),
        parent_branch_id INTEGER REFERENCES branches(id),
        turn_id          INTEGER NOT NULL REFERENCES turns(id),
        label            TEXT NOT NULL,
        value            TEXT NOT NULL,
        agent_response   TEXT,
        choice_index     INTEGER NOT NULL,
        timestamp        TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_nc_branch ON narrative_choices(branch_id)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_nc_session ON narrative_choices(session_id)");

    this.db.run("CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent, started DESC)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_branches_session ON branches(session_id)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_branches_parent ON branches(parent_branch_id)");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_turns_branch ON turns(branch_id)");

    this.db.run(`
      CREATE TABLE IF NOT EXISTS shared_conversations (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id),
        kind TEXT NOT NULL CHECK(kind IN ('ambient','meeting')),
        place_id TEXT NOT NULL,
        meeting_id TEXT UNIQUE,
        visibility TEXT NOT NULL CHECK(visibility IN ('members','colony')),
        reader_ids TEXT NOT NULL,
        inherited_from_conversation_id TEXT REFERENCES shared_conversations(session_id),
        closed_at TEXT,
        vacancy_version INTEGER NOT NULL DEFAULT 0,
        UNIQUE(session_id, place_id)
      )
    `);
    addColumnIfMissing(this.db, "shared_conversations", "inherited_from_conversation_id", "TEXT REFERENCES shared_conversations(session_id)");
    this.db.run(`
      CREATE UNIQUE INDEX IF NOT EXISTS shared_one_open_ambient
      ON shared_conversations(place_id)
      WHERE kind = 'ambient' AND closed_at IS NULL
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS shared_utterances (
        turn_id INTEGER PRIMARY KEY REFERENCES turns(id),
        conversation_id TEXT NOT NULL REFERENCES shared_conversations(session_id),
        utterance_key TEXT NOT NULL UNIQUE,
        request_id TEXT NOT NULL,
        speaker_id TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('ui','encounter','meeting')),
        source_id TEXT,
        meeting_id TEXT,
        public_payload TEXT
      )
    `);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS shared_requests (
        request_key TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES shared_conversations(session_id),
        input_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running','complete','failed','interrupted')),
        completed_speakers TEXT NOT NULL,
        error_code TEXT
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_shared_utterances_conversation_turn ON shared_utterances(conversation_id, turn_id)");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS place_vacancy (
        place_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL DEFAULT 0
      )
    `);
    // Loop runs that stopped before `done` (rfcclub/anima#71). Fields only — no prompts, memory or tool output.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS run_checkpoints (
        id             TEXT PRIMARY KEY,
        agent          TEXT NOT NULL,
        session_id     TEXT NOT NULL,
        goal           TEXT NOT NULL,
        goal_hash      TEXT NOT NULL,
        stop_reason    TEXT NOT NULL,
        iteration      INTEGER NOT NULL,
        max_iterations INTEGER NOT NULL,
        last_outcome   TEXT NOT NULL,
        remaining      TEXT NOT NULL,
        status         TEXT NOT NULL,
        created_at     TEXT NOT NULL
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_run_checkpoints_lookup ON run_checkpoints(agent, goal_hash, status, created_at)");
    // anima #135: a checkpoint can belong to a castle work. Nullable, so older rows and callers are unaffected.
    addColumnIfMissing(this.db, "run_checkpoints", "work_id", "TEXT");
    this.db.run("CREATE INDEX IF NOT EXISTS idx_run_checkpoints_work ON run_checkpoints(work_id, created_at)");
  }

  /** The database this handle is attached to, used to report which store failed. */
  get path(): string {
    return this.db.filename ?? "unknown";
  }

  /**
   * Open an existing database without creating, migrating or writing anything — the
   * dry-run side of the retention sweep.
   */
  static openReadOnly(dbPath: string): SessionStore {
    return new SessionStore(dbPath, undefined, { readOnly: true });
  }

  static async open(dbPath: string = DEFAULT_DB_PATH): Promise<SessionStore> {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    try {
      await configureMemoryWal(db);
      return new SessionStore(dbPath, db);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  saveRunCheckpoint(input: NewRunCheckpoint): RunCheckpoint {
    const checkpoint: RunCheckpoint = { ...input, id: randomUUID(), status: "open" };
    this.db.run(
      `INSERT INTO run_checkpoints (id, agent, session_id, goal, goal_hash, stop_reason, iteration, max_iterations, last_outcome, remaining, status, created_at, work_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [checkpoint.id, checkpoint.agent, checkpoint.sessionId, checkpoint.goal, checkpoint.goalHash, checkpoint.stopReason,
        checkpoint.iteration, checkpoint.maxIterations, checkpoint.lastOutcome, checkpoint.remaining, checkpoint.status, checkpoint.createdAt,
        checkpoint.workId ?? null],
    );
    return checkpoint;
  }

  getRunCheckpoint(id: string): RunCheckpoint | null {
    const row = this.db.query("SELECT * FROM run_checkpoints WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row ? this.mapRunCheckpoint(row) : null;
  }

  getLatestOpenRunCheckpoint(agent: string, goalHash: string): RunCheckpoint | null {
    const row = this.db.query(
      "SELECT * FROM run_checkpoints WHERE agent = ? AND goal_hash = ? AND status = 'open' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(agent, goalHash) as Record<string, unknown> | null;
    return row ? this.mapRunCheckpoint(row) : null;
  }

  /** A resumed latest checkpoint remains recoverable, but an older one cannot outlive a completed successor. */
  getLatestRunCheckpointForWork(workId: string): RunCheckpoint | null {
    const row = this.db.query(
      "SELECT * FROM run_checkpoints WHERE work_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(workId) as Record<string, unknown> | null;
    return row && (row.status === "open" || row.status === "resumed") ? this.mapRunCheckpoint(row) : null;
  }

  setRunCheckpointStatus(id: string, status: RunCheckpointStatus): void {
    this.db.run("UPDATE run_checkpoints SET status = ? WHERE id = ?", [status, id]);
  }

  private mapRunCheckpoint(row: Record<string, unknown>): RunCheckpoint {
    return {
      id: row.id as string,
      agent: row.agent as string,
      sessionId: row.session_id as string,
      goal: row.goal as string,
      goalHash: row.goal_hash as string,
      stopReason: row.stop_reason as RunCheckpoint["stopReason"],
      iteration: row.iteration as number,
      maxIterations: row.max_iterations as number,
      lastOutcome: row.last_outcome as RunCheckpoint["lastOutcome"],
      remaining: row.remaining as string,
      status: row.status as RunCheckpointStatus,
      createdAt: row.created_at as string,
      ...(row.work_id ? { workId: row.work_id as string } : {}),
    };
  }

  /** Current vacancy generation for a place — bumped by `markPlaceVacant`
   *  whenever occupancy drops to zero. A shared conversation stamps this
   *  value at creation; comparing it at next speech detects "the room was
   *  fully empty in between" even when the returning occupant set is
   *  byte-identical to the epoch's original readers, which plain reader-set
   *  diffing cannot see. Persisted (not in-memory) so it survives restart. */
  getPlaceVacancyVersion(placeId: string): number {
    const row = this.db.query("SELECT version FROM place_vacancy WHERE place_id = ?").get(placeId) as { version: number } | undefined;
    return row?.version ?? 0;
  }

  markPlaceVacant(placeId: string): void {
    this.db.run(
      `INSERT INTO place_vacancy (place_id, version) VALUES (?, 1)
       ON CONFLICT(place_id) DO UPDATE SET version = version + 1`,
      [placeId],
    );
  }

  createSession(agent: string, channel: string): SessionRecord {
    if (agent === "@shared") throw new Error("@shared is reserved for internal shared conversation storage");
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.run("INSERT INTO sessions (id, agent, channel, started) VALUES (?, ?, ?, ?)", [id, agent, channel, now]);
    return { id, agent, channel, started: now, ended: null, cacheReadTokens: 0, cacheWriteTokens: 0 };
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db.query("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapSession(row);
  }

  getLatestSession(agent: string, channel: string): SessionRecord | null {
    const row = this.db.query("SELECT * FROM sessions WHERE agent = ? AND channel = ? ORDER BY started DESC, rowid DESC LIMIT 1").get(agent, channel) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapSession(row);
  }

  /** Atomically choose an open session and mark the foreground turn before its provider is called. */
  beginForegroundTurn(agent: string, channel: string): { session: SessionRecord; token: string } {
    return this.transaction(() => {
      let session = this.getLatestSession(agent, channel);
      // #631: a rotation is summarizing this session right now, so the new turn belongs to a fresh
      // session — it must not extend the conversation the summary is closing.
      if (!session || session.ended || this.sessionRotationClaim(session.id) !== null) {
        session = this.createSession(agent, channel);
      }
      const token = randomUUID();
      this.db.run("UPDATE sessions SET foreground_version = foreground_version + 1 WHERE id = ? AND ended IS NULL", [session.id]);
      this.db.run("INSERT INTO session_foreground_turns (token, session_id, started_at) VALUES (?, ?, ?)", [token, session.id, new Date().toISOString()]);
      return { session, token };
    });
  }

  /** Release only the marker owned by this turn, after its provider has stopped. */
  finishForegroundTurn(token: string): void {
    this.db.run("DELETE FROM session_foreground_turns WHERE token = ?", [token]);
  }

  /** Every open session of an agent, newest first (used by the post-consolidation reset, #669). */
  getOpenSessions(agent: string): SessionRecord[] {
    const rows = this.db
      .query("SELECT * FROM sessions WHERE agent = ? AND ended IS NULL ORDER BY started DESC, rowid DESC")
      .all(agent) as Record<string, unknown>[];
    return rows.map((row) => this.mapSession(row));
  }

  createSharedConversation(input: CreateSharedConversationInput): SharedConversationRecord {
    const readerIds = this.normalizeIds(input.readerIds, "readerIds");
    if (!input.placeId) throw new Error("shared conversation requires placeId");
    if (input.kind === "ambient" && input.meetingId) throw new Error("ambient conversation cannot have meetingId");
    if (input.kind === "meeting" && !input.meetingId) throw new Error("meeting conversation requires meetingId");

    return this.transaction(() => {
      if (input.kind === "ambient") {
        const existing = this.getOpenAmbientConversation(input.placeId);
        if (existing) return existing;
      }
      if (input.kind === "meeting") {
        const existing = this.getSharedConversationByMeetingId(input.meetingId!);
        if (existing) return existing;
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const channel = input.kind === "ambient" ? `ambient:${input.placeId}` : `meeting:${input.meetingId}`;
      this.db.run("INSERT INTO sessions (id, agent, channel, started) VALUES (?, '@shared', ?, ?)", [id, channel, now]);
      this.db.run(
        `INSERT INTO shared_conversations (session_id, kind, place_id, meeting_id, visibility, reader_ids, inherited_from_conversation_id, vacancy_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, input.kind, input.placeId, input.meetingId ?? null, input.visibility, JSON.stringify(readerIds), input.inheritedFromConversationId ?? null, input.vacancyVersion ?? 0],
      );
      const rootBranchId = this.ensureMainBranch(id);
      return {
        sessionId: id,
        rootBranchId,
        kind: input.kind,
        placeId: input.placeId,
        meetingId: input.meetingId ?? null,
        visibility: input.visibility,
        readerIds,
        inheritedFromConversationId: input.inheritedFromConversationId ?? null,
        closedAt: null,
        vacancyVersion: input.vacancyVersion ?? 0,
      };
    });
  }

  getSharedConversation(sessionId: string): SharedConversationRecord | null {
    const row = this.db.query(`
      SELECT sc.*, s.active_branch_id
      FROM shared_conversations sc JOIN sessions s ON s.id = sc.session_id
      WHERE sc.session_id = ?
    `).get(sessionId) as Record<string, unknown> | undefined;
    return row ? this.mapSharedConversation(row) : null;
  }

  getOpenAmbientConversation(placeId: string): SharedConversationRecord | null {
    const row = this.db.query(`
      SELECT sc.*, s.active_branch_id
      FROM shared_conversations sc JOIN sessions s ON s.id = sc.session_id
      WHERE sc.kind = 'ambient' AND sc.place_id = ? AND sc.closed_at IS NULL
    `).get(placeId) as Record<string, unknown> | undefined;
    return row ? this.mapSharedConversation(row) : null;
  }

  /** List all open shared ambient conversations paired with their underlying session records. */
  getOpenSharedAmbientSessions(): Array<{ session: SessionRecord; conversation: SharedConversationRecord }> {
    const rows = this.db.query(`
      SELECT s.*, sc.*
      FROM shared_conversations sc JOIN sessions s ON s.id = sc.session_id
      WHERE sc.kind = 'ambient' AND sc.closed_at IS NULL AND s.ended IS NULL
      ORDER BY s.started DESC, s.rowid DESC
    `).all() as Record<string, unknown>[];
    return rows.map((row) => ({
      session: this.mapSession(row),
      conversation: this.mapSharedConversation(row),
    }));
  }

  appendSharedUtterance(input: AppendSharedUtteranceInput): SharedUtteranceRecord {
    if (!input.speakerId || !input.content || !input.utteranceKey || !input.requestId) throw new Error("shared utterance requires speaker, content, key and request");
    return this.transaction(() => {
      const duplicate = this.db.query(`
        SELECT su.*, t.role, t.content, t.ts FROM shared_utterances su JOIN turns t ON t.id = su.turn_id
        WHERE su.utterance_key = ?
      `).get(input.utteranceKey) as Record<string, unknown> | undefined;
      if (duplicate) {
        const existing = this.mapSharedUtterance(duplicate);
        if (existing.conversationId !== input.conversationId || existing.content !== input.content || existing.speakerId !== input.speakerId) {
          throw new Error("shared utterance key conflicts with existing content");
        }
        return existing;
      }
      const conversation = this.getSharedConversation(input.conversationId);
      if (!conversation || conversation.closedAt) throw new Error("shared conversation is unavailable");
      if (input.meetingId && conversation.kind !== "meeting" && input.source !== "meeting") throw new Error("meeting metadata requires meeting speech");
      const now = new Date().toISOString();
      const result = this.db.run(
        "INSERT INTO turns (session_id, role, content, ts, branch_id) VALUES (?, ?, ?, ?, ?)",
        [conversation.sessionId, input.role, input.content, now, conversation.rootBranchId],
      );
      const turnId = Number(result.lastInsertRowid);
      this.db.run(
        `INSERT INTO shared_utterances (turn_id, conversation_id, utterance_key, request_id, speaker_id, source, source_id, meeting_id, public_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [turnId, conversation.sessionId, input.utteranceKey, input.requestId, input.speakerId, input.source, input.sourceId ?? null, input.meetingId ?? null, input.publicPayload ?? null],
      );
      return {
        turnId, conversationId: conversation.sessionId, utteranceKey: input.utteranceKey, requestId: input.requestId,
        speakerId: input.speakerId, role: input.role, content: input.content, source: input.source,
        sourceId: input.sourceId ?? null, meetingId: input.meetingId ?? null, publicPayload: input.publicPayload ?? null, ts: now,
      };
    });
  }

  getSharedUtterances(conversationId: string, options: { afterTurnId?: number; limit?: number } = {}): SharedUtteranceRecord[] {
    const limit = Math.min(100, Math.max(1, options.limit ?? 100));
    const rows = this.db.query(`
      WITH RECURSIVE lineage(session_id, depth) AS (
        SELECT session_id, 0 FROM shared_conversations WHERE session_id = ?
        UNION ALL
        SELECT sc.inherited_from_conversation_id, lineage.depth + 1
        FROM shared_conversations sc JOIN lineage ON sc.session_id = lineage.session_id
        WHERE sc.inherited_from_conversation_id IS NOT NULL AND lineage.depth < 50
      )
      SELECT su.*, t.role, t.content, t.ts
      FROM shared_utterances su JOIN turns t ON t.id = su.turn_id
      WHERE su.conversation_id IN (SELECT session_id FROM lineage) AND su.turn_id > ? AND t.deleted = 0
      ORDER BY su.turn_id ASC LIMIT ?
    `).all(conversationId, options.afterTurnId ?? 0, limit) as Record<string, unknown>[];
    return rows.map((row) => this.mapSharedUtterance(row));
  }

  /** Exact durable receipt lookup; never use a bounded history window for replay. */
  getSharedUtterancesForRequest(conversationId: string, requestId: string): SharedUtteranceRecord[] {
    return (this.db.query(`
      SELECT su.*, t.role, t.content, t.ts
      FROM shared_utterances su JOIN turns t ON t.id = su.turn_id
      WHERE su.conversation_id = ? AND su.request_id = ? AND t.deleted = 0
      ORDER BY su.turn_id ASC
    `).all(conversationId, requestId) as Record<string, unknown>[]).map(row => this.mapSharedUtterance(row));
  }

  closeSharedConversation(sessionId: string): void {
    this.transaction(() => {
      const conversation = this.getSharedConversation(sessionId);
      if (!conversation) throw new Error("shared conversation not found");
      if (conversation.closedAt) return;
      const now = new Date().toISOString();
      this.db.run("UPDATE shared_conversations SET closed_at = ? WHERE session_id = ?", [now, sessionId]);
      this.db.run("UPDATE sessions SET ended = ? WHERE id = ?", [now, sessionId]);
    });
  }

  beginSharedRequest(input: { requestKey: string; conversationId: string; inputHash: string }): SharedRequestRecord {
    if (!input.requestKey || !input.inputHash) throw new Error("shared request requires key and input hash");
    return this.transaction(() => {
      const existing = this.getSharedRequest(input.requestKey);
      if (existing) {
        if (existing.conversationId !== input.conversationId || existing.inputHash !== input.inputHash) {
          throw new Error("shared request key conflicts with existing request");
        }
        return existing;
      }
      const conversation = this.getSharedConversation(input.conversationId);
      if (!conversation || conversation.closedAt) throw new Error("shared conversation is unavailable");
      this.db.run(
        `INSERT INTO shared_requests (request_key, conversation_id, input_hash, status, completed_speakers)
         VALUES (?, ?, ?, 'running', '[]')`,
        [input.requestKey, input.conversationId, input.inputHash],
      );
      return { requestKey: input.requestKey, conversationId: input.conversationId, inputHash: input.inputHash, status: "running", completedSpeakers: [], errorCode: null };
    });
  }

  getSharedRequest(requestKey: string): SharedRequestRecord | null {
    const row = this.db.query("SELECT * FROM shared_requests WHERE request_key = ?").get(requestKey) as Record<string, unknown> | undefined;
    return row ? this.mapSharedRequest(row) : null;
  }

  updateSharedRequest(requestKey: string, update: {
    status: SharedRequestRecord["status"];
    completedSpeakers: string[];
    errorCode?: string | null;
  }): SharedRequestRecord {
    const completedSpeakers = this.normalizeIdsOrEmpty(update.completedSpeakers, "completedSpeakers");
    return this.transaction(() => {
      const existing = this.getSharedRequest(requestKey);
      if (!existing) throw new Error("shared request not found");
      this.db.run(
        "UPDATE shared_requests SET status = ?, completed_speakers = ?, error_code = ? WHERE request_key = ?",
        [update.status, JSON.stringify(completedSpeakers), update.errorCode ?? null, requestKey],
      );
      return { ...existing, status: update.status, completedSpeakers, errorCode: update.errorCode ?? null };
    });
  }

  interruptRunningSharedRequests(): number {
    return this.transaction(() => {
      const result = this.db.run(
        "UPDATE shared_requests SET status = 'interrupted', error_code = 'writer_restarted' WHERE status = 'running'",
      );
      return Number(result.changes);
    });
  }

  recordContextBreakdown(sessionId: string, sections: Array<{ name: string; tokens: number }>, model: string | null | undefined): void {
    this.db.run(
      `INSERT INTO session_context_breakdowns (session_id, sections, model, recorded_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET sections = excluded.sections, model = excluded.model, recorded_at = excluded.recorded_at`,
      [sessionId, JSON.stringify(sections), model ?? null, new Date().toISOString()],
    );
  }

  getContextBreakdown(sessionId: string): { sections: Array<{ name: string; tokens: number }>; model: string | null; recordedAt: string } | null {
    const row = this.db.query("SELECT sections, model, recorded_at FROM session_context_breakdowns WHERE session_id = ?")
      .get(sessionId) as { sections: string; model: string | null; recorded_at: string } | null;
    return row ? { sections: JSON.parse(row.sections), model: row.model, recordedAt: row.recorded_at } : null;
  }

  addCacheTokens(sessionId: string, cacheRead: number, cacheWrite: number): void {
    this.db.run(
      "UPDATE sessions SET cache_read_tokens = cache_read_tokens + ?, cache_write_tokens = cache_write_tokens + ? WHERE id = ?",
      [cacheRead, cacheWrite, sessionId],
    );
  }

  endSession(id: string): void {
    this.db.run("UPDATE sessions SET ended = ? WHERE id = ?", [new Date().toISOString(), id]);
  }

  /** Snapshot the latest stored activity in one SQLite read. */
  sessionActivity(id: string): { lastTurnId: number; lastVisibleTs: string | null; foregroundVersion: number; foregroundCount: number; oldestForegroundStartedAt: string | null; activeSharedCount: number } {
    const row = this.db.query(`
      SELECT (SELECT COALESCE(MAX(id), 0) FROM turns WHERE session_id = sessions.id) AS lastTurnId,
        (SELECT ts FROM turns WHERE session_id = sessions.id AND deleted = 0 ORDER BY id DESC LIMIT 1) AS lastVisibleTs,
        foreground_version AS foregroundVersion,
        (SELECT COUNT(*) FROM session_foreground_turns WHERE session_id = sessions.id) AS foregroundCount,
        (SELECT MIN(started_at) FROM session_foreground_turns WHERE session_id = sessions.id) AS oldestForegroundStartedAt,
        (SELECT COUNT(*) FROM shared_requests WHERE conversation_id = sessions.id AND status = 'running') AS activeSharedCount
      FROM sessions WHERE id = ?
    `).get(id) as { lastTurnId: number; lastVisibleTs: string | null; foregroundVersion: number; foregroundCount: number; oldestForegroundStartedAt: string | null; activeSharedCount: number } | undefined;
    if (!row) throw new Error("session not found");
    return row;
  }

  /** End only if no turn was admitted or persisted since the activity snapshot and no marker remains open. */
  endSessionIfUnchanged(id: string, lastTurnId: number, foregroundVersion: number): boolean {
    const result = this.db.run(`
      UPDATE sessions SET ended = ?
      WHERE id = ? AND ended IS NULL
        AND (SELECT COALESCE(MAX(id), 0) FROM turns WHERE session_id = sessions.id) = ?
        AND foreground_version = ?
        AND NOT EXISTS (SELECT 1 FROM session_foreground_turns WHERE session_id = sessions.id)
    `, [new Date().toISOString(), id, lastTurnId, foregroundVersion]);
    return Number(result.changes) === 1;
  }

  /**
   * Claim a session for rotation (#631) before its end summary runs, so exactly one caller
   * summarizes it. The fences mirror `endSessionIfUnchanged`: a session that gained a turn or a
   * foreground marker since the snapshot is never claimed. A claim older than `staleBefore` is
   * taken over, so a rotator that died mid-summary cannot stall rotation forever.
   */
  claimSessionRotation(
    id: string,
    lastTurnId: number,
    foregroundVersion: number,
    token: string,
    staleBefore: string,
  ): boolean {
    const now = new Date().toISOString();
    const result = this.db.run(`
      UPDATE sessions SET rotation_claim = ?, rotation_claim_at = ?
      WHERE id = ? AND ended IS NULL
        AND (rotation_claim IS NULL OR rotation_claim_at IS NULL OR rotation_claim_at <= ?)
        AND (SELECT COALESCE(MAX(id), 0) FROM turns WHERE session_id = sessions.id) = ?
        AND foreground_version = ?
        AND NOT EXISTS (SELECT 1 FROM session_foreground_turns WHERE session_id = sessions.id)
    `, [token, now, id, staleBefore, lastTurnId, foregroundVersion]);
    return Number(result.changes) === 1;
  }

  /** The claim currently held on a session, if any (#631). */
  sessionRotationClaim(id: string): string | null {
    const row = this.db.query("SELECT rotation_claim FROM sessions WHERE id = ?").get(id) as { rotation_claim: string | null } | undefined;
    return row?.rotation_claim ?? null;
  }

  /**
   * The rotation claim on a session together with its liveness stamp (#631). A claim whose stamp
   * is older than the stale window belongs to a rotator that died; callers other than the rotator
   * (the idle reset, the next talk's sweep) use this to tell a live rotation from an orphaned one.
   */
  sessionRotationState(id: string): { token: string; at: string | null } | null {
    const row = this.db
      .query("SELECT rotation_claim, rotation_claim_at FROM sessions WHERE id = ?")
      .get(id) as { rotation_claim: string | null; rotation_claim_at: string | null } | undefined;
    if (!row?.rotation_claim) return null;
    return { token: row.rotation_claim, at: row.rotation_claim_at };
  }

  /**
   * Push the claim's liveness stamp forward while its owner is still working (#631). The
   * rotation's end handler may take longer than the stale window (a slow summary provider), and a
   * live handler must not have its claim taken over: the summary's check-then-write is not atomic,
   * so two handlers on one session can both write. Only the owner can renew, and only while the
   * claim is still its own, so a dead rotator still goes stale.
   */
  renewSessionRotation(id: string, token: string, at = new Date().toISOString()): boolean {
    const result = this.db.run(
      "UPDATE sessions SET rotation_claim_at = ? WHERE id = ? AND ended IS NULL AND rotation_claim = ?",
      [at, id, token],
    );
    return Number(result.changes) === 1;
  }

  /** Give a claim back without ending the session (the rotation did not happen after all). */
  releaseSessionRotation(id: string, token: string): void {
    this.db.run(
      "UPDATE sessions SET rotation_claim = NULL, rotation_claim_at = NULL WHERE id = ? AND rotation_claim = ?",
      [id, token],
    );
  }

  /**
   * Claim the right to write the one cross-session summary of a session's turns through
   * `lastTurnId` (#631). The rotation lease cannot make this exactly-once: a rotator paused past
   * the stale window loses its claim while its end handler keeps running, so the write itself is
   * fenced here, in the session database both handlers share.
   *
   * Returns `"done"` when that turn set is already summarized, `"busy"` when another live handler
   * holds the write, and `"claimed"` when this caller now owns it. A claim older than `staleBefore`
   * is taken over, so a handler that died before writing cannot block the summary forever.
   */
  claimSummaryWrite(
    summaryKey: string,
    sessionId: string,
    lastTurnId: number,
    token: string,
    staleBefore: string,
  ): "claimed" | "done" | "busy" {
    return this.transaction(() => {
      const row = this.db
        .query("SELECT state, claim_token, claimed_at FROM session_summary_writes WHERE summary_key = ?")
        .get(summaryKey) as { state: string; claim_token: string | null; claimed_at: string } | undefined;
      if (row?.state === "done") return "done";
      if (row && row.state === "claiming" && row.claimed_at > staleBefore) return "busy";
      this.db.run(`
        INSERT INTO session_summary_writes (summary_key, session_id, last_turn_id, claim_token, claimed_at, state)
        VALUES (?, ?, ?, ?, ?, 'claiming')
        ON CONFLICT(summary_key) DO UPDATE SET
          session_id = excluded.session_id,
          last_turn_id = excluded.last_turn_id,
          claim_token = excluded.claim_token,
          claimed_at = excluded.claimed_at,
          state = 'claiming'
      `, [summaryKey, sessionId, lastTurnId, token, new Date().toISOString()]);
      return "claimed";
    });
  }

  /**
   * Refresh the write claim's liveness stamp and report whether it is still ours (#631). Called
   * immediately before the memory write: a handler whose claim was taken over while its provider
   * call ran must not write, or the summary would land twice.
   */
  renewSummaryWrite(summaryKey: string, token: string, at = new Date().toISOString()): boolean {
    const result = this.db.run(
      "UPDATE session_summary_writes SET claimed_at = ? WHERE summary_key = ? AND claim_token = ? AND state = 'claiming'",
      [at, summaryKey, token],
    );
    return Number(result.changes) === 1;
  }

  /** Record that the summary was written, so the same turn set is never summarized again. */
  completeSummaryWrite(summaryKey: string, token: string): boolean {
    const result = this.db.run(
      "UPDATE session_summary_writes SET state = 'done' WHERE summary_key = ? AND claim_token = ? AND state = 'claiming'",
      [summaryKey, token],
    );
    return Number(result.changes) === 1;
  }

  /** Give the write claim back after a failed write, so a retry can persist the summary. */
  releaseSummaryWrite(summaryKey: string, token: string): void {
    this.db.run(
      "DELETE FROM session_summary_writes WHERE summary_key = ? AND claim_token = ? AND state = 'claiming'",
      [summaryKey, token],
    );
  }

  /** The highest turn id already napped for this agent, session and channel; 0 when none (#1427). */
  getNapMarker(agent: string, sessionId: string, channel: string): number {
    const row = this.db
      .query("SELECT napped_through_turn_id AS v FROM session_nap_marks WHERE agent = ? AND session_id = ? AND channel = ?")
      .get(agent, sessionId, channel) as { v: number } | undefined;
    return row?.v ?? 0;
  }

  /**
   * Replace the nap marker in one write after a pass, by the rule in `nextNapMarker`: a failed pass and a pass over
   * older turns leave it as it is, so it never moves backward. Returns the marker now stored (#1427).
   */
  recordNapPass(agent: string, sessionId: string, channel: string, lastTurnId: number, outcome: NapOutcome): number {
    return this.transaction(() => {
      const current = this.getNapMarker(agent, sessionId, channel);
      const next = nextNapMarker(current, lastTurnId, outcome);
      if (next !== current) {
        this.db.run(`
          INSERT INTO session_nap_marks (agent, session_id, channel, napped_through_turn_id) VALUES (?, ?, ?, ?)
          ON CONFLICT(agent, session_id, channel) DO UPDATE SET napped_through_turn_id = excluded.napped_through_turn_id
        `, [agent, sessionId, channel, next]);
      }
      return next;
    });
  }

  /** End a claimed session, provided the claim is still ours and nothing was admitted since. */
  endClaimedSession(id: string, token: string, lastTurnId: number, foregroundVersion: number): boolean {
    const result = this.db.run(`
      UPDATE sessions SET ended = ?, rotation_claim = NULL, rotation_claim_at = NULL
      WHERE id = ? AND ended IS NULL AND rotation_claim = ?
        AND (SELECT COALESCE(MAX(id), 0) FROM turns WHERE session_id = sessions.id) = ?
        AND foreground_version = ?
        AND NOT EXISTS (SELECT 1 FROM session_foreground_turns WHERE session_id = sessions.id)
    `, [new Date().toISOString(), id, token, lastTurnId, foregroundVersion]);
    return Number(result.changes) === 1;
  }

  /**
   * Open the successor of a rotated session (#631), atomically: a talk that gave up waiting for a
   * rotation may already have started a fresh session, and the rotation must adopt it instead of
   * creating a second open talk session that would strand that turn.
   */
  openTalkSuccessor(agent: string, previousSessionId: string): SessionRecord {
    return this.transaction(() => {
      const latest = this.getLatestSession(agent, "talk");
      const session = latest && !latest.ended && latest.id !== previousSessionId
        ? latest
        : this.createSession(agent, "talk");
      this.ensureMainBranch(session.id);
      return session;
    });
  }

  /** Atomically close an ambient shared conversation only if idle and unchanged since the activity snapshot. */
  closeSharedConversationIfUnchanged(id: string, lastTurnId: number, foregroundVersion: number): boolean {
    return this.transaction(() => {
      const now = new Date().toISOString();
      const result = this.db.run(`
        UPDATE sessions SET ended = ?
        WHERE id = ? AND ended IS NULL
          AND (SELECT COALESCE(MAX(id), 0) FROM turns WHERE session_id = sessions.id) = ?
          AND foreground_version = ?
          AND NOT EXISTS (SELECT 1 FROM session_foreground_turns WHERE session_id = sessions.id)
          AND NOT EXISTS (SELECT 1 FROM shared_requests WHERE conversation_id = sessions.id AND status = 'running')
          AND EXISTS (SELECT 1 FROM shared_conversations WHERE session_id = sessions.id AND kind = 'ambient' AND closed_at IS NULL)
      `, [now, id, lastTurnId, foregroundVersion]);
      if (Number(result.changes) !== 1) return false;
      this.db.run(
        "UPDATE shared_conversations SET closed_at = ? WHERE session_id = ? AND closed_at IS NULL",
        [now, id],
      );
      return true;
    });
  }

  appendTurn(sessionId: string, role: "user" | "assistant", content: string, branchId: number | null = null): TurnRecord {
    const now = new Date().toISOString();
    const result = this.db.run("INSERT INTO turns (session_id, role, content, ts, branch_id) VALUES (?, ?, ?, ?, ?)", [
      sessionId,
      role,
      content,
      now,
      branchId,
    ]);
    return { id: Number(result.lastInsertRowid), sessionId, role, content, ts: now };
  }

  createBranch(sessionId: string, name: string, parentBranchId: number | null = null, forkFromTurnId: number | null = null): BranchRecord {
    if (parentBranchId !== null) {
      const parent = this.db.query("SELECT session_id FROM branches WHERE id = ?").get(parentBranchId) as { session_id: string } | undefined;
      if (!parent || parent.session_id !== sessionId) {
        throw new Error("parent branch must belong to same session");
      }
    }

    const result = this.db.run(
      "INSERT INTO branches (session_id, name, parent_branch_id, fork_from_turn_id) VALUES (?, ?, ?, ?)",
      [sessionId, name, parentBranchId, forkFromTurnId],
    );
    const row = this.db.query("SELECT * FROM branches WHERE id = ?").get(Number(result.lastInsertRowid)) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`failed to create branch: ${name}`);
    return this.mapBranch(row);
  }

  getBranches(sessionId: string): BranchRecord[] {
    const rows = this.db.query("SELECT * FROM branches WHERE session_id = ? ORDER BY id ASC").all(sessionId) as Record<string, unknown>[];
    return rows.map((row) => this.mapBranch(row));
  }

  getActiveBranch(sessionId: string): BranchRecord | null {
    const row = this.db
      .query(
        `
        SELECT b.*
        FROM branches b
        JOIN sessions s ON s.active_branch_id = b.id
        WHERE s.id = ?
        `,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? this.mapBranch(row) : null;
  }

  setActiveBranch(sessionId: string, branchId: number): void {
    const branch = this.db.query("SELECT session_id FROM branches WHERE id = ?").get(branchId) as { session_id: string } | undefined;
    if (!branch || branch.session_id !== sessionId) {
      throw new Error("active branch must belong to same session");
    }
    this.db.run("UPDATE sessions SET active_branch_id = ? WHERE id = ?", [branchId, sessionId]);
  }

  deleteBranch(branchId: number): void {
    const descendants = this.getDescendantBranches(branchId);
    if (descendants.length > 0) {
      const names = descendants.map((branch) => branch.name).join(", ");
      throw new Error(`cannot delete branch with descendants: ${names}`);
    }

    this.db.run("UPDATE turns SET deleted = 1, deleted_at = ? WHERE branch_id = ? AND deleted = 0", [new Date().toISOString(), branchId]);
    this.db.run("UPDATE turns SET branch_id = NULL WHERE branch_id = ?", [branchId]);
    this.db.run("DELETE FROM branches WHERE id = ?", [branchId]);
  }

  getDescendantBranches(branchId: number): BranchRecord[] {
    const descendants: BranchRecord[] = [];
    const queue = [branchId];

    while (queue.length > 0) {
      const parentId = queue.shift()!;
      const rows = this.db.query("SELECT * FROM branches WHERE parent_branch_id = ? ORDER BY id ASC").all(parentId) as Record<string, unknown>[];
      const children = rows.map((row) => this.mapBranch(row));
      descendants.push(...children);
      queue.push(...children.map((child) => child.id));
    }

    return descendants;
  }

  getTurnsForBranch(branchId: number): TurnRecord[] {
    const chain: BranchRecord[] = [];
    let currentBranchId: number | null = branchId;

    for (let depth = 0; currentBranchId !== null; depth++) {
      if (depth >= 50) throw new Error("branch lineage depth exceeded 50");
      const row = this.db.query("SELECT * FROM branches WHERE id = ?").get(currentBranchId) as Record<string, unknown> | undefined;
      if (!row) throw new Error(`branch not found: ${currentBranchId}`);
      const branch = this.mapBranch(row);
      chain.unshift(branch);
      currentBranchId = branch.parentBranchId;
    }

    const turns: TurnRecord[] = [];
    for (let index = 0; index < chain.length; index++) {
      const branch = chain[index];
      const child = chain[index + 1];
      const rows =
        child?.forkFromTurnId !== undefined && child.forkFromTurnId !== null
          ? (this.db
              .query("SELECT * FROM turns WHERE branch_id = ? AND deleted = 0 AND id <= ? ORDER BY id ASC")
              .all(branch.id, child.forkFromTurnId) as Record<string, unknown>[])
          : (this.db.query("SELECT * FROM turns WHERE branch_id = ? AND deleted = 0 ORDER BY id ASC").all(branch.id) as Record<string, unknown>[]);
      turns.push(...rows.map((row) => this.mapTurn(row)));
    }

    return turns;
  }

  softDeleteTurnsOnBranch(branchId: number, keepLast: number): number {
    const rows = this.db
      .query("SELECT id FROM turns WHERE branch_id = ? AND deleted = 0 ORDER BY id ASC")
      .all(branchId) as Array<{ id: number }>;
    const deleteCount = Math.max(0, rows.length - Math.max(0, keepLast));
    if (deleteCount === 0) return 0;

    const ids = rows.slice(0, deleteCount).map((row) => row.id);
    this.db.run(
      `UPDATE turns SET deleted = 1, deleted_at = ? WHERE id IN (${ids.map(() => "?").join(", ")})`,
      [new Date().toISOString(), ...ids],
    );
    return ids.length;
  }

  getTurns(sessionId: string): TurnRecord[] {
    const rows = this.db.query("SELECT * FROM turns WHERE session_id = ? AND deleted = 0 ORDER BY id ASC").all(sessionId) as Record<string, unknown>[];
    return rows.map((row) => this.mapTurn(row));
  }

  getSummary(sessionId: string): SessionSummary | null {
    const row = this.db.query("SELECT summary, covers_through_turn, version FROM session_summaries WHERE session_id = ?").get(sessionId) as
      { summary: string; covers_through_turn: number; version: number } | null;
    return row ? { summary: row.summary, coversThroughTurn: row.covers_through_turn, version: row.version } : null;
  }

  /**
   * Replace the session's summary and soft-delete exactly `turnIds`, in one transaction, only if the stored
   * version is still `expectedVersion` (0 = no summary yet). Returns false, changing nothing, when another
   * compaction published first.
   */
  publishSummary(input: { sessionId: string; expectedVersion: number; summary: string; coversThroughTurn: number; turnIds: number[] }): boolean {
    return this.transaction(() => {
      const current = (this.db.query("SELECT version FROM session_summaries WHERE session_id = ?").get(input.sessionId) as { version: number } | null)?.version ?? 0;
      if (current !== input.expectedVersion) return false;
      this.db.run(
        `INSERT INTO session_summaries (session_id, summary, covers_through_turn, version, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET summary = excluded.summary, covers_through_turn = excluded.covers_through_turn,
           version = excluded.version, updated_at = excluded.updated_at`,
        [input.sessionId, input.summary, input.coversThroughTurn, current + 1, new Date().toISOString()],
      );
      this.db.run(
        "UPDATE turns SET deleted = 1, deleted_at = ? WHERE session_id = ? AND deleted = 0 AND id IN (SELECT value FROM json_each(?))",
        [new Date().toISOString(), input.sessionId, JSON.stringify(input.turnIds)],
      );
      return true;
    });
  }

  softDeleteTurns(sessionId: string, olderThanTurnId: number): number {
    const result = this.db.run(
      "UPDATE turns SET deleted = 1, deleted_at = ? WHERE session_id = ? AND id < ? AND deleted = 0",
      [new Date().toISOString(), sessionId, olderThanTurnId],
    );
    return result.changes;
  }

  deleteAllTurns(sessionId: string): void {
    this.db.run("DELETE FROM turns WHERE session_id = ?", [sessionId]);
  }

  /** Whether `turns` has `name`; a read-only preview must not migrate the table to find out. */
  private hasTurnColumn(name: string): boolean {
    return (this.db.query("PRAGMA table_info(turns)").all() as Array<{ name: string }>).some((column) => column.name === name);
  }

  /**
   * Soft-deleted turns whose tombstone is older than `cutoffIso` and that nothing still
   * references. The one predicate behind both the preview and the purge, so a dry run cannot
   * report a different set than an apply would delete.
   *
   * A soft-deleted turn is already invisible to every read path, so the row only grows the
   * table — but three things can still point at one: a narrative choice (deleted with its
   * turn), a shared utterance, and a branch fork point. Rows the last two still reference are
   * kept: dropping them would break the reference or silently rewrite a branch's history.
   *
   * The cutoff compares `deleted_at`, not `ts`: a turn written a year ago but compacted
   * yesterday has only been recoverable for a day. Rows tombstoned before `deleted_at` existed
   * were backfilled at migration time, so they keep a full grace period.
   */
  private purgeableTurnIds(cutoffIso: string): string {
    return `
      SELECT id FROM turns
      WHERE deleted = 1 AND deleted_at IS NOT NULL AND deleted_at < ?
        AND id NOT IN (SELECT turn_id FROM shared_utterances)
        AND id NOT IN (SELECT fork_from_turn_id FROM branches WHERE fork_from_turn_id IS NOT NULL)`;
  }

  /** How many turns `purgeDeletedTurns` would hard-delete, without deleting them. */
  countDeletedTurns(cutoffIso: string): number {
    // A read-only preview skips the migration, so a database written before these columns
    // existed still has no such column. Its tombstones carry no deletion time (`deleted_at`),
    // which the purge predicate already reads as "not yet purgeable", and without `deleted`
    // there are no tombstones at all: report zero rather than fail, and leave the upgrade to
    // the apply path, which migrates before querying.
    if (!this.hasTurnColumn("deleted") || !this.hasTurnColumn("deleted_at")) return 0;
    const row = this.db
      .query(`SELECT COUNT(*) AS c FROM (${this.purgeableTurnIds(cutoffIso)})`)
      .get(cutoffIso) as { c: number };
    return row.c;
  }

  /** Hard-delete soft-deleted turns whose tombstone is older than `cutoffIso`, returning how many went. */
  purgeDeletedTurns(cutoffIso: string): number {
    return this.transaction(() => {
      const purgeable = this.purgeableTurnIds(cutoffIso);
      this.db.run(`DELETE FROM narrative_choices WHERE turn_id IN (${purgeable})`, [cutoffIso]);
      return this.db.run(`DELETE FROM turns WHERE id IN (${purgeable})`, [cutoffIso]).changes;
    });
  }

  countTurns(sessionId: string): number {
    const row = this.db.query("SELECT COUNT(*) as c FROM turns WHERE session_id = ? AND deleted = 0").get(sessionId) as { c: number };
    return row.c;
  }

  ensureMainBranch(sessionId: string): number {
    const session = this.db.query("SELECT active_branch_id FROM sessions WHERE id = ?").get(sessionId) as { active_branch_id: number | null } | undefined;
    if (!session) throw new Error(`session not found: ${sessionId}`);
    if (session.active_branch_id !== null) return session.active_branch_id;

    this.db.run("INSERT OR IGNORE INTO branches (session_id, name) VALUES (?, 'main')", [sessionId]);
    const main = this.db.query("SELECT id FROM branches WHERE session_id = ? AND name = 'main'").get(sessionId) as { id: number } | undefined;
    if (!main) throw new Error(`failed to create main branch for session: ${sessionId}`);

    this.db.run("UPDATE sessions SET active_branch_id = ? WHERE id = ?", [main.id, sessionId]);
    this.db.run("UPDATE turns SET branch_id = ? WHERE session_id = ? AND branch_id IS NULL", [main.id, sessionId]);
    return main.id;
  }

  getProtectedTurns(sessionId: string, recentCount: number): TurnRecord[] {
    const rows = this.db.query("SELECT * FROM turns WHERE session_id = ? AND deleted = 0 ORDER BY id DESC LIMIT ?").all(sessionId, recentCount) as Record<string, unknown>[];
    return rows.reverse().map((row) => this.mapTurn(row));
  }

  getOlderTurns(sessionId: string, olderThanTurnId: number): TurnRecord[] {
    const rows = this.db.query("SELECT * FROM turns WHERE session_id = ? AND id < ? AND deleted = 0 ORDER BY id ASC").all(sessionId, olderThanTurnId) as Record<string, unknown>[];
    return rows.map((row) => this.mapTurn(row));
  }

  popLastTurn(sessionId: string): TurnRecord | null {
    const row = this.db.query("SELECT * FROM turns WHERE session_id = ? AND deleted = 0 ORDER BY id DESC LIMIT 1").get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    this.db.run("DELETE FROM turns WHERE id = ?", [row.id] as SQLQueryBindings[]);
    return this.mapTurn(row);
  }

  getLastUserMessage(sessionId: string): TurnRecord | null {
    const row = this.db.query("SELECT * FROM turns WHERE session_id = ? AND role = 'user' AND deleted = 0 ORDER BY id DESC LIMIT 1").get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapTurn(row);
  }

  getPaginatedTurns(sessionId: string, opts: { n: number; offset: number }): { turns: TurnRecord[]; total: number } {
    const total = this.countTurns(sessionId);
    const rows = this.db.query("SELECT * FROM turns WHERE session_id = ? AND deleted = 0 ORDER BY id ASC LIMIT ? OFFSET ?").all(sessionId, opts.n, opts.offset) as Record<string, unknown>[];
    const turns = rows.map((row) => this.mapTurn(row));
    return { turns, total };
  }

  close(): void {
    this.db.close();
  }

  private mapSession(row: Record<string, unknown>): SessionRecord {
    return {
      id: row.id as string,
      agent: row.agent as string,
      channel: row.channel as string,
      started: row.started as string,
      ended: row.ended as string | null,
      cacheReadTokens: (row.cache_read_tokens as number | null) ?? 0,
      cacheWriteTokens: (row.cache_write_tokens as number | null) ?? 0,
    };
  }

  private mapBranch(row: Record<string, unknown>): BranchRecord {
    return {
      id: row.id as number,
      sessionId: row.session_id as string,
      name: row.name as string,
      parentBranchId: row.parent_branch_id as number | null,
      forkFromTurnId: row.fork_from_turn_id as number | null,
      createdAt: row.created_at as string,
    };
  }

  private mapTurn(row: Record<string, unknown>): TurnRecord {
    return {
      id: row.id as number,
      sessionId: row.session_id as string,
      role: row.role as "user" | "assistant",
      content: row.content as string,
      ts: row.ts as string,
    };
  }

  private getSharedConversationByMeetingId(meetingId: string): SharedConversationRecord | null {
    const row = this.db.query(`
      SELECT sc.*, s.active_branch_id
      FROM shared_conversations sc JOIN sessions s ON s.id = sc.session_id
      WHERE sc.meeting_id = ?
    `).get(meetingId) as Record<string, unknown> | undefined;
    return row ? this.mapSharedConversation(row) : null;
  }

  private mapSharedConversation(row: Record<string, unknown>): SharedConversationRecord {
    const rootBranchId = row.active_branch_id as number | null;
    if (rootBranchId === null) throw new Error(`shared conversation has no root branch: ${row.session_id as string}`);
    return {
      sessionId: row.session_id as string,
      rootBranchId,
      kind: row.kind as SharedConversationRecord["kind"],
      placeId: row.place_id as string,
      meetingId: row.meeting_id as string | null,
      visibility: row.visibility as SharedConversationRecord["visibility"],
      readerIds: this.parseIds(row.reader_ids, "reader_ids"),
      inheritedFromConversationId: row.inherited_from_conversation_id as string | null,
      closedAt: row.closed_at as string | null,
      vacancyVersion: row.vacancy_version as number,
    };
  }

  private mapSharedUtterance(row: Record<string, unknown>): SharedUtteranceRecord {
    return {
      turnId: row.turn_id as number,
      conversationId: row.conversation_id as string,
      utteranceKey: row.utterance_key as string,
      requestId: row.request_id as string,
      speakerId: row.speaker_id as string,
      role: row.role as SharedUtteranceRecord["role"],
      content: row.content as string,
      source: row.source as SharedUtteranceRecord["source"],
      sourceId: row.source_id as string | null,
      meetingId: row.meeting_id as string | null,
      publicPayload: row.public_payload as string | null,
      ts: row.ts as string,
    };
  }

  private mapSharedRequest(row: Record<string, unknown>): SharedRequestRecord {
    return {
      requestKey: row.request_key as string,
      conversationId: row.conversation_id as string,
      inputHash: row.input_hash as string,
      status: row.status as SharedRequestRecord["status"],
      completedSpeakers: this.normalizeIdsOrEmpty(JSON.parse(row.completed_speakers as string), "completed_speakers"),
      errorCode: row.error_code as string | null,
    };
  }

  private normalizeIds(ids: string[], label: string): string[] {
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => !id || id.startsWith("@"))) {
      throw new Error(`${label} must be non-empty non-reserved IDs`);
    }
    const normalized = [...new Set(ids)].sort();
    if (normalized.length !== ids.length || normalized.some((id, index) => id !== ids[index])) {
      throw new Error(`${label} must be sorted and deduplicated`);
    }
    return normalized;
  }

  private parseIds(value: unknown, label: string): string[] {
    try {
      return this.normalizeIds(JSON.parse(String(value)), label);
    } catch (error) {
      throw new Error(`invalid ${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private normalizeIdsOrEmpty(ids: string[], label: string): string[] {
    if (Array.isArray(ids) && ids.length === 0) return [];
    return this.normalizeIds(ids, label);
  }

  private transaction<T>(fn: () => T): T {
    this.db.run("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.run("COMMIT");
      return result;
    } catch (error) {
      this.db.run("ROLLBACK");
      throw error;
    }
  }

  // ── Narrative Choices ───────────────────────────────────────────────

  recordChoice(choice: {
    id: string;
    sessionId: string;
    branchId: number | null;
    parentBranchId: number | null;
    turnId: number;
    label: string;
    value: string;
    agentResponse?: string;
    choiceIndex: number;
  }): void {
    this.db.run(
      `INSERT INTO narrative_choices (id, session_id, branch_id, parent_branch_id, turn_id, label, value, agent_response, choice_index)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [choice.id, choice.sessionId, choice.branchId, choice.parentBranchId, choice.turnId, choice.label, choice.value, choice.agentResponse ?? null, choice.choiceIndex],
    );
  }

  getNarrativeChoices(sessionId: string): Array<{
    id: string; branchId: number | null; parentBranchId: number | null;
    turnId: number; label: string; value: string; choiceIndex: number;
    timestamp: string;
  }> {
    const rows = this.db.query(
      "SELECT id, branch_id, parent_branch_id, turn_id, label, value, choice_index, timestamp FROM narrative_choices WHERE session_id = ? ORDER BY turn_id ASC",
    ).all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      branchId: (r.branch_id as number) ?? null,
      parentBranchId: (r.parent_branch_id as number) ?? null,
      turnId: r.turn_id as number,
      label: r.label as string,
      value: r.value as string,
      choiceIndex: r.choice_index as number,
      timestamp: r.timestamp as string,
    }));
  }

  getChoicesForBranch(branchId: number): Array<{
    id: string; label: string; value: string; turnId: number; timestamp: string;
  }> {
    const rows = this.db.query(
      "SELECT id, label, value, turn_id, timestamp FROM narrative_choices WHERE branch_id = ? ORDER BY turn_id ASC",
    ).all(branchId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      label: r.label as string,
      value: r.value as string,
      turnId: r.turn_id as number,
      timestamp: r.timestamp as string,
    }));
  }
}
