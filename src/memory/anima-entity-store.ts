import { Database, type Statement, type SQLQueryBindings } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { GoogleGenerativeAI, TaskType } from "@google/generative-ai";
import type { AgentMemoryStore, AgentMemoryEntry, RecallOptions, BootstrapOptions, MemoryScope, RecentFilterOptions } from "./contract";
import { configureMemoryWal } from "./sqlite-wal";
import { CONFIDENTIAL_METADATA_FLAGS, NO_EGRESS_SCOPES, type StoredScopeMarkers, effectiveScope, isHeldScope } from "./embedding-policy";
import { addColumnIfMissing, applyMigrations } from "./schema-version";
import { embeddingEgressDecision } from "./embedding-egress";
import {
  type IncomingSynapse,
  type SynapseImportReport,
  emptySynapseReport,
  readSynapseRow,
  sameSynapsePayload,
} from "./synapse-row";

/** Current on-disk schema version for the neuron graph (see `schema-version.ts`). */
const SCHEMA_VERSION = 1;

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export interface Neuron {
  id: string;
  /**
   * The scope the record was written under, resolved by the same rule as
   * `AgentMemoryEntry.scope` (`scope || type || "fact"`), so a write guard
   * cannot read `undefined` and silently never fire. Rows that predate the
   * scope column report their legacy `type` here, exactly as they are read back.
   */
  scope: MemoryScope;
  type: string;
  content: string;
  metadata: Record<string, unknown>;
  accessCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface Synapse {
  id: string;
  sourceId: string;
  targetId: string;
  type: string;
  weight: number;
  metadata: Record<string, unknown>;
}

export interface SearchResult {
  neuron: Neuron;
  score: number;
}

/* ------------------------------------------------------------------ */
/*  Entity Store                                                       */
/* ------------------------------------------------------------------ */

const EMBEDDING_MODEL = "models/gemini-embedding-2";
const RRF_K = 60;

/**
 * AnimaEntityStore — SQLite-backed neural entity store with hybrid search.
 *
 * The standard fallback memory backend for all non-core colony agents,
 * implementing the full AgentMemoryStore contract. Stores neurons (memory
 * entries) and synapses (weighted relationships) in an SQLite database with
 * FTS5 full-text search. When GEMINI_API_KEY is configured, also generates
 * and stores embeddings for semantic vector search, combining results via
 * Reciprocal Rank Fusion (RRF). Supports scope/tag/confidence filtering and
 * provides direct CRUD access to the underlying graph structure.
 */
export class AnimaEntityStore implements AgentMemoryStore {
  private db!: Database;
  private stmtCache = new Map<string, Statement>();
  private embeddingClient: GoogleGenerativeAI | null = null;
  private embeddingsAvailable = false;
  private readonly pendingEmbeddings = new Set<Promise<void>>();

  constructor(private readonly dbPath: string) {}

  /** The database this handle is attached to, used to report which store failed. */
  get path(): string {
    return this.dbPath;
  }

  /**
   * Open an existing database without creating, migrating or writing anything — the
   * dry-run side of the retention sweep. The schema is assumed present; a database
   * that is not a memory store fails on the first query and is reported, not migrated.
   */
  static openReadOnly(dbPath: string): AnimaEntityStore {
    const store = new AnimaEntityStore(dbPath);
    store.db = new Database(dbPath, { readonly: true });
    store.db.run("PRAGMA busy_timeout=5000");
    store.db.run("PRAGMA foreign_keys=ON");
    return store;
  }

  /* ------------------------------------------------------------------ */
  /*  Lifecycle                                                          */
  /* ------------------------------------------------------------------ */

  async initialize(): Promise<void> {
    const dir = dirname(this.dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    this.db = new Database(this.dbPath);
    try {
      await configureMemoryWal(this.db);
      this.initializeSchema();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /**
   * Bring the on-disk schema to `SCHEMA_VERSION`. Every statement below is
   * idempotent, so a database from before versioning (version 0) is upgraded
   * in place; the whole migration, including the FTS rebuild, is one
   * transaction and a database from a newer binary is refused.
   */
  private initializeSchema(): void {
    this.db.exec("PRAGMA foreign_keys=ON");

    applyMigrations(this.db, {
      dbPath: this.dbPath,
      version: SCHEMA_VERSION,
      migrate: (db) => this.migrateSchema(db),
    });

    // Check embedding availability
    const apiKey = process.env.GEMINI_API_KEY;
    if (apiKey) {
      try {
        this.embeddingClient = new GoogleGenerativeAI(apiKey);
        this.embeddingsAvailable = true;
      } catch {
        this.embeddingsAvailable = false;
      }
    }
  }

  private migrateSchema(db: Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS neurons (
        id           TEXT PRIMARY KEY,
        type         TEXT NOT NULL,
        content      TEXT NOT NULL,
        metadata     TEXT NOT NULL DEFAULT '{}',
        access_count INTEGER NOT NULL DEFAULT 0,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      )
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS synapses (
        id         TEXT PRIMARY KEY,
        source_id  TEXT NOT NULL REFERENCES neurons(id) ON DELETE CASCADE,
        target_id  TEXT NOT NULL REFERENCES neurons(id) ON DELETE CASCADE,
        type       TEXT NOT NULL,
        weight     REAL NOT NULL DEFAULT 1.0,
        metadata   TEXT NOT NULL DEFAULT '{}'
      )
    `);

    // A legacy database may carry an FTS table built with the old default
    // tokenizer. Read its definition before touching anything: the rebuild
    // belongs inside this migration's transaction, not in an unbounded
    // startup write.
    const existingFts = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='neurons_fts'"
    ).get() as { sql: string } | undefined;

    const needsFtsRebuild = !existingFts?.sql?.includes("trigram");
    if (needsFtsRebuild) {
      // The triggers are recreated from scratch below, after the rebuild.
      db.exec("DROP TRIGGER IF EXISTS neurons_ai");
      db.exec("DROP TRIGGER IF EXISTS neurons_ad");
      db.exec("DROP TRIGGER IF EXISTS neurons_au");
      db.exec("DROP TABLE IF EXISTS neurons_fts");
    }

    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS neurons_fts USING fts5(
        content,
        content='neurons',
        content_rowid='rowid',
        tokenize='trigram'
      )
    `);

    // A fresh FTS table starts empty, so an existing neuron table must be
    // indexed here; on a new database the rebuild is a no-op.
    if (needsFtsRebuild) {
      db.exec("INSERT INTO neurons_fts(neurons_fts) VALUES('rebuild')");
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS embeddings (
        neuron_id TEXT NOT NULL REFERENCES neurons(id) ON DELETE CASCADE,
        embedding BLOB NOT NULL,
        model     TEXT NOT NULL,
        PRIMARY KEY (neuron_id, model)
      )
    `);

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_synapses_source ON synapses(source_id)
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_synapses_target ON synapses(target_id)
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_neurons_type ON neurons(type)
    `);

    // FTS sync triggers
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS neurons_ai AFTER INSERT ON neurons BEGIN
        INSERT INTO neurons_fts(rowid, content) VALUES (new.rowid, new.content);
      END
    `);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS neurons_ad AFTER DELETE ON neurons BEGIN
        INSERT INTO neurons_fts(neurons_fts, rowid, content) VALUES('delete', old.rowid, old.content);
      END
    `);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS neurons_au AFTER UPDATE ON neurons BEGIN
        INSERT INTO neurons_fts(neurons_fts, rowid, content) VALUES('delete', old.rowid, old.content);
        INSERT INTO neurons_fts(rowid, content) VALUES (new.rowid, new.content);
      END
    `);

    // Legacy databases predate these columns. `addColumnIfMissing` absorbs only
    // the already-present case: a locked or full database still throws.
    addColumnIfMissing(db, "neurons", "scope", "TEXT");
    addColumnIfMissing(db, "neurons", "tags", "TEXT NOT NULL DEFAULT '[]'");
    addColumnIfMissing(db, "neurons", "source", "TEXT");
    addColumnIfMissing(db, "neurons", "confidence", "REAL NOT NULL DEFAULT 0.5");
    // Provenance tracking (parent_ids, constraints).
    addColumnIfMissing(db, "neurons", "parent_ids", "TEXT");
    addColumnIfMissing(db, "neurons", "constraints", "TEXT");

    // Scratchpad table for session-scoped key-value notes
    db.exec(`
      CREATE TABLE IF NOT EXISTS scratchpad (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
  }

  /* ------------------------------------------------------------------ */
  /*  AgentMemoryStore Interface Implementation                          */
  /* ------------------------------------------------------------------ */

  async remember(entry: Omit<AgentMemoryEntry, "id" | "createdAt">): Promise<AgentMemoryEntry> {
    const garbage = this.garbageEntry(entry);
    if (garbage) return garbage;
    return this.insertEntry(entry);
  }

  /**
   * Atomic idempotent write (#631 review): the tag lookup and the insert run in one immediate
   * transaction, so two writers that both saw the tag missing cannot both persist.
   */
  async rememberOnce(
    tag: string,
    entry: Omit<AgentMemoryEntry, "id" | "createdAt">,
  ): Promise<{ entry: AgentMemoryEntry; wrote: boolean; refused?: boolean }> {
    return this.db.transaction(() => {
      const existing = this.findRowByTag(tag);
      if (existing) return { entry: this.toAgentMemoryEntry(existing), wrote: false };
      // The garbage filter exists to keep auto-captured transcript noise and tool-call blobs out of
      // the neuron table. A cross-session summary is generated text with its own source, not a
      // transcript line, so it is never refused: refusing it would drop a conversation's
      // continuity summary for good (#631 review).
      const garbage = entry.source === "cross-session-memory" ? undefined : this.garbageEntry(entry);
      // A refusal is not "already present": the content was never persisted, so the caller must
      // not mark its work done (#631 review).
      if (garbage) return { entry: garbage, wrote: false, refused: true };
      const tags = entry.tags?.includes(tag) ? entry.tags : [...(entry.tags ?? []), tag];
      return { entry: this.insertEntry({ ...entry, tags }), wrote: true };
    }).immediate();
  }

  /** The no-op entry for content the store refuses to persist, or undefined for real content. */
  private garbageEntry(
    entry: Omit<AgentMemoryEntry, "id" | "createdAt">,
  ): AgentMemoryEntry | undefined {
    const content = entry.content ?? "";
    const stripped = content.trimStart();
    if (
      stripped.startsWith("[auto] assistant:") ||
      stripped.startsWith("[auto] user:") ||
      (stripped.startsWith('[{"type"') && (stripped.includes('"toolCall"') || stripped.includes('"type":"toolCall"')))
    ) {
      const now = new Date().toISOString();
      return { id: "skipped-garbage", content, scope: entry.scope, tags: entry.tags ?? [], confidence: 0, source: entry.source, createdAt: now, metadata: {} };
    }
    return undefined;
  }

  /** Insert one entry and start its embedding/provenance side effects. Synchronous by design. */
  private insertEntry(entry: Omit<AgentMemoryEntry, "id" | "createdAt">): AgentMemoryEntry {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const tagsJson = JSON.stringify(entry.tags ?? []);
    const metadata = { ...(entry.metadata ?? {}), _scope: entry.scope };
    const parentIdsJson = JSON.stringify(entry.parentIds ?? []);
    const constraintsJson = JSON.stringify(entry.constraints ?? []);

    this.stmt(
      "INSERT INTO neurons (id, type, content, scope, tags, source, confidence, metadata, parent_ids, constraints, access_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
    ).run(id, entry.scope, entry.content, entry.scope, tagsJson, entry.source, entry.confidence ?? 0.5, JSON.stringify(metadata), parentIdsJson, constraintsJson, now, now);

    this.scheduleEmbedding(id, entry.content);

    // Auto-create synapses to parent entries (provenance edges)
    if (entry.parentIds && entry.parentIds.length > 0) {
      for (const parentId of entry.parentIds) {
        // Verify parent exists before creating synapse
        const parent = this.stmt("SELECT id FROM neurons WHERE id = ?").get(parentId);
        if (parent) {
          const synapseId = crypto.randomUUID();
          this.stmt(
            "INSERT INTO synapses (id, source_id, target_id, type, weight, metadata) VALUES (?, ?, ?, ?, ?, ?)",
          ).run(synapseId, parentId, id, "derives_from", 1.0, JSON.stringify({ type: "provenance" }));
        }
      }
    }

    return {
      id,
      content: entry.content,
      scope: entry.scope,
      tags: entry.tags ?? [],
      confidence: entry.confidence ?? 0.5,
      source: entry.source,
      createdAt: now,
      metadata,
      parentIds: entry.parentIds,
      constraints: entry.constraints,
    };
  }

  async recall(query: string, options?: RecallOptions): Promise<AgentMemoryEntry[]> {
    const topK = options?.topK ?? 10;
    // Omitted filter: rows invalidated to confidence 0 stay out of default
    // recall. An explicit minConfidence (0 included) is applied as given.
    const results = await this.search(query, topK * 2, { minConfidence: options?.minConfidence });

    let entries = results
      .map((r) => {
        const row = this.stmt("SELECT * FROM neurons WHERE id = ?").get(r.neuron.id) as Row | undefined;
        return row ? this.toAgentMemoryEntry(row) : null;
      })
      .filter((e): e is AgentMemoryEntry => e !== null);

    // Filter by scope if specified
    if (options?.scopes && options.scopes.length > 0) {
      entries = entries.filter((e) => options.scopes!.includes(e.scope as MemoryScope));
    }

    // Apply offset
    if (options?.offset !== undefined) {
      entries = entries.slice(options.offset);
    }

    return entries.slice(0, topK);
  }

  async bootstrap(options?: BootstrapOptions): Promise<AgentMemoryEntry[]> {
    const maxEntries = options?.maxEntries ?? 10;

    // 1. Most recent entries
    const recent = this.stmt(
      "SELECT * FROM neurons WHERE confidence > 0 ORDER BY created_at DESC LIMIT ?",
    ).all(maxEntries) as Row[];

    // 2. Top accessed entries
    const topAccessed = this.stmt(
      "SELECT * FROM neurons WHERE confidence > 0 ORDER BY access_count DESC, created_at DESC LIMIT ?",
    ).all(maxEntries) as Row[];

    // Deduplicate by id
    const seen = new Set<string>();
    const results: AgentMemoryEntry[] = [];

    for (const rows of [topAccessed, recent]) {
      for (const row of rows) {
        const entry = this.toAgentMemoryEntry(row);
        if (!seen.has(entry.id)) {
          seen.add(entry.id);
          results.push(entry);
        }
      }
    }

    return results.slice(0, maxEntries);
  }

  /**
   * Most recent records matching a filter, newest first, limited after the
   * filter. `bootstrap()` samples the whole store, so a caller that needs the
   * newest records of one kind cannot filter its result without losing records.
   */
  async recent(options: RecentFilterOptions): Promise<AgentMemoryEntry[]> {
    const where: string[] = [];
    const params: SQLQueryBindings[] = [];
    if (options.scopes && options.scopes.length > 0) {
      // Match the scope a record reports, falling back to its type only for
      // legacy rows that predate the scope column. Testing scope and type
      // independently would return a record whose (e.g. locked) scope differs
      // from the requested kind just because its type happens to match.
      const placeholders = options.scopes.map(() => "?").join(", ");
      where.push(`(CASE WHEN scope IS NULL OR scope = '' THEN type ELSE scope END) IN (${placeholders})`);
      params.push(...options.scopes);
    }
    if (options.since !== undefined) {
      where.push("created_at >= ?");
      params.push(options.since);
    }
    const sql = `SELECT * FROM neurons${
      where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""
    } ORDER BY created_at DESC, id DESC LIMIT ?`;
    params.push(options.limit);
    const rows = this.stmt(sql).all(...params) as Row[];
    return rows.map((row) => this.toAgentMemoryEntry(row));
  }

  /** Remove an entry by id. No-op if id does not exist. */
  async forget(id: string): Promise<void> {
    this.deleteNeuron(id);
  }

  /**
   * Exact tag match — backs idempotent remember() (#631 review).
   *
   * The tags are a JSON array on the neuron row, so the match runs through `json_each` rather than
   * a `LIKE` over the serialized array: a substring match would make `idem:a` hit `idem:ab` and
   * dedupe the wrong write. Without this method every caller of the contract's dedupe path — the
   * cross-session summary write included — had to assume "cannot dedupe" and always wrote.
   */
  async findByTag(tag: string): Promise<AgentMemoryEntry | undefined> {
    const row = this.findRowByTag(tag);
    return row ? this.toAgentMemoryEntry(row) : undefined;
  }

  /** The raw neuron row carrying an exact tag, or undefined. Backs findByTag/rememberOnce. */
  private findRowByTag(tag: string): Row | undefined {
    const row = this.stmt(
      `SELECT * FROM neurons
       WHERE EXISTS (SELECT 1 FROM json_each(neurons.tags) WHERE json_each.value = ?)
       ORDER BY created_at DESC LIMIT 1`,
    ).get(tag) as Row | null;
    return row ?? undefined;
  }

  close(): void {
    this.db.close();
  }

  /* ------------------------------------------------------------------ */
  /*  Neuron CRUD                                                        */
  /* ------------------------------------------------------------------ */

  addNeuron(
    type: string,
    content: string,
    metadata: Record<string, unknown> = {},
  ): string {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const metaJson = JSON.stringify(metadata);

    this.stmt(
      "INSERT INTO neurons (id, type, content, metadata, access_count, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
    ).run(id, type, content, metaJson, now, now);

    this.scheduleEmbedding(id, content);

    return id;
  }

  /** Insert a neuron with explicit type/scope/source (used by the Hindsight sync); embeds like remember(). */
  addNeuronRecord(n: {
    type: string;
    scope: string;
    content: string;
    tags: string[];
    source: string;
    confidence: number;
    metadata: Record<string, unknown>;
    createdAt?: string;
  }): string {
    const id = crypto.randomUUID();
    const now = n.createdAt ?? new Date().toISOString();
    this.stmt(
      "INSERT INTO neurons (id, type, content, scope, tags, source, confidence, metadata, access_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
    ).run(id, n.type, n.content, n.scope, JSON.stringify(n.tags), n.source, n.confidence, JSON.stringify(n.metadata), now, now);
    this.scheduleEmbedding(id, n.content);
    return id;
  }

  /** Wait for in-flight embeddings; call before close() or they are written to a closed DB and lost. */
  async flushEmbeddings(): Promise<void> {
    while (this.pendingEmbeddings.size > 0) await Promise.all([...this.pendingEmbeddings]);
  }

  /**
   * Embed every neuron that has no stored embedding yet and return the ids
   * that were filled. A write-time embedding failure (rate limit, provider
   * outage) leaves the neuron unreachable by vector search; this is the
   * backfill that repairs those neurons. FTS recall is unaffected.
   *
   * A failed row is logged and skipped rather than thrown: this pass is the
   * repair job, so one transient provider failure must not abandon the neurons
   * behind it. They keep their missing embedding and are retried next pass.
   *
   * This runs unattended, long after the memory was written, so each row goes
   * through `embeddingEgressDecision` before its content leaves the process:
   * a locked scope (column or legacy metadata marker) or an explicit
   * confidentiality flag keeps the neuron off the provider entirely.
   *
   * The scan pages by `(created_at, id)` and reads content only for rows that
   * are eligible, so an ineligible row neither starves a later eligible one
   * nor has its content loaded to decide.
   */
  async backfillEmbeddings(limit = 100): Promise<string[]> {
    if (!this.embeddingsAvailable) return [];
    const batchSize = 100;
    const filled: string[] = [];
    let cursor: { createdAt: string; id: string } | null = null;

    while (filled.length < limit) {
      const pending = this.stmt(
        `SELECT n.id AS id, n.created_at AS created_at, n.scope AS scope, n.type AS type, n.metadata AS metadata
         FROM neurons n
         LEFT JOIN embeddings e ON e.neuron_id = n.id AND e.model = ?
         WHERE e.neuron_id IS NULL
           AND (? IS NULL OR n.created_at > ? OR (n.created_at = ? AND n.id > ?))
         ORDER BY n.created_at ASC, n.id ASC
         LIMIT ?`,
      ).all(
        EMBEDDING_MODEL,
        cursor?.createdAt ?? null,
        cursor?.createdAt ?? null,
        cursor?.createdAt ?? null,
        cursor?.id ?? null,
        batchSize,
      ) as Array<{
        id: string;
        created_at: string;
        scope: string | null;
        type: string | null;
        metadata: string | null;
      }>;
      if (pending.length === 0) break;
      cursor = { createdAt: pending[pending.length - 1].created_at, id: pending[pending.length - 1].id };

      for (const row of pending) {
        if (filled.length >= limit) break;
        const decision = embeddingEgressDecision({
          scope: row.scope,
          type: row.type,
          metadata: row.metadata,
        });
        if (!decision.eligible) continue;
        // Content is read only for a row that may leave the process.
        const content = this.stmt("SELECT content FROM neurons WHERE id = ?").get(row.id) as
          | { content: string }
          | undefined;
        if (!content) continue;
        // One failed row (rate limit, provider outage) must not abandon the
        // rest of the pass: log it and move on. The neuron keeps no embedding,
        // so the next pass picks it up again.
        try {
          await this.storeEmbedding(row.id, content.content);
        } catch (err) {
          console.error(`[anima-entity-store] embedding backfill failed for neuron ${row.id}:`, err);
          continue;
        }
        // storeEmbedding reports success by leaving a row in `embeddings`.
        if (this.getEmbedding(row.id) !== null) filled.push(row.id);
      }
    }
    return filled;
  }

  /** Start an embedding for a neuron and track it so `flushEmbeddings()` can await it. */
  private scheduleEmbedding(neuronId: string, text: string): void {
    if (!this.embeddingsAvailable) return;
    if (this.neuronHeld(neuronId)) return;
    const pending: Promise<void> = this.storeEmbedding(neuronId, text)
      .catch((err) => {
        console.error(`[anima-entity-store] embedding failed for neuron ${neuronId}:`, err);
      })
      .finally(() => this.pendingEmbeddings.delete(pending));
    this.pendingEmbeddings.add(pending);
  }

  /** Run fn in one SQLite transaction: any throw rolls back every write made inside. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /** Map of source -> neuron id for every neuron whose source starts with the prefix. */
  sourceIndex(prefix: string): Map<string, string> {
    const rows = this.stmt("SELECT id, source FROM neurons WHERE source LIKE ? ESCAPE '\\'").all(
      `${prefix.replace(/[\\%_]/g, "\\$&")}%`,
    ) as Array<{ id: string; source: string }>;
    return new Map(rows.map((r) => [r.source, r.id]));
  }

  getNeuron(id: string): Neuron | null {
    const row = this.stmt("SELECT * FROM neurons WHERE id = ?").get(id) as Row | undefined;
    return row ? this.mapNeuron(row) : null;
  }

  updateNeuron(
    id: string,
    content?: string,
    metadata?: Record<string, unknown>,
    confidence?: number,
  ): void {
    // The row as stored, raw `metadata` included. `getNeuron` parses that blob and turns an
    // unreadable one into `{}`, which would erase the conservative hold an unclassified
    // legacy row carries — so the hold is decided and the blob preserved from this read.
    const stored = this.stmt("SELECT content, scope, type, metadata FROM neurons WHERE id = ?").get(id) as
      | { content: string; scope: string | null; type: string; metadata: string }
      | undefined;
    if (!stored) return;
    const heldBeforeWrite = isHeldScope(stored);

    const now = new Date().toISOString();
    const newContent = content ?? stored.content;
    const readable = parseMetaOrNull(stored.metadata);
    // The blob as stored, merged with the caller's metadata. Two things a caller may not do
    // through this API:
    //  - clear a stored locked marker: `metadata.scope = "private"` survives an update that
    //    passes `{ scope: "fact" }`, so the row stays held for later egress and retention runs;
    //  - normalize an unreadable blob into `{}`: it is kept byte-for-byte, so the row stays
    //    unclassified (held) rather than becoming the `fact` its `type` names. Caller metadata
    //    is dropped in that case — the row has to be classified before it can be described.
    const newMeta = readable ? JSON.stringify(mergeMetaPreservingLocks(readable, metadata)) : stored.metadata;
    // The markers the row carries *after* this write: the columns the update keeps and the
    // metadata blob it is about to store. A row that is ordinary now but is being marked
    // private/heartwood by this very update is held too, and an existing hold is never
    // cleared by rewriting the blob.
    const heldAfterWrite = isHeldScope({
      scope: stored.scope,
      type: stored.type,
      metadata: newMeta,
    });

    this.stmt(
      "UPDATE neurons SET content = ?, metadata = ?, updated_at = ?, confidence = COALESCE(?, confidence) WHERE id = ?",
    ).run(newContent, newMeta, now, confidence ?? null, id);

    if (content && !heldBeforeWrite && !heldAfterWrite) {
      this.scheduleEmbedding(id, content);
    }
  }

  deleteNeuron(id: string): void {
    this.stmt("DELETE FROM neurons WHERE id = ?").run(id);
  }

  listNeurons(type?: string, limit = 100, offset = 0): Neuron[] {
    let sql: string;
    let params: unknown[];

    if (type) {
      sql = "SELECT * FROM neurons WHERE type = ? ORDER BY created_at DESC LIMIT ? OFFSET ?";
      params = [type, limit, offset];
    } else {
      sql = "SELECT * FROM neurons ORDER BY created_at DESC LIMIT ? OFFSET ?";
      params = [limit, offset];
    }

    const rows = this.stmt(sql).all(...params) as Row[];
    return rows.map((r) => this.mapNeuron(r));
  }

  incrementAccess(id: string): void {
    this.stmt(
      "UPDATE neurons SET access_count = access_count + 1, updated_at = ? WHERE id = ?",
    ).run(new Date().toISOString(), id);
  }

  /* ------------------------------------------------------------------ */
  /*  Synapse CRUD                                                       */
  /* ------------------------------------------------------------------ */

  addSynapse(
    sourceId: string,
    targetId: string,
    type: string,
    weight = 1.0,
    metadata: Record<string, unknown> = {},
  ): string {
    const id = crypto.randomUUID();
    const metaJson = JSON.stringify(metadata);

    this.stmt(
      "INSERT INTO synapses (id, source_id, target_id, type, weight, metadata) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(id, sourceId, targetId, type, weight, metaJson);

    return id;
  }

  getSynapses(neuronId: string): Synapse[] {
    const rows = this.stmt(
      "SELECT * FROM synapses WHERE source_id = ? OR target_id = ?",
    ).all(neuronId, neuronId) as Row[];

    return rows.map((r) => this.mapSynapse(r));
  }

  deleteSynapse(id: string): void {
    this.stmt("DELETE FROM synapses WHERE id = ?").run(id);
  }

  /* ------------------------------------------------------------------ */
  /*  Search — RRF hybrid (async for embedding generation)              */
  /* ------------------------------------------------------------------ */

  async search(
    query: string,
    topK = 10,
    filter?: { minConfidence?: number },
  ): Promise<SearchResult[]> {
    // The confidence filter runs on candidates before the topK cut, in both legs.
    // With a filter object and no floor, invalidated (confidence 0) rows are excluded.
    const floor = filter?.minConfidence;
    const exclude = filter !== undefined && floor === undefined;
    const ftsResults = this.ftsSearch(query, topK * 3, floor, exclude);

    // Build FTS rank map (1-based rank)
    const ftsRanks = new Map<string, number>();
    for (let i = 0; i < ftsResults.length; i++) {
      ftsRanks.set(ftsResults[i].id as string, i + 1);
    }

    // Build vector rank map if embeddings available
    const vecRanks = new Map<string, number>();

    if (this.embeddingsAvailable) {
      try {
        const queryEmbedding = await this.generateEmbedding(query);
        const vecResults = this.vectorSearchWithEmbedding(queryEmbedding, topK * 3, floor, exclude);
        for (let i = 0; i < vecResults.length; i++) {
          vecRanks.set(vecResults[i], i + 1);
        }
      } catch {
        // Graceful fallback — FTS only
      }
    }

    // Collect all candidate IDs
    const allIds = new Set([...ftsRanks.keys(), ...vecRanks.keys()]);

    // RRF scoring
    const scored: Array<{ id: string; score: number }> = [];
    for (const id of allIds) {
      let score = 0;
      if (ftsRanks.has(id)) score += 1 / (RRF_K + ftsRanks.get(id)!);
      if (vecRanks.has(id)) score += 1 / (RRF_K + vecRanks.get(id)!);
      scored.push({ id, score });
    }

    scored.sort((a, b) => b.score - a.score);
    const topIds = scored.slice(0, topK);

    return topIds.map(({ id, score }) => {
      const neuron = this.getNeuron(id)!;
      return { neuron, score };
    });
  }

  /* ------------------------------------------------------------------ */
  /*  Embedding generation                                               */
  /* ------------------------------------------------------------------ */

  async generateEmbedding(text: string): Promise<number[]> {
    if (!this.embeddingClient) {
      throw new Error("Gemini API key not configured for embeddings");
    }

    const model = this.embeddingClient.getGenerativeModel({ model: EMBEDDING_MODEL });
    const result = await model.embedContent(text);
    return result.embedding.values;
  }

  async generateEmbeddings(texts: string[]): Promise<number[][]> {
    if (!this.embeddingClient) {
      throw new Error("Gemini API key not configured for embeddings");
    }

    const model = this.embeddingClient.getGenerativeModel({ model: EMBEDDING_MODEL });
    const requests = texts.map((t) => ({ content: { role: "user", parts: [{ text: t }] }, taskType: TaskType.RETRIEVAL_DOCUMENT }));
    const result = await model.batchEmbedContents({ requests });
    return result.embeddings.map((e: { values: number[] }) => e.values);
  }

  /** Retrieve a stored embedding for a neuron. */
  getEmbedding(neuronId: string): number[] | null {
    try {
      const row = this.stmt(
        "SELECT embedding FROM embeddings WHERE neuron_id = ? AND model = ?",
      ).get(neuronId, EMBEDDING_MODEL) as Row | undefined;

      if (!row) return null;
      const blob = row.embedding as Buffer;
      const f32 = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
      return Array.from(f32);
    } catch {
      return null;
    }
  }

  /** Check whether embeddings are available (API key configured). */
  get isEmbeddingAvailable(): boolean {
    return this.embeddingsAvailable;
  }

  /* ------------------------------------------------------------------ */
  /*  Phase 3b — Stats / Diagnose / Invalidate / Export / Import         */
  /* ------------------------------------------------------------------ */

  stats(): {
    total_neurons: number;
    total_synapses: number;
    total_embeddings: number;
    db_path: string;
    db_size_bytes: number;
    oldest_entry_at: string | null;
    newest_entry_at: string | null;
  } {
    const total_neurons = (this.stmt("SELECT COUNT(*) as c FROM neurons").get() as { c: number }).c;
    const total_synapses = (this.stmt("SELECT COUNT(*) as c FROM synapses").get() as { c: number }).c;
    const total_embeddings = (this.stmt("SELECT COUNT(*) as c FROM embeddings").get() as { c: number }).c;
    const oldest = (this.stmt("SELECT MIN(created_at) as v FROM neurons").get() as { v: string | null }).v;
    const newest = (this.stmt("SELECT MAX(created_at) as v FROM neurons").get() as { v: string | null }).v;
    let db_size_bytes = 0;
    try {
      const { statSync } = require("node:fs");
      db_size_bytes = statSync(this.dbPath).size;
    } catch { /* ok */ }
    return { total_neurons, total_synapses, total_embeddings, db_path: this.dbPath, db_size_bytes, oldest_entry_at: oldest, newest_entry_at: newest };
  }

  diagnose(): {
    total_entries: number;
    by_scope: Record<string, number>;
    low_confidence_count: number;
    stale_count: number;
    db_size_bytes: number;
  } {
    const total_entries = (this.stmt("SELECT COUNT(*) as c FROM neurons").get() as { c: number }).c;
    const rows = this.stmt("SELECT scope, type, metadata FROM neurons").all() as Array<{
      scope: string | null;
      type: string;
      metadata: string | null;
    }>;
    const by_scope: Record<string, number> = {};
    for (const row of rows) {
      const scope = effectiveScope(markers(row));
      by_scope[scope] = (by_scope[scope] ?? 0) + 1;
    }
    const low_confidence_count = (this.stmt("SELECT COUNT(*) as c FROM neurons WHERE confidence < 0.4").get() as { c: number }).c;
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const stale_count = (this.stmt("SELECT COUNT(*) as c FROM neurons WHERE updated_at < ?").get(thirtyDaysAgo) as { c: number }).c;
    let db_size_bytes = 0;
    try {
      const { statSync } = require("node:fs");
      db_size_bytes = statSync(this.dbPath).size;
    } catch { /* ok */ }
    return { total_entries, by_scope, low_confidence_count, stale_count, db_size_bytes };
  }

  /**
   * Every neuron not updated since `cutoffIso`, with the scope markers a
   * confidentiality decision needs. Used by both the preview and the purge, so
   * the two cannot drift apart.
   */
  private staleNeuronRows(cutoffIso: string): Array<Row & { id: string }> {
    return this.stmt("SELECT id, scope, type, metadata FROM neurons WHERE updated_at < ?").all(
      cutoffIso,
    ) as Array<Row & { id: string }>;
  }

  /** The stale neurons a purge would remove: confidential rows are never expired. */
  private purgeableNeuronIds(cutoffIso: string, exemptScopes: readonly string[]): string[] {
    return this.staleNeuronRows(cutoffIso)
      .filter((row) => !isHeldScope(markers(row), exemptScopes))
      .map((row) => row.id);
  }

  /** How many neurons `purgeStaleNeurons` would remove, without removing them. */
  countStaleNeurons(cutoffIso: string, exemptScopes: readonly string[] = []): number {
    return this.purgeableNeuronIds(cutoffIso, exemptScopes).length;
  }

  /**
   * Expire neurons not updated since `cutoffIso`, except those held by a
   * confidentiality marker. Synapses and embeddings go with them: both cascade
   * from `neurons` through a foreign key, so one delete keeps the graph
   * consistent.
   */
  purgeStaleNeurons(cutoffIso: string, exemptScopes: readonly string[] = []): number {
    const ids = this.purgeableNeuronIds(cutoffIso, exemptScopes);
    for (const chunk of chunkIds(ids)) {
      this.db.run(`DELETE FROM neurons WHERE id IN (${chunk.map(() => "?").join(", ")})`, chunk);
    }
    return ids.length;
  }

  /**
   * The embeddings stored for neurons that must be held — rows written before
   * the policy existed, or by a caller that bypassed it. This is why the sweep
   * exists rather than trusting write-time checks.
   */
  private disallowedEmbeddingRows(disallowedScopes: readonly string[]): Array<Row & { neuron_id: string }> {
    // A memory database written before embeddings existed has no table to sweep.
    if (!this.hasTable("embeddings")) return [];
    const rows = this.stmt(
      `SELECT e.neuron_id AS neuron_id, n.scope AS scope, n.type AS type, n.metadata AS metadata
         FROM embeddings e JOIN neurons n ON n.id = e.neuron_id`,
    ).all() as Array<Row & { neuron_id: string }>;
    return rows.filter((row) => isHeldScope(markers(row), disallowedScopes));
  }

  /** Whether this database has `name`; a read-only preview must not create it to find out. */
  private hasTable(name: string): boolean {
    return this.db
      .query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== null;
  }

  /** How many stored embeddings `purgeDisallowedEmbeddings` would remove, without removing them. */
  countDisallowedEmbeddings(disallowedScopes: readonly string[]): number {
    return this.disallowedEmbeddingRows(disallowedScopes).length;
  }

  /** Drop embeddings already stored for neurons that must be held. */
  purgeDisallowedEmbeddings(disallowedScopes: readonly string[]): number {
    if (disallowedScopes.length === 0) return 0;
    const ids = [...new Set(this.disallowedEmbeddingRows(disallowedScopes).map((row) => row.neuron_id))];
    let removed = 0;
    for (const chunk of chunkIds(ids)) {
      removed += this.db.run(
        `DELETE FROM embeddings WHERE neuron_id IN (${chunk.map(() => "?").join(", ")})`,
        chunk,
      ).changes;
    }
    return removed;
  }

  invalidateBySource(source: string): number {
    const result = this.db.run("UPDATE neurons SET confidence = 0, updated_at = ? WHERE source = ?", [new Date().toISOString(), source]);
    return result.changes;
  }

  dryRunInvalidateBySource(source: string): string[] {
    const rows = this.stmt("SELECT id FROM neurons WHERE source = ?").all(source) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  exportAll(scopes?: string[]): { neurons: unknown[]; synapses: unknown[] } {
    let neurons: unknown[];
    if (scopes && scopes.length > 0) {
      // Filter on the resolved scope, not one column: a legacy row can keep its
      // privacy marker in `metadata.scope` while `type` says "fact".
      neurons = (this.stmt("SELECT * FROM neurons").all() as Row[])
        .filter((row) => scopes.includes(effectiveScope(markers(row))));
    } else {
      neurons = this.stmt("SELECT * FROM neurons").all();
    }
    const synapses = this.stmt("SELECT * FROM synapses").all();
    return { neurons, synapses };
  }

  /**
   * Restore a full snapshot, edges included, into a store that holds nothing.
   * It writes every record as given, locked scopes too, so it is not reachable
   * from a tool call: only `privilegedImport` (src/memory/privileged-snapshot.ts)
   * calls it. Applied in one transaction, so a failure leaves the store empty.
   */
  restoreSnapshotIntoEmpty(neurons: unknown[], synapses: unknown[]): { imported: number; edges: number } {
    const counts = this.stats();
    if (counts.total_neurons !== 0 || counts.total_synapses !== 0) {
      throw new Error("privileged import requires an empty store");
    }
    const now = new Date().toISOString();
    const apply = this.db.transaction(() => {
      for (const n of neurons as Array<Record<string, unknown>>) {
        this.db.run(
          "INSERT INTO neurons (id, type, content, metadata, access_count, created_at, updated_at, scope, tags, source, confidence, parent_ids, constraints) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [n.id, n.type ?? "fact", n.content, n.metadata ?? "{}", n.access_count ?? 0, n.created_at ?? now, n.updated_at ?? now, n.scope ?? null, n.tags ?? "[]", n.source ?? null, n.confidence ?? 0.5, n.parent_ids ?? "[]", n.constraints ?? "[]"] as SQLQueryBindings[],
        );
      }
      for (const e of synapses as Array<Record<string, unknown>>) {
        this.db.run(
          "INSERT INTO synapses (id, source_id, target_id, type, weight, metadata) VALUES (?, ?, ?, ?, ?, ?)",
          [e.id, e.source_id, e.target_id, e.type, e.weight ?? 1.0, e.metadata ?? "{}"] as SQLQueryBindings[],
        );
      }
    });
    apply();
    return { imported: neurons.length, edges: synapses.length };
  }

  listAll(scope?: string, limit = 20, offset = 0): unknown[] {
    const columns =
      "id, type, content, metadata, access_count, created_at, updated_at, scope, tags, source, confidence, parent_ids, constraints";
    // Same resolver as exportAll and recall, so the same row is classified the same way
    // in every read path: `metadata.scope`, then `scope`, then `type`, a locked marker first.
    if (scope) {
      return (this.stmt(`SELECT ${columns} FROM neurons ORDER BY created_at DESC`).all() as Row[])
        .filter((row) => effectiveScope(markers(row)) === scope)
        .slice(offset, offset + limit);
    }
    return this.stmt(`SELECT ${columns} FROM neurons ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(limit, offset);
  }

  /**
   * Restore a dump into this graph.
   *
   * Neurons are written first, then edges, because an edge can only land once
   * both endpoints exist here. Edges are matched on the natural key
   * `(source_id, target_id, type)` rather than on their dump id: the id is a
   * row identifier, the key is the edge. A row whose key is already present is
   * left untouched — counting it as `skipped` when the payload is identical and
   * reporting it under `synapses.conflicts` when it is not, never overwriting
   * an existing edge with a divergent one (#1003).
   *
   * There is deliberately no UNIQUE index behind this. Live databases may
   * already hold duplicate natural keys from before this fix, and adding one
   * would make `initialize()` fail on their existing rows instead of surfacing
   * them — so the natural key is enforced here, where a duplicate is a reported
   * outcome rather than a startup crash.
   */
  importAll(
    neurons: unknown[],
    edges: unknown[],
    merge: boolean,
  ): { imported: number; skipped: number; errors: string[]; synapses: SynapseImportReport } {
    let imported = 0;
    let skipped = 0;
    const errors: string[] = [];
    for (const n of neurons as Array<Record<string, unknown>>) {
      try {
        const exists = this.stmt("SELECT id FROM neurons WHERE id = ?").get(n.id as string);
        if (exists && merge) { skipped++; continue; }
        this.db.run(
          "INSERT INTO neurons (id, type, content, metadata, access_count, created_at, updated_at, scope, tags, source, confidence, parent_ids, constraints) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET " +
            "type=excluded.type, content=excluded.content, metadata=excluded.metadata, access_count=excluded.access_count, created_at=excluded.created_at, updated_at=excluded.updated_at, scope=excluded.scope, tags=excluded.tags, source=excluded.source, confidence=excluded.confidence, parent_ids=excluded.parent_ids, constraints=excluded.constraints",
          [n.id, n.type ?? "fact", n.content, n.metadata ?? "{}", n.access_count ?? 0, n.created_at ?? new Date().toISOString(), n.updated_at ?? new Date().toISOString(), n.scope ?? null, n.tags ?? "[]", n.source ?? null, n.confidence ?? 0.5, n.parent_ids ?? "[]", n.constraints ?? "[]"] as SQLQueryBindings[],
        );
        imported++;
      } catch (e) {
        errors.push(String(e));
      }
    }
    return { imported, skipped, errors, synapses: this.importSynapses(edges, errors) };
  }

  /**
   * Write the edge half of a dump, collecting per-edge failures.
   *
   * A single bad edge must not abort the restore: the neurons are already
   * written by the time this runs, so throwing here would leave a half-applied
   * graph with no report of what landed (#1003). Every rejected edge gets a
   * reason in `errors`.
   *
   * "Present here" is the right test for an endpoint in *this* backend because
   * its neuron ids are `crypto.randomUUID()`: a uuid carried by a dump names the
   * same logical record in every store, so a row already sitting on it is that
   * record, not a lookalike, and binding the edge to it is correct. The
   * dedicated store cannot say that — its ids are per-database integers — which
   * is why it resolves endpoints through its own id map instead.
   */
  private importSynapses(edges: unknown[], errors: string[]): SynapseImportReport {
    const report = emptySynapseReport();
    const present = (id: string): boolean =>
      this.stmt("SELECT 1 FROM neurons WHERE id = ?").get(id) !== null;
    const existing = (edge: IncomingSynapse): { id: string; weight: number; metadata: string } | null =>
      this.stmt("SELECT id, weight, metadata FROM synapses WHERE source_id = ? AND target_id = ? AND type = ?")
        .get(edge.sourceId, edge.targetId, edge.type) as { id: string; weight: number; metadata: string } | null;

    for (const raw of edges) {
      const parsed = readSynapseRow(raw);
      if (!parsed.ok) {
        errors.push(`synapse rejected: ${parsed.reason}`);
        continue;
      }
      const edge = parsed.value;
      try {
        // Never bind an edge to an endpoint that is not here. Reporting the
        // missing side is what makes a partial restore visible.
        const missing = [
          present(edge.sourceId) ? "" : `source ${edge.sourceId}`,
          present(edge.targetId) ? "" : `target ${edge.targetId}`,
        ].filter(Boolean);
        if (missing.length > 0) {
          errors.push(`synapse rejected: missing endpoint (${missing.join(" and ")})`);
          continue;
        }

        const held = existing(edge);
        if (held) {
          if (sameSynapsePayload(held, edge)) {
            report.skipped++;
          } else {
            // Same key, different payload. Overwriting would silently rewrite a
            // relationship the target already relies on, so this is a conflict
            // the caller has to resolve.
            report.conflicts.push({
              sourceId: edge.sourceId,
              targetId: edge.targetId,
              type: edge.type,
              reason: `existing edge ${held.id} has weight ${held.weight} and different metadata`,
            });
          }
          continue;
        }

        // Keep the dump's id when it is free, so a later diff can still name the
        // same edge; fall back to a fresh one when the id is taken by a
        // different row.
        const id = edge.id && !this.synapseIdTaken(edge.id) ? edge.id : crypto.randomUUID();
        this.stmt(
          "INSERT INTO synapses (id, source_id, target_id, type, weight, metadata) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(id, edge.sourceId, edge.targetId, edge.type, edge.weight, edge.metadata as SQLQueryBindings);
        report.imported++;
      } catch (e) {
        errors.push(String(e));
      }
    }
    return report;
  }

  private synapseIdTaken(id: string): boolean {
    return this.stmt("SELECT 1 FROM synapses WHERE id = ?").get(id) !== null;
  }

  /* ------------------------------------------------------------------ */
  /*  Phase 3b — Scratchpad                                              */
  /* ------------------------------------------------------------------ */

  scratchpadSet(key: string, value: string): void {
    this.db.run("INSERT OR REPLACE INTO scratchpad (key, value, updated_at) VALUES (?, ?, ?)", [key, value, new Date().toISOString()]);
  }

  scratchpadGet(key: string): { key: string; value: string | null; updated_at: string | null } {
    const row = this.stmt("SELECT key, value, updated_at FROM scratchpad WHERE key = ?").get(key) as { key: string; value: string; updated_at: string } | undefined;
    return row ? { key: row.key, value: row.value, updated_at: row.updated_at } : { key, value: null, updated_at: null };
  }

  scratchpadDelete(key?: string): number {
    if (key) {
      const result = this.db.run("DELETE FROM scratchpad WHERE key = ?", [key]);
      return result.changes;
    }
    const result = this.db.run("DELETE FROM scratchpad");
    return result.changes;
  }

  /* ------------------------------------------------------------------ */
  /*  Internal — FTS search                                              */
  /* ------------------------------------------------------------------ */

  private confidenceSql(floor: number | undefined, exclude: boolean): { sql: string; params: number[] } {
    if (floor !== undefined) return { sql: " AND n.confidence >= ?", params: [floor] };
    if (exclude) return { sql: " AND n.confidence > 0", params: [] };
    return { sql: "", params: [] };
  }

  private ftsSearch(query: string, limit: number, floor?: number, exclude = false): Row[] {
    const conf = this.confidenceSql(floor, exclude);
    const safe = query.replace(/["'*+^:~()-]/g, " ").trim();
    if (!safe) return [];

    try {
      return this.stmt(
        `SELECT n.* FROM neurons n
         JOIN neurons_fts f ON n.rowid = f.rowid
         WHERE neurons_fts MATCH ?${conf.sql}
         ORDER BY rank
         LIMIT ?`,
      ).all(safe, ...conf.params, limit) as Row[];
    } catch {
      return [];
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Internal — Vector search with precomputed query embedding          */
  /* ------------------------------------------------------------------ */

  private vectorSearchWithEmbedding(queryEmbedding: number[], limit: number, floor?: number, exclude = false): string[] {
    const conf = this.confidenceSql(floor, exclude);
    const rows = this.stmt(
      `SELECT e.neuron_id AS neuron_id, e.embedding AS embedding FROM embeddings e
       JOIN neurons n ON n.id = e.neuron_id WHERE e.model = ?${conf.sql}`,
    ).all(EMBEDDING_MODEL, ...conf.params) as Row[];

    if (rows.length === 0) return [];

    const scored: Array<{ id: string; score: number }> = [];

    for (const row of rows) {
      const blob = row.embedding as Buffer;
      const stored = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
      const sim = cosineSimilarity(queryEmbedding, Array.from(stored));
      scored.push({ id: row.neuron_id as string, score: sim });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.id);
  }

  /* ------------------------------------------------------------------ */
  /*  Internal — Embedding storage                                       */
  /* ------------------------------------------------------------------ */

  /**
   * Embed `text` and store it. Throws on a provider or write failure so the
   * caller decides: `scheduleEmbedding` logs and drops it (a later backfill
   * repairs the neuron), `backfillEmbeddings` logs and continues the pass.
   */
  private async storeEmbedding(neuronId: string, text: string): Promise<void> {
    const values = await this.generateEmbedding(text);
    const f32 = new Float32Array(values);
    const buf = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);

    this.stmt(
      "INSERT OR REPLACE INTO embeddings (neuron_id, embedding, model) VALUES (?, ?, ?)",
    ).run(neuronId, buf, EMBEDDING_MODEL);
  }

  /* ------------------------------------------------------------------ */
  /*  Internal — Prepared statement cache                                */
  /* ------------------------------------------------------------------ */

  private stmt(sql: string): Statement {
    let s = this.stmtCache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmtCache.set(sql, s);
    }
    return s;
  }

  /* ------------------------------------------------------------------ */
  /*  Internal — Row mapping                                             */
  /* ------------------------------------------------------------------ */

  /** Map a database row to AgentMemoryEntry for the memory contract. */
  private toAgentMemoryEntry(row: Row): AgentMemoryEntry {
    const meta = parseMeta(row.metadata as string | undefined);
    let tags: string[] = [];
    if (row.tags) {
      try { tags = JSON.parse(row.tags as string); } catch { tags = []; }
    } else if (meta._tags) {
      tags = meta._tags as string[];
    }
    let parentIds: string[] | undefined;
    if (row.parent_ids) {
      try { parentIds = JSON.parse(row.parent_ids as string); } catch { parentIds = undefined; }
    }
    let constraints: string[] | undefined;
    if (row.constraints) {
      try { constraints = JSON.parse(row.constraints as string); } catch { constraints = undefined; }
    }
    return {
      id: row.id as string,
      content: row.content as string,
      scope: effectiveScope(markers(row), "fact") as MemoryScope,
      tags,
      confidence: (row.confidence as number) ?? 0.5,
      source: (row.source || (meta._source as string) || "unknown") as string,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string | undefined,
      metadata: meta,
      parentIds,
      constraints,
    };
  }

  /**
   * Whether a stored row must be held: any of its scope markers is locked, or its
   * metadata cannot be classified. Checked before an update re-embeds content, so a
   * legacy row whose privacy lives in `metadata.scope` is not disclosed.
   */
  private neuronHeld(id: string): boolean {
    const row = this.stmt("SELECT scope, type, metadata FROM neurons WHERE id = ?").get(id) as
      | { scope: string | null; type: string; metadata: string }
      | undefined;
    return row ? isHeldScope(row) : true;
  }

  private mapNeuron(row: Row): Neuron {
    return {
      id: row.id as string,
      // Same resolution as `toAgentMemoryEntry`: the column, then the legacy
      // `type`, then "fact". A guard reading this must never see `undefined`.
      scope: (row.scope || row.type || "fact") as MemoryScope,
      type: row.type as string,
      content: row.content as string,
      metadata: parseMeta(row.metadata as string | undefined),
      accessCount: row.access_count as number,
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }

  private mapSynapse(row: Row): Synapse {
    return {
      id: row.id as string,
      sourceId: row.source_id as string,
      targetId: row.target_id as string,
      type: row.type as string,
      weight: row.weight as number,
      metadata: JSON.parse((row.metadata as string) || "{}"),
    };
  }
}

/* ------------------------------------------------------------------ */
/*  Utility                                                            */
/* ------------------------------------------------------------------ */

type Row = Record<string, unknown>;

/** View a raw row as the scope markers the embedding policy reads. */
function markers(row: Row): StoredScopeMarkers {
  return row as unknown as StoredScopeMarkers;
}

/** SQLite caps bound parameters per statement; a big sweep is deleted in batches. */
const DELETE_BATCH_SIZE = 500;

function chunkIds(ids: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += DELETE_BATCH_SIZE) chunks.push(ids.slice(i, i + DELETE_BATCH_SIZE));
  return chunks;
}

/** The metadata keys that carry a scope marker, in resolution order. */
const SCOPE_META_KEYS = ["scope", "_scope"] as const;

/**
 * Merge caller metadata over a readable stored blob, keeping any locked marker the row
 * already carries. A lock is not the caller's to clear: an update may tighten a scope, never
 * loosen one, so `updateNeuron` cannot be used to walk a private row into an ordinary one.
 */
function mergeMetaPreservingLocks(
  stored: Record<string, unknown>,
  update: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...stored };
  if (!update) return merged;
  for (const [key, value] of Object.entries(update)) {
    if ((CONFIDENTIAL_METADATA_FLAGS as readonly string[]).includes(key) && stored[key] === true) {
      continue;
    }
    const isScopeKey = (SCOPE_META_KEYS as readonly string[]).includes(key);
    const storedMarker = stored[key];
    if (isScopeKey && storedMarker !== undefined && storedMarker !== null) {
      // A locked marker stays. A marker that is not a plain string is what makes the row
      // unclassifiable — held — so it stays too, rather than being normalized by an update.
      const locked = typeof storedMarker === "string" && NO_EGRESS_SCOPES.includes(storedMarker);
      if (locked || typeof storedMarker !== "string") continue;
    }
    merged[key] = value;
  }
  return merged;
}

function parseMeta(raw: string | undefined): Record<string, unknown> {
  return parseMetaOrNull(raw) ?? {};
}

/** The parsed object, or null when the blob is absent or not a JSON object. */
function parseMetaOrNull(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}
