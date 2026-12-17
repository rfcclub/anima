/**
 * Continuity ledger (anima #1, Phase B).
 *
 * The canonical, durable record of captured continuity signals, plus the
 * outbound delivery work needed to reach the semantic backend. Where the
 * versioned envelope (`continuity-envelope.ts`) is pure shape validation, this
 * module owns transactions: a committed record and its delivery work land
 * together or not at all, and a retry of the same event can never create a
 * second canonical record.
 *
 * Deliberately not part of the memory store hierarchy: `AnimaEntityStore`
 * remains the durable local memory, and Hindsight remains a supplementary
 * semantic backend. This ledger is the authority for continuity records and for
 * what still needs delivery, so neither of those can silently become the source
 * of truth for identity.
 */

import { Database } from "bun:sqlite";
import { dirname } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import {
  CONTINUITY_AUDIT_KIND,
  CONTINUITY_ENVELOPE_VERSION,
  CONTINUITY_ORIGINS,
  CONTINUITY_VISIBILITIES,
  collidedRecordKey,
  narrowestVisibility,
  recordSignature,
  type CoalescedContinuityRecord,
  type ContinuityEnvelopeV1,
  type ContinuityOrigin,
  type ContinuityVisibility,
} from "./continuity-envelope";

export type { ContinuityOrigin };

export interface ContinuityRecord extends CoalescedContinuityRecord {
  origin: ContinuityOrigin;
  /** Canonical record that replaced this one, once supersession is explicit. */
  supersededBy?: string;
}

export type DeliveryStatus = "pending" | "delivered" | "failed";

export interface DeliveryWork {
  outboxId: string;
  recordKey: string;
  /** Stable document id sent to the backend; the same value on every retry. */
  documentId: string;
  attempts: number;
}

export interface DeliveryState {
  documentId: string;
  recordKey: string;
  status: DeliveryStatus;
  backendId?: string;
  version?: string;
  attempts: number;
  lastError?: string;
}

export interface CommitResult {
  created: boolean;
  record: ContinuityRecord;
  /** Present only for records that still need to reach the backend. */
  delivery?: DeliveryState;
}

/**
 * Authorization for any read of this ledger. Both fields are required by the
 * type system, so there is no "read everything" mode to accidentally call: a
 * read either names the identity it serves and the visibilities it may see, or
 * it does not compile.
 */
export interface ContinuityReadQuery {
  /** The identity whose continuity is being read. Required: there is no global read. */
  identity: string;
  /**
   * Visibility values the caller may read. Required, and empty means none:
   * an omitted or empty allowlist must never widen into "every visibility".
   */
  visibility: readonly ContinuityVisibility[];
}

export interface SubjectQuery extends ContinuityReadQuery {
  /** Evaluate expiry at this instant. Defaults to now. */
  at?: string;
}

export interface SubjectConflict {
  subject: string;
  recordKeys: string[];
  /** Unresolved contradictions stay explicit; this ledger never picks a winner. */
  unresolved: true;
}

const COLUMNS = `record_key, idempotency_key, identity, actor, visibility, source_kind, source_id,
  source_version, session_id, run_id, parent_run_id, event_time, ingested_at, kind, epistemic,
  parents_json, scope, content, subject, expires_at, origin, superseded_by`;

interface RecordRow {
  record_key: string;
  idempotency_key: string;
  identity: string;
  actor: string;
  visibility: string;
  source_kind: string;
  source_id: string;
  source_version: string;
  session_id: string | null;
  run_id: string | null;
  parent_run_id: string | null;
  event_time: string;
  ingested_at: string;
  kind: string;
  epistemic: string;
  parents_json: string;
  scope: string;
  content: string;
  subject: string | null;
  expires_at: string | null;
  origin: string;
  superseded_by: string | null;
}

interface DeliveryRow {
  outbox_id: string;
  record_key: string;
  document_id: string;
  status: string;
  backend_id: string | null;
  version: string | null;
  attempts: number;
  last_error: string | null;
  retry_at: number;
}

/**
 * A stored origin outside the vocabulary means the database was written by
 * something other than this module. Refuse it instead of casting, so a corrupt
 * or hand-edited row cannot be read as `native` and re-exported.
 */
function requireStoredOrigin(value: string): ContinuityOrigin {
  if (!(CONTINUITY_ORIGINS as readonly string[]).includes(value)) {
    throw new Error(`unknown continuity origin: ${value}`);
  }
  return value as ContinuityOrigin;
}

/**
 * A stored visibility outside the vocabulary means the database was written by
 * something other than this module. Rejecting it at the read boundary keeps a
 * hand-edited row from being returned by a scoped read that was never asked for.
 */
function requireStoredVisibility(value: string): ContinuityVisibility {
  if (!(CONTINUITY_VISIBILITIES as readonly string[]).includes(value)) {
    throw new Error(`unknown continuity visibility: ${value}`);
  }
  return value as ContinuityVisibility;
}

function toRecord(row: RecordRow): ContinuityRecord {
  return {
    version: CONTINUITY_ENVELOPE_VERSION,
    identity: row.identity,
    actor: row.actor,
    visibility: requireStoredVisibility(row.visibility),
    source: { kind: row.source_kind, id: row.source_id, version: row.source_version },
    sessionId: row.session_id ?? undefined,
    runId: row.run_id ?? undefined,
    parentRunId: row.parent_run_id ?? undefined,
    eventTime: row.event_time,
    ingestedAt: row.ingested_at,
    kind: row.kind as ContinuityEnvelopeV1["kind"],
    epistemic: row.epistemic as ContinuityEnvelopeV1["epistemic"],
    parents: JSON.parse(row.parents_json) as string[],
    scope: row.scope as ContinuityEnvelopeV1["scope"],
    content: row.content,
    subject: row.subject ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    idempotencyKey: row.idempotency_key,
    recordKey: row.record_key,
    origin: requireStoredOrigin(row.origin),
    supersededBy: row.superseded_by ?? undefined,
  };
}

/** scopedRecord is like toRecord, but omits supersededBy when the successor is not readable by the same query. */
function scopedRecord(row: RecordRow, query: ContinuityReadQuery, recordByKey: (key: string, q: ContinuityReadQuery) => ContinuityRecord | undefined): ContinuityRecord {
  const record = toRecord(row);
  if (row.superseded_by && !recordByKey(row.superseded_by, query)) {
    return { ...record, supersededBy: undefined };
  }
  return record;
}

function toDelivery(row: DeliveryRow): DeliveryState {
  return {
    documentId: row.document_id,
    recordKey: row.record_key,
    status: row.status as DeliveryStatus,
    backendId: row.backend_id ?? undefined,
    version: row.version ?? undefined,
    attempts: row.attempts,
    lastError: row.last_error ?? undefined,
  };
}

export class ContinuityLedger {
  private readonly db: Database;

  constructor(dbPath: string) {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS continuity_records (
        record_key     TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL,
        identity       TEXT NOT NULL,
        actor          TEXT NOT NULL,
        visibility     TEXT NOT NULL,
        source_kind    TEXT NOT NULL,
        source_id      TEXT NOT NULL,
        source_version TEXT NOT NULL,
        session_id     TEXT,
        run_id         TEXT,
        parent_run_id  TEXT,
        event_time     TEXT NOT NULL,
        ingested_at    TEXT NOT NULL,
        kind           TEXT NOT NULL,
        epistemic      TEXT NOT NULL,
        parents_json   TEXT NOT NULL,
        scope          TEXT NOT NULL,
        content        TEXT NOT NULL,
        subject        TEXT,
        expires_at     TEXT,
        origin         TEXT NOT NULL,
        superseded_by  TEXT,
        created_at     TEXT NOT NULL
      )
    `);
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_continuity_subject ON continuity_records(identity, subject, event_time)",
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_continuity_idempotency ON continuity_records(idempotency_key)",
    );
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS continuity_deliveries (
        outbox_id   TEXT PRIMARY KEY,
        record_key  TEXT NOT NULL UNIQUE,
        document_id TEXT NOT NULL,
        status      TEXT NOT NULL,
        backend_id  TEXT,
        version     TEXT,
        attempts    INTEGER NOT NULL DEFAULT 0,
        last_error  TEXT,
        retry_at    INTEGER NOT NULL DEFAULT 0,
        updated_at  TEXT NOT NULL
      )
    `);
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_continuity_deliveries_status ON continuity_deliveries(status, retry_at)",
    );
  }

  /**
   * Writes the canonical record and, for native records, its delivery work in
   * one immediate transaction.
   *
   * Identity is decided from the derived key *and* the observable signature of
   * the record, so a retry of the same event returns the existing record, while
   * a reused key with different content (changed number, date, negation or
   * outcome) is stored as a second event under a derived key instead of being
   * silently swallowed. A changed source version is simply a new key.
   */
  commit(envelope: ContinuityEnvelopeV1): CommitResult {
    const origin = envelope.origin;
    const signature = recordSignature(envelope);

    return this.db.transaction((): CommitResult => {
      const sameKey = this.recordsByIdempotencyKey(envelope.idempotencyKey);
      const duplicate = sameKey.find((row) => recordSignature(toRecord(row)) === signature);
      if (duplicate) {
        const record = toRecord(duplicate);
        return { created: false, record, delivery: this.rawDelivery(record.recordKey) };
      }

      const recordKey =
        sameKey.length === 0 ? envelope.idempotencyKey : collidedRecordKey(envelope.idempotencyKey, signature);
      const stored = this.rawRecordByKey(recordKey);
      if (stored) {
        return { created: false, record: stored, delivery: this.rawDelivery(stored.recordKey) };
      }

      this.db
        .query(
          `INSERT INTO continuity_records (${COLUMNS}, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          recordKey,
          envelope.idempotencyKey,
          envelope.identity,
          envelope.actor,
          envelope.visibility,
          envelope.source.kind,
          envelope.source.id,
          envelope.source.version,
          envelope.sessionId ?? null,
          envelope.runId ?? null,
          envelope.parentRunId ?? null,
          envelope.eventTime,
          envelope.ingestedAt,
          envelope.kind,
          envelope.epistemic,
          JSON.stringify(envelope.parents),
          envelope.scope,
          envelope.content,
          envelope.subject ?? null,
          envelope.expiresAt ?? null,
          origin,
          null,
          new Date().toISOString(),
        );

      const record = this.rawRecordByKey(recordKey)!;
      if (origin === "hindsight-import") {
        return { created: true, record };
      }

      // The backend document id is the canonical record key: stable across every
      // retry of this event, but distinct for a second event that reuses the
      // caller's idempotency key.
      const outboxId = `dp:${recordKey}`;
      this.db
        .query(
          `INSERT INTO continuity_deliveries (outbox_id, record_key, document_id, status, attempts, retry_at, updated_at)
           VALUES (?, ?, ?, 'pending', 0, 0, ?)`,
        )
        .run(outboxId, recordKey, recordKey, new Date().toISOString());

      return { created: true, record, delivery: this.rawDelivery(recordKey) };
    }).immediate();
  }

  private recordsByIdempotencyKey(idempotencyKey: string): RecordRow[] {
    return this.db
      .query(`SELECT ${COLUMNS} FROM continuity_records WHERE idempotency_key = ? ORDER BY created_at, record_key`)
      .all(idempotencyKey) as RecordRow[];
  }

  /** Delivery work that is pending and past its backoff. Stable document ids, oldest first. */
  dueDeliveries(nowMs: number = Date.now()): DeliveryWork[] {
    const rows = this.db
      .query(
        `SELECT outbox_id, record_key, document_id, attempts FROM continuity_deliveries
         WHERE status IN ('pending', 'failed') AND retry_at <= ?
         ORDER BY updated_at, outbox_id`,
      )
      .all(nowMs) as Array<Pick<DeliveryRow, "outbox_id" | "record_key" | "document_id" | "attempts">>;
    return rows.map((row) => ({
      outboxId: row.outbox_id,
      recordKey: row.record_key,
      documentId: row.document_id,
      attempts: row.attempts,
    }));
  }

  /** The backend outcome is unknown: keep the same document id for the next attempt. */
  deliverUnknown(outboxId: string, error: string, retryAtMs: number = 0): void {
    const result = this.db
      .query(
        `UPDATE continuity_deliveries
         SET status = 'failed', attempts = attempts + 1, last_error = ?, retry_at = ?, updated_at = ?
         WHERE outbox_id = ?`,
      )
      .run(error.slice(0, 300), retryAtMs, new Date().toISOString(), outboxId);
    this.requireDelivery(outboxId, result.changes);
  }

  /** The backend confirmed the document; record its own id and version for reconciliation. */
  delivered(outboxId: string, result: { backendId: string; version?: string }): void {
    const written = this.db
      .query(
        `UPDATE continuity_deliveries
         SET status = 'delivered', backend_id = ?, version = ?, last_error = NULL, updated_at = ?
         WHERE outbox_id = ?`,
      )
      .run(result.backendId, result.version ?? null, new Date().toISOString(), outboxId);
    this.requireDelivery(outboxId, written.changes);
  }

  /**
   * An update that matched no delivery row silently "succeeded" and lost the
   * backend's acknowledgement, so an unknown outbox id is a caller bug worth
   * throwing on rather than masking.
   */
  private requireDelivery(outboxId: string, changes: number): void {
    if (changes === 0) throw new Error(`unknown delivery: ${outboxId}`);
  }

  /**
   * Delivery state of one record. Scoped like every other read: a caller that may
   * not read the record may not read its delivery progress either.
   */
  delivery(recordKey: string, query: ContinuityReadQuery): DeliveryState | undefined {
    if (!this.recordByKey(recordKey, query)) return undefined;
    return this.rawDelivery(recordKey);
  }

  /** One record by key, subject to the same identity and visibility rules as a bulk read. */
  recordByKey(recordKey: string, query: ContinuityReadQuery): ContinuityRecord | undefined {
    if (query.visibility.length === 0) return undefined;
    const row = this.db
      .query(`SELECT ${COLUMNS} FROM continuity_records WHERE record_key = ? AND ${this.scopePredicate(query)}`)
      .get(recordKey, ...this.scopeParams(query)) as RecordRow | undefined;
    return row ? scopedRecord(row, query, (k, q) => this.rawRecordByKey(k)) : undefined;
  }

  /** Internal read for transaction bodies and tests: no access decision is made here. */
  private rawRecordByKey(recordKey: string): ContinuityRecord | undefined {
    const row = this.db
      .query(`SELECT ${COLUMNS} FROM continuity_records WHERE record_key = ?`)
      .get(recordKey) as RecordRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  private rawDelivery(recordKey: string): DeliveryState | undefined {
    const row = this.db
      .query("SELECT * FROM continuity_deliveries WHERE record_key = ?")
      .get(recordKey) as DeliveryRow | undefined;
    return row ? toDelivery(row) : undefined;
  }

  /**
   * Identity and visibility predicate shared by every scoped read.
   *
   * `self` and `trusted` stay inside the reading identity: no admission list for
   * `trusted` exists yet, so it cannot honestly widen anything. `shared` is the
   * one token that publishes beyond the owner, so its rows are reachable by any
   * identity whose allowlist contains it. The allowlist is still a grant: a
   * visibility nobody asked for is never returned, and an empty allowlist is
   * short-circuited by each caller before this runs.
   */
  private scopePredicate(query: ContinuityReadQuery): string {
    const clauses = query.visibility.map((visibility) =>
      visibility === "shared" ? "visibility = 'shared'" : "(identity = ? AND visibility = ?)",
    );
    return `(${clauses.join(" OR ")})`;
  }

  private scopeParams(query: ContinuityReadQuery): string[] {
    const params: string[] = [];
    for (const visibility of query.visibility) {
      if (visibility === "shared") continue;
      params.push(query.identity, visibility);
    }
    return params;
  }

  /**
   * Every record the caller may read, across subjects. Scoped: it takes the same
   * identity and visibility allowlist as a subject read, because a caller that
   * may not see a row for one subject may not see it here either.
   */
  records(query: ContinuityReadQuery): ContinuityRecord[] {
    if (query.visibility.length === 0) return [];
    const rows = this.db
      .query(
        `SELECT ${COLUMNS} FROM continuity_records
         WHERE ${this.scopePredicate(query)}
         ORDER BY ingested_at, record_key`,
      )
      .all(...this.scopeParams(query)) as RecordRow[];
    return rows.map((row) => scopedRecord(row, query, this.recordByKey.bind(this)));
  }

  /**
   * Replaces an older record with a newer one. Only an explicit call does this:
   * a newer ingestion timestamp alone never establishes a newer real-world fact.
   *
   * The call is validated, not merely existence-checked:
   * - a record cannot supersede itself, because that would leave the subject with
   *   no current record and no successor;
   * - both records must belong to the same identity and the same subject, so one
   *   identity can neither erase another's state nor fold two subjects together;
   * - an already-superseded record cannot be re-pointed, because two audit rows
   *   claiming one record would disagree with the record's own state.
   *
   * The supersession itself is recorded as an audit row of its own kind
   * (`supersession`) with `derived` epistemic status, so no evidence-counting
   * path can mistake bookkeeping for a verified outcome. It carries no subject
   * and no content of its own, so it can never surface as current advice, and it
   * inherits the *narrower* of the two records' visibilities so it can never
   * publish a `self` record's key to a wider audience.
   */
  supersede(oldRecordKey: string, newRecordKey: string, reason: string): void {
    if (oldRecordKey === newRecordKey) {
      throw new Error(`cannot supersede a record with itself: ${oldRecordKey}`);
    }
    const auditKey = `${newRecordKey}:supersedes:${oldRecordKey}`;

    this.db.transaction(() => {
      const oldRecord = this.rawRecordByKey(oldRecordKey);
      const newRecord = this.rawRecordByKey(newRecordKey);
      if (!oldRecord || !newRecord) {
        throw new Error(`cannot supersede unknown record: ${oldRecordKey} -> ${newRecordKey}`);
      }
      if (oldRecord.identity !== newRecord.identity) {
        throw new Error(
          `cannot supersede a record owned by another identity: ${oldRecord.identity} -> ${newRecord.identity}`,
        );
      }
      if (oldRecord.subject !== newRecord.subject) {
        throw new Error(
          `cannot supersede across subjects: ${oldRecord.subject ?? "(none)"} -> ${newRecord.subject ?? "(none)"}`,
        );
      }
      if (oldRecord.supersededBy !== undefined) {
        // Replaying the same supersession (after a restart or a retry) is a no-op.
        if (oldRecord.supersededBy === newRecordKey) return;
        throw new Error(
          `record ${oldRecordKey} is already superseded by ${oldRecord.supersededBy}`,
        );
      }
      if (newRecord.supersededBy !== undefined) {
        throw new Error(`cannot supersede with an already-superseded record: ${newRecordKey}`);
      }

      // Decide "already applied" from the write itself rather than from a prior
      // read. Two callers that both saw the audit row as absent cannot both
      // insert: the primary key admits one, and the loser re-reads the record.
      const now = new Date().toISOString();
      const audit = this.db
        .query(
          `INSERT OR IGNORE INTO continuity_records (${COLUMNS}, created_at)
           SELECT ?, ?, identity, actor, ?, source_kind, source_id, source_version,
                  session_id, run_id, parent_run_id, event_time, ?, ?, 'derived', ?,
                  scope, ?, NULL, NULL, origin, NULL, ?
           FROM continuity_records WHERE record_key = ?`,
        )
        .run(
          auditKey,
          auditKey,
          narrowestVisibility(oldRecord.visibility, newRecord.visibility),
          now,
          CONTINUITY_AUDIT_KIND,
          JSON.stringify([oldRecordKey, newRecordKey]),
          `superseded by ${newRecordKey}: ${reason}`,
          now,
          oldRecordKey,
        );

      if (audit.changes === 0) {
        // A row already sits at the audit key. That is only evidence a
        // supersession was applied when the record itself says so; otherwise it
        // is a caller-planted key and must not be mistaken for the decision.
        const current = this.rawRecordByKey(oldRecordKey);
        if (current?.supersededBy === newRecordKey) return;
        throw new Error(
          `audit key ${auditKey} is already occupied by an unrelated record; refusing to treat it as an applied supersession`,
        );
      }

      this.db
        .query("UPDATE continuity_records SET superseded_by = ? WHERE record_key = ?")
        .run(newRecordKey, oldRecordKey);
    }).immediate();
  }

  /**
   * Records that still belong in current context for a subject: not superseded,
   * not expired at `at`, visible to the caller, and not older than the newest
   * event time for that subject.
   */
  currentForSubject(subject: string, options: SubjectQuery): ContinuityRecord[] {
    const at = options.at ?? new Date().toISOString();
    const rows = this.subjectRows(subject, options);
    const live = rows.filter(
      (row) => row.superseded_by === null && (row.expires_at === null || Date.parse(row.expires_at) > Date.parse(at)),
    );
    if (live.length === 0) return [];
    const newest = Math.max(...live.map((row) => Date.parse(row.event_time)));
    return live.filter((row) => Date.parse(row.event_time) === newest).map((row) => scopedRecord(row, options, (key, q) => this.recordByKey(key, q)));
  }

  /** Every record ever stored for a subject, including superseded and expired ones. */
  history(subject: string, options: SubjectQuery): ContinuityRecord[] {
    return this.subjectRows(subject, options)
      .sort((a, b) => Date.parse(a.event_time) - Date.parse(b.event_time))
      .map((row) => scopedRecord(row, options, (key, q) => this.recordByKey(key, q)));
  }

  /**
   * Live records for a subject that disagree. Kept explicit: conflicting advice
   * is surfaced for review, never averaged into one confident answer.
   */
  conflicts(subject: string, options: SubjectQuery): SubjectConflict[] {
    const at = options.at ?? new Date().toISOString();
    const live = this.subjectRows(subject, options).filter(
      (row) => row.superseded_by === null && (row.expires_at === null || Date.parse(row.expires_at) > Date.parse(at)),
    );
    if (live.length < 2) return [];
    const byContent = new Map<string, string[]>();
    for (const row of live) {
      const keys = byContent.get(row.content) ?? [];
      keys.push(row.record_key);
      byContent.set(row.content, keys);
    }
    if (byContent.size < 2) return [];
    return [{ subject, recordKeys: live.map((row) => row.record_key), unresolved: true }];
  }

  private subjectRows(subject: string, options: SubjectQuery): RecordRow[] {
    if (options.visibility.length === 0) return [];
    const sql = `SELECT ${COLUMNS} FROM continuity_records
      WHERE subject = ? AND ${this.scopePredicate(options)}`;
    return this.db.query(sql).all(subject, ...this.scopeParams(options)) as RecordRow[];
  }

  close(): void {
    this.db.close();
  }
}
