// ---------------------------------------------------------------------------
// DedicatedEpisodicStore — an agent's single episodic backend
// ---------------------------------------------------------------------------
// One SQLite database per agent holds that agent's episodic memory. Every ANIMA
// path that writes or reads episodic memory for the agent goes through this
// store, and an external coding-agent harness may read the same file.
//
// There is no second store: a failed write is reported as MemoryWriteError, and
// recall/bootstrap never fall back to another database. When the backend has no
// embeddings table, recall is keyword-only and says so.
// ---------------------------------------------------------------------------

import { Database } from "bun:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type {
  AgentMemoryEntry,
  AgentMemoryStore,
  MemoryScope,
  RecallOptions,
  BootstrapOptions,
  RecentFilterOptions,
} from "./contract";
import { MemoryWriteError } from "./errors";
import {
  type SynapseImportReport,
  emptySynapseReport,
  readSynapseRow,
  sameSynapsePayload,
} from "./synapse-row";

// ── Backend row types ────────────────────────────────────────────────────────

interface MemoryRow {
  id: number;
  memory_type: string;
  content: string;
  confidence: number;
  tags: string | null;
  source: string | null;
  created_at: string;
  updated_at: string;
  is_active: number;
  abstraction_level: string | null;
  /** Exact scope name written by the caller; null on rows written before it. */
  scope: string | null;
  /** JSON string array of parent memory ids; null on rows written before it. */
  parent_ids: string | null;
}

export interface DedicatedEpisodicStoreOptions {
  /** Path to the dedicated backend database. */
  dbPath: string;
  /** Row owner recorded on read; also the default entry source. */
  agentName: string;
}

/** Hindsight sources identify individual synced facts; generic sources do not. */
export function isHindsightSourceKey(source: string): boolean {
  return source.startsWith("hindsight:") || source.startsWith("hindsight-v2:");
}

/** Whether two supported source spellings can resolve to the same synced fact. */
export function hindsightSourceKeysOverlap(left: string, right: string): boolean {
  if (left === right) return true;
  const versioned = (source: string): [string, string] | undefined => {
    const prefix = "hindsight-v2:";
    if (!source.startsWith(prefix)) return undefined;
    try {
      const value: unknown = JSON.parse(source.slice(prefix.length));
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string") {
        return [value[0], value[1]];
      }
    } catch { /* Invalid keys cannot be decoded into an identity. */ }
    return undefined;
  };
  const a = versioned(left);
  const b = versioned(right);
  if (a && b) return a[0] === b[0] && a[1] === b[1];
  const pair = a ?? b;
  if (pair) {
    const legacy = a ? right : left;
    return legacy === `hindsight:${pair[0]}:${pair[1]}` ||
      (!pair[1].includes(":") && legacy === `hindsight:${pair[1]}`);
  }
  const prefix = "hindsight:";
  if (!left.startsWith(prefix) || !right.startsWith(prefix)) return false;
  const l = left.slice(prefix.length);
  const r = right.slice(prefix.length);
  // An unqualified legacy key is visible in every bank. Two qualified keys
  // from different banks, however, can identify different facts.
  return (!!l && !l.includes(":") && r.endsWith(`:${l}`)) ||
    (!!r && !r.includes(":") && l.endsWith(`:${r}`));
}

/** `~` expansion for operator-supplied paths. */
export function expandHomePath(path: string): string {
  return path === "~" || path.startsWith("~/")
    ? `${homedir()}${path.slice(1)}`
    : path;
}

/**
 * DedicatedEpisodicStore — the agent's only episodic store.
 *
 * Implements AgentMemoryStore against the dedicated backend schema
 * (`memories` rows). Recall is keyword (LIKE) based, so `recallMode` always
 * reports `"keyword-only"`: an embeddings table alone does not make a recall
 * semantic, and callers must never assume embeddings are used.
 */
export class DedicatedEpisodicStore implements AgentMemoryStore {
  private db: Database;
  private readonly agentName: string;
  private readonly dbPath: string;

  constructor(options: DedicatedEpisodicStoreOptions) {
    if (!options.dbPath) {
      throw new MemoryWriteError("dedicated store requires a database path");
    }
    this.dbPath = expandHomePath(options.dbPath);
    this.agentName = options.agentName;
    // The backend may live in a directory the operator has not created yet.
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new Database(this.dbPath);
    // The backend is shared with an external harness, so a concurrent writer
    // must wait for the lock instead of surfacing SQLITE_BUSY to the caller.
    this.db.exec("PRAGMA busy_timeout=5000");
    this.db.exec("PRAGMA journal_mode=WAL");
    this.ensureSchema();
  }

  /** Create the backend tables when the database is new. */
  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_type TEXT NOT NULL,
        content TEXT NOT NULL,
        confidence REAL NOT NULL,
        tags TEXT,
        source TEXT,
        abstraction_level TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        deactivated_at TEXT
      )
    `);
    const columns = this.db
      .prepare("SELECT name FROM pragma_table_info('memories')")
      .all() as Array<{ name: string }>;
    // Older backend databases predate the source column; add it in place.
    if (!columns.some((column) => column.name === "source")) {
      this.db.exec("ALTER TABLE memories ADD COLUMN source TEXT");
    }
    // The exact scope name the caller asked for. memory_type keeps the legacy
    // many-to-one mapping for older readers; this column round-trips losslessly.
    if (!columns.some((column) => column.name === "scope")) {
      this.db.exec("ALTER TABLE memories ADD COLUMN scope TEXT");
    }
    // Provenance: the parent memory ids this record was derived from, as a JSON
    // string array (the same representation the native neuron store uses).
    // Rows written before this column existed read back with no parents.
    if (!columns.some((column) => column.name === "parent_ids")) {
      this.db.exec("ALTER TABLE memories ADD COLUMN parent_ids TEXT");
    }
    // The backend may also carry the neuron graph; a migrated memory.db keeps
    // its synapses. Both endpoints are memory ids in this database.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS synapses (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id  INTEGER NOT NULL,
        target_id  INTEGER NOT NULL,
        type       TEXT NOT NULL,
        weight     REAL NOT NULL DEFAULT 1.0,
        metadata   TEXT NOT NULL DEFAULT '{}'
      )
    `);
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_memories_active ON memories(is_active)",
    );
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_synapses_pair ON synapses(source_id, target_id, type)",
    );
    // Scratchpad: short-lived key/value notes an agent keeps beside its memory.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scratchpad (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
  }

  /** True when the backend carries an embeddings table. */
  get hasEmbeddings(): boolean {
    return this.tableExists("embeddings");
  }

  /**
   * Whether recall for this agent is semantic or keyword-only.
   *
   * `recall()` only ever runs keyword (LIKE) search, so the mode reported is
   * keyword-only even when the backend carries an embeddings table: an
   * embeddings table alone does not make recall semantic.
   */
  get recallMode(): "semantic" | "keyword-only" {
    return "keyword-only";
  }

  private tableExists(name: string): boolean {
    const row = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
      .get(name) as { name: string } | null;
    return row !== null;
  }

  // ── AgentMemoryStore implementation ──────────────────────────────────────

  async remember(
    entry: Omit<AgentMemoryEntry, "id" | "createdAt">,
  ): Promise<AgentMemoryEntry> {
    return this.insertEntry(entry);
  }

  /**
   * Atomic idempotent write (#631 review): the tag lookup and the insert run in one immediate
   * transaction, so two writers that both saw the tag missing cannot both persist.
   */
  async rememberOnce(
    tag: string,
    entry: Omit<AgentMemoryEntry, "id" | "createdAt">,
  ): Promise<{ entry: AgentMemoryEntry; wrote: boolean }> {
    return this.db.transaction(() => {
      const existing = this.findRowByTag(tag);
      if (existing) return { entry: this.rowToEntry(existing), wrote: false };
      const tags = entry.tags?.includes(tag) ? entry.tags : [...(entry.tags ?? []), tag];
      return { entry: this.insertEntry({ ...entry, tags }), wrote: true };
    }).immediate();
  }

  private insertEntry(entry: Omit<AgentMemoryEntry, "id" | "createdAt">): AgentMemoryEntry {
    const now = new Date().toISOString();
    const confidence = entry.confidence ?? 0.8;
    const tagsJson = JSON.stringify(entry.tags ?? []);
    const parentIdsJson = JSON.stringify(entry.parentIds ?? []);

    let id: number;
    try {
      const result = this.db
        .prepare(
          `INSERT INTO memories (memory_type, content, confidence, tags, source, abstraction_level, scope, parent_ids, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'direct', ?, ?, ?, ?)`,
        )
        .run(
          scopeToMemoryType(entry.scope),
          entry.content,
          confidence,
          tagsJson,
          entry.source ?? this.agentName,
          entry.scope,
          parentIdsJson,
          now,
          now,
        );
      id = Number(result.lastInsertRowid);
    } catch (err) {
      // A failed dedicated write is reported; it is never redirected elsewhere.
      throw new MemoryWriteError(
        `dedicated store write failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    return {
      id: String(id),
      content: entry.content,
      scope: entry.scope,
      tags: entry.tags ?? [],
      confidence,
      source: entry.source ?? this.agentName,
      createdAt: now,
      ...(entry.parentIds !== undefined ? { parentIds: entry.parentIds } : {}),
    };
  }

  async recall(
    query: string,
    options?: RecallOptions,
  ): Promise<AgentMemoryEntry[]> {
    if (!query || query.trim().length === 0) return [];
    const topK = options?.topK ?? 10;
    // Scope, confidence and paging are applied by the query itself: filtering
    // after an over-fetch would return short pages, and an offset past that
    // over-fetch would return nothing at all.
    return this.keywordSearch(query, {
      scopes: options?.scopes,
      minConfidence: options?.minConfidence,
      limit: topK,
      offset: options?.offset ?? 0,
    }).map((row) => this.rowToEntry(row));
  }

  async bootstrap(options?: BootstrapOptions): Promise<AgentMemoryEntry[]> {
    const maxEntries = options?.maxEntries ?? 10;
    const rows = this.db
      .prepare(
        `SELECT * FROM memories WHERE is_active = 1 AND confidence > 0
         ORDER BY confidence DESC, updated_at DESC LIMIT ?`,
      )
      .all(maxEntries) as MemoryRow[];
    return rows.map((row) => this.rowToEntry(row));
  }

  /**
   * Most recent records matching a filter, newest first, limited after the
   * filter. `bootstrap()` ranks the whole store by confidence, so a caller that
   * needs the newest records of one kind cannot filter its result without
   * losing records.
   */
  async recent(options: RecentFilterOptions): Promise<AgentMemoryEntry[]> {
    const where = ["is_active = 1"];
    const params: Array<string | number> = [];
    if (options.scopes && options.scopes.length > 0) {
      const scopeFilter = scopeFilterSql(options.scopes);
      where.push(scopeFilter.sql);
      params.push(...scopeFilter.params);
    }
    if (options.since !== undefined) {
      where.push("created_at >= ?");
      params.push(options.since);
    }
    params.push(options.limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM memories WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...params) as MemoryRow[];
    return rows.map((row) => this.rowToEntry(row));
  }

  async forget(id: string): Promise<void> {
    const numId = Number.parseInt(id, 10);
    if (Number.isNaN(numId)) return;
    this.db
      .prepare("UPDATE memories SET is_active = 0, deactivated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), numId);
  }

  /** Exact tag match — backs idempotent remember(). */
  async findByTag(tag: string): Promise<AgentMemoryEntry | undefined> {
    const row = this.findRowByTag(tag);
    return row ? this.rowToEntry(row) : undefined;
  }

  /** The raw active row carrying an exact tag, or undefined. Backs findByTag/rememberOnce. */
  private findRowByTag(tag: string): MemoryRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE is_active = 1 AND (
           tags = json_array(?)
           OR tags LIKE '[' || ? || ',%'
           OR tags LIKE '%,' || ? || ',%'
           OR tags LIKE '%,' || ? || ']'
         )
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(tag, JSON.stringify(tag), JSON.stringify(tag), JSON.stringify(tag)) as MemoryRow | null;
    return row ?? undefined;
  }

  // ── Tool-surface extras (anima_stats/diagnose/export/import) ─────────────

  stats(): {
    total_neurons: number;
    total_synapses: number;
    total_embeddings: number;
    db_path: string;
    db_size_bytes: number;
    oldest_entry_at: string | null;
    newest_entry_at: string | null;
    recall_mode: "semantic" | "keyword-only";
  } {
    const total = (this.db.prepare("SELECT COUNT(*) as c FROM memories").get() as { c: number }).c;
    const oldest = (this.db.prepare("SELECT MIN(created_at) as v FROM memories").get() as { v: string | null }).v;
    const newest = (this.db.prepare("SELECT MAX(created_at) as v FROM memories").get() as { v: string | null }).v;
    let db_size_bytes = 0;
    try {
      db_size_bytes = statSyncSafe(this.dbPath);
    } catch { /* ok */ }
    return {
      total_neurons: total,
      total_synapses: (this.db.prepare("SELECT COUNT(*) as c FROM synapses").get() as { c: number }).c,
      total_embeddings: 0,
      db_path: this.dbPath,
      db_size_bytes,
      oldest_entry_at: oldest,
      newest_entry_at: newest,
      recall_mode: this.recallMode,
    };
  }

  diagnose(): {
    total_entries: number;
    by_scope: Record<string, number>;
    low_confidence_count: number;
    stale_count: number;
    db_size_bytes: number;
    recall_mode: "semantic" | "keyword-only";
  } {
    const rows = this.db
      .prepare("SELECT memory_type, scope FROM memories")
      .all() as Array<{ memory_type: string; scope: string | null }>;
    const by_scope: Record<string, number> = {};
    for (const row of rows) {
      const scope = row.scope && isMemoryScope(row.scope)
        ? row.scope
        : memoryTypeToScope(row.memory_type);
      by_scope[scope] = (by_scope[scope] ?? 0) + 1;
    }
    const low = (this.db.prepare("SELECT COUNT(*) as c FROM memories WHERE confidence < 0.4").get() as { c: number }).c;
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const stale = (this.db.prepare("SELECT COUNT(*) as c FROM memories WHERE updated_at < ?").get(thirtyDaysAgo) as { c: number }).c;
    let db_size_bytes = 0;
    try {
      db_size_bytes = statSyncSafe(this.dbPath);
    } catch { /* ok */ }
    return {
      total_entries: rows.length,
      by_scope,
      low_confidence_count: low,
      stale_count: stale,
      db_size_bytes,
      recall_mode: this.recallMode,
    };
  }

  exportAll(scopes?: string[]): { neurons: unknown[]; synapses: unknown[] } {
    const rows = this.db.prepare("SELECT * FROM memories WHERE is_active = 1").all() as MemoryRow[];
    const entries = rows.map((row) => this.rowToEntry(row));
    const filtered = scopes && scopes.length > 0
      ? entries.filter((entry) => scopes.includes(entry.scope))
      : entries;
    const synapses = this.db.prepare("SELECT * FROM synapses").all().map((row) => {
      const s = row as { source_id: number; target_id: number; type: string; weight: number; metadata: string };
      return {
        sourceId: String(s.source_id),
        targetId: String(s.target_id),
        type: s.type,
        weight: s.weight,
        metadata: parseJsonObject(s.metadata),
      };
    });
    return { neurons: filtered, synapses };
  }

  /**
   * Restore a dump into this store.
   *
   * Two things make this more than "insert the edges too" (#1003):
   *
   * 1. **Ids have to be preserved where they are free.** This backend assigns
   *    `INTEGER PRIMARY KEY AUTOINCREMENT` ids on insert, so a row restored
   *    without its `id` is renumbered, and every exported edge — which refers to
   *    the *source* ids — would then point at nothing. The dump's id is used
   *    when that id is not already taken here; when it is, the row lands under
   *    a fresh id and the edge endpoints are rewritten through `idMap` rather
   *    than being bound to the unrelated row that occupies the old id.
   * 2. **`INSERT OR IGNORE` is not a restore.** The synapse table has a UNIQUE
   *    `(source_id, target_id, type)` index, so re-importing a row that
   *    conflicts is silently dropped by `insertSynapse`. Here the payload is
   *    compared first: identical is `skipped`, divergent is a reported
   *    conflict, and neither rewrites the target.
   */
  importAll(
    entries: unknown[],
    synapses: unknown[],
    merge: boolean,
  ): { imported: number; skipped: number; errors: string[]; synapses: SynapseImportReport } {
    let imported = 0;
    let skipped = 0;
    const errors: string[] = [];
    /** Dump id (as text) → the id the row actually has in this store. */
    const idMap = new Map<string, number>();

    for (const raw of entries as Array<Record<string, unknown>>) {
      const content = typeof raw.content === "string" ? raw.content : "";
      const dumpId = typeof raw.id === "string" ? raw.id.trim() : typeof raw.id === "number" ? String(raw.id) : "";
      try {
        if (merge && this.contentExists(content)) {
          skipped++;
          // The edge endpoints still have to resolve, so a skipped row is
          // mapped to the row already holding this content.
          const held = dumpId ? this.memoryIdByContent(content) : null;
          if (dumpId && held !== null) idMap.set(dumpId, held);
          continue;
        }
        const requested = dumpId && /^\d+$/.test(dumpId) ? Number.parseInt(dumpId, 10) : null;
        const free = requested !== null && this.memoryIdTaken(requested) === false;
        const insert = this.db.prepare(
          free
            ? `INSERT INTO memories (id, memory_type, content, confidence, tags, source, abstraction_level, scope, parent_ids, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'direct', ?, ?, ?, ?)`
            : `INSERT INTO memories (memory_type, content, confidence, tags, source, abstraction_level, scope, parent_ids, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'direct', ?, ?, ?, ?)`,
        );
        const values: Array<string | number | null> = [
          String(raw.memoryType ?? raw.type ?? scopeToMemoryType(String(raw.scope ?? "fact"))),
          content,
          typeof raw.confidence === "number" ? raw.confidence : 0.5,
          JSON.stringify(Array.isArray(raw.tags) ? raw.tags : []),
          typeof raw.source === "string" && raw.source.length > 0 ? raw.source : this.agentName,
          typeof raw.scope === "string" && isMemoryScope(raw.scope) ? raw.scope : null,
          // Parent ids are carried as given: they name records in the dump, not
          // necessarily rows this store numbers the same way.
          JSON.stringify(Array.isArray(raw.parentIds) ? raw.parentIds : []),
          typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
          typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
        ];
        const result = insert.run(...((free ? [requested, ...values] : values) as never[]));
        const writtenId = Number(result.lastInsertRowid);
        if (dumpId) idMap.set(dumpId, writtenId);
        imported++;
      } catch (err) {
        errors.push(errorMessage(err));
      }
    }
    return { imported, skipped, errors, synapses: this.importSynapses(synapses, idMap, errors) };
  }

  /**
   * Write the edge half of a dump, resolving each endpoint through `idMap`.
   *
   * Resolution is closed over the dump: an endpoint must be a neuron this dump
   * carried, which `idMap` records as dump id → the id the row actually holds
   * here. An id that is merely *present* in this store is not an answer —
   * `exportAll(scopes)` filters the neuron half and leaves the synapse half
   * whole, so a scoped dump carries edges whose endpoints it never named, and
   * this backend's ids are small integers that almost always collide with
   * something. Falling back to "a row with this id exists here" would bind such
   * an edge to an unrelated record and report success (#1003).
   */
  private importSynapses(
    edges: unknown[],
    idMap: Map<string, number>,
    errors: string[],
  ): SynapseImportReport {
    const report = emptySynapseReport();
    const resolve = (id: string): number | null => idMap.get(id) ?? null;
    const existing = (from: number, to: number, type: string) =>
      this.db
        .prepare("SELECT id, weight, metadata FROM synapses WHERE source_id = ? AND target_id = ? AND type = ?")
        .get(from, to, type) as { id: number; weight: number; metadata: string } | null;

    for (const raw of edges) {
      const parsed = readSynapseRow(raw);
      if (!parsed.ok) {
        errors.push(`synapse rejected: ${parsed.reason}`);
        continue;
      }
      const edge = parsed.value;
      try {
        const from = resolve(edge.sourceId);
        const to = resolve(edge.targetId);
        if (from === null || to === null) {
          const missing = [
            from === null ? `source ${edge.sourceId}` : "",
            to === null ? `target ${edge.targetId}` : "",
          ].filter(Boolean).join(" and ");
          errors.push(`synapse rejected: missing endpoint (${missing}; not named by this dump)`);
          continue;
        }
        const held = existing(from, to, edge.type);
        if (held) {
          if (sameSynapsePayload(held, edge)) {
            report.skipped++;
          } else {
            report.conflicts.push({
              sourceId: edge.sourceId,
              targetId: edge.targetId,
              type: edge.type,
              reason: `existing edge ${held.id} has weight ${held.weight} and different metadata`,
            });
          }
          continue;
        }
        this.db
          .prepare(
            `INSERT INTO synapses (source_id, target_id, type, weight, metadata)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(from, to, edge.type, edge.weight, edge.metadata);
        report.imported++;
      } catch (err) {
        errors.push(errorMessage(err));
      }
    }
    return report;
  }

  private memoryIdTaken(id: number): boolean {
    if (!Number.isFinite(id)) return false;
    const row = this.db.prepare("SELECT 1 FROM memories WHERE id = ?").get(id);
    return row !== null;
  }

  private memoryIdByContent(content: string): number | null {
    const row = this.db
      .prepare("SELECT id FROM memories WHERE content = ? AND is_active = 1 LIMIT 1")
      .get(content) as { id: number } | null;
    return row ? row.id : null;
  }

  /**
   * Insert one record with its provenance preserved (used by the migration).
   * Unlike remember()/importAll() this is synchronous, keeps the content intact
   * and reports the insert failure to the caller instead of swallowing it.
   */
  insertRecord(record: {
    memoryType: string;
    content: string;
    source: string;
    tags: string[];
    confidence: number;
    createdAt: string;
    updatedAt?: string;
    /** Exact scope name; falls back to the memory type's legacy mapping. */
    scope?: string;
  }): number {
    const result = this.db
      .prepare(
        `INSERT INTO memories (memory_type, content, confidence, tags, source, abstraction_level, scope, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'direct', ?, ?, ?)`,
      )
      .run(
        record.memoryType,
        record.content,
        record.confidence,
        JSON.stringify(record.tags),
        record.source,
        record.scope && isMemoryScope(record.scope) ? record.scope : null,
        record.createdAt,
        record.updatedAt ?? record.createdAt,
      );
    return Number(result.lastInsertRowid);
  }

  /** Copy one synapse between two memories already in this database. */
  insertSynapse(record: {
    sourceId: number;
    targetId: number;
    type: string;
    weight: number;
    metadata: Record<string, unknown>;
  }): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO synapses (source_id, target_id, type, weight, metadata)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        record.sourceId,
        record.targetId,
        record.type,
        record.weight,
        JSON.stringify(record.metadata),
      );
    return result.changes > 0;
  }

  /** Read the payload of an edge identified by its endpoints and type. */
  findSynapse(sourceId: number, targetId: number, type: string): { weight: number; metadata: Record<string, unknown>; metadataComparable: boolean } | undefined {
    const row = this.db
      .prepare("SELECT weight, metadata FROM synapses WHERE source_id = ? AND target_id = ? AND type = ? LIMIT 1")
      .get(sourceId, targetId, type) as { weight: number; metadata: string | null } | null;
    if (!row) return undefined;
    const metadata = parseComparableSynapseMetadata(row.metadata);
    return { weight: row.weight, metadata: metadata ?? {}, metadataComparable: metadata !== undefined };
  }

  /** True when this exact edge already exists in the dedicated graph. */
  synapseExists(sourceId: number, targetId: number, type: string): boolean {
    return this.findSynapse(sourceId, targetId, type) !== undefined;
  }

  /**
   * Map of source -> memory id for every record whose source starts with the
   * prefix (used by the Hindsight sync to recognise what it already imported).
   */
  sourceIndex(prefix: string): Map<string, number> {
    const rows = this.db
      .prepare("SELECT id, source FROM memories WHERE source LIKE ? ESCAPE '\\'")
      .all(`${prefix.replace(/[\\%_]/g, "\\$&")}%`) as Array<{ id: number; source: string }>;
    return new Map(rows.map((row) => [row.source, row.id]));
  }

  /** True for an existing source mapping, including on an inactive row. */
  sourceExists(source: string): boolean {
    return this.db.prepare("SELECT 1 FROM memories WHERE source = ? LIMIT 1").get(source) !== null;
  }

  /** Check every active and inactive mapping, including equivalent key spellings. */
  hasHindsightSourceConflict(source: string, exceptId?: number): boolean {
    if (!isHindsightSourceKey(source)) return false;
    const rows = this.db.prepare("SELECT id, source FROM memories WHERE source LIKE 'hindsight%'")
      .all() as Array<{ id: number; source: string }>;
    return rows.some((row) => row.id !== exceptId && hindsightSourceKeysOverlap(row.source, source));
  }

  /** Run fn in one SQLite transaction: any throw rolls back every write inside. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * Id of an *active* record with this exact content.
   *
   * A forgotten (inactive) row does not count: it is absent from recall, so
   * treating it as already present would silently drop a live memory.
   */
  findIdByContent(content: string): number | undefined {
    const row = this.db
      .prepare("SELECT id FROM memories WHERE content = ? AND is_active = 1 LIMIT 1")
      .get(content) as { id: number } | null;
    return row?.id;
  }

  /** Fill missing provenance without changing recall order or another mapping. */
  backfillSource(id: number, source: string): "backfilled" | "unchanged" | "conflict" {
    if (source.length === 0) return "unchanged";
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT source, updated_at FROM memories WHERE id = ? AND is_active = 1")
        .get(id) as { source: string | null; updated_at: string | null } | null;
      if (!row) return "unchanged";
      const uniqueSource = isHindsightSourceKey(source);
      // The sync resolves legacy and versioned aliases to the same fact.
      const other = uniqueSource && this.hasHindsightSourceConflict(source, id);
      if (other || (uniqueSource && row.source !== null && !hindsightSourceKeysOverlap(row.source, source))) return "conflict";
      if (row.source !== null) return "unchanged";

      const trigger = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_memories_updated' AND tbl_name = 'memories'")
        .get() as { sql: string } | null;
      // Only suspend the known timestamp-only backend trigger. Never suppress
      // an operator's custom trigger with the same name or any other trigger.
      const knownTrigger = /^\s*CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"trg_memories_updated"|trg_memories_updated)\s+AFTER\s+UPDATE\s+ON\s+(?:"memories"|memories)\s+BEGIN\s+UPDATE\s+(?:"memories"|memories)\s+SET\s+(?:"updated_at"|updated_at)\s*=\s*CURRENT_TIMESTAMP\s+WHERE\s+(?:"id"|id)\s*=\s*(?:OLD|NEW)\.(?:"id"|id)\s*;\s*END\s*;?\s*$/i;
      if (trigger && !knownTrigger.test(trigger.sql)) throw new Error("refused: unrecognized memory timestamp trigger");
      if (trigger) this.db.exec("DROP TRIGGER trg_memories_updated");
      try {
        const updated = this.db.prepare(`UPDATE memories SET source = ?
          WHERE id = ? AND is_active = 1 AND source IS NULL
            AND (? = 0 OR NOT EXISTS (SELECT 1 FROM memories WHERE source = ? AND id <> ?))
          RETURNING id`).get(source, id, uniqueSource ? 1 : 0, source, id) as { id: number } | null;
        if (!updated) return "unchanged";
        const after = this.db.prepare("SELECT source, updated_at FROM memories WHERE id = ?").get(id) as { source: string | null; updated_at: string | null } | null;
        if (!after || after.source !== source || after.updated_at !== row.updated_at) {
          throw new Error("refused: provenance backfill changed the memory timestamp or source");
        }
        if (uniqueSource && this.hasHindsightSourceConflict(source, id)) {
          throw new Error("refused: provenance backfill created a competing source mapping");
        }
        return "backfilled";
      } finally {
        if (trigger) this.db.exec(trigger.sql);
      }
    })();
  }

  /** True when the dedicated backend holds this exact content in an active row. */
  contentExists(content: string): boolean {
    const row = this.db
      .prepare("SELECT 1 as present FROM memories WHERE content = ? AND is_active = 1 LIMIT 1")
      .get(content) as { present: number } | null;
    return row !== null;
  }

  /**
   * Id of a forgotten (inactive) row with this exact content, if any.
   *
   * Callers use this to report a conflict instead of silently treating the
   * content as migrated: the memory is in the database but not in recall.
   */
  findInactiveIdByContent(content: string): number | undefined {
    const row = this.db
      .prepare("SELECT id FROM memories WHERE content = ? AND is_active = 0 LIMIT 1")
      .get(content) as { id: number } | null;
    return row?.id;
  }

  close(): void {
    this.db.close();
  }

  // ── Agent-tool surface (anima_update/list_all/triple_*/scratchpad_*) ─────

  /** One memory in the shape the memory tools expect, or null when absent. */
  getNeuron(id: string): {
    id: string;
    scope: MemoryScope;
    type: string;
    content: string;
    metadata: Record<string, unknown>;
    confidence: number;
    accessCount: number;
    createdAt: string;
    updatedAt: string;
  } | null {
    const row = this.memoryById(id);
    if (!row) return null;
    const entry = this.rowToEntry(row);
    return {
      id: entry.id,
      scope: entry.scope,
      type: row.memory_type,
      content: entry.content,
      metadata: entry.metadata ?? {},
      confidence: entry.confidence,
      accessCount: 0,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt ?? entry.createdAt,
    };
  }

  /** Rewrite a memory's content/confidence in place; a missing id is ignored. */
  updateNeuron(
    id: string,
    content?: string,
    metadata?: Record<string, unknown>,
    confidence?: number,
  ): void {
    const row = this.memoryById(id);
    if (!row) return;
    const abstraction = metadata?.["abstraction"];
    if (metadata && Object.hasOwn(metadata, "abstraction") &&
        (typeof abstraction !== "string" || !["direct", "summarized", "condensed"].includes(abstraction))) {
      throw new Error("unsupported abstraction level");
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE memories
         SET content = ?, confidence = COALESCE(?, confidence),
             abstraction_level = COALESCE(?, abstraction_level), updated_at = ?
         WHERE id = ?`,
      )
      .run(
        content ?? row.content,
        confidence ?? null,
        typeof abstraction === "string" ? abstraction : null,
        now,
        row.id,
      );
  }

  /** Page through active memories, optionally narrowed to one scope. */
  listAll(scope?: string, limit = 20, offset = 0): unknown[] {
    const rows = (
      scope === undefined
        ? this.db
            .prepare(
              "SELECT * FROM memories WHERE is_active = 1 ORDER BY created_at DESC LIMIT ? OFFSET ?",
            )
            .all(limit, offset)
        : (() => {
            const filter = scopeFilterSql([scope]);
            return this.db
              .prepare(
                `SELECT * FROM memories WHERE is_active = 1
                 AND (${filter.sql})
                 ORDER BY created_at DESC LIMIT ? OFFSET ?`,
              )
              .all(...filter.params, limit, offset);
          })()
    ) as MemoryRow[];
    return rows.map((row) => ({
      id: String(row.id),
      type: row.memory_type,
      content: row.content,
      scope: rowScope(row),
      tags: parseTags(row.tags),
      source: row.source ?? this.agentName,
      confidence: row.confidence,
      created_at: row.created_at,
      updated_at: row.updated_at,
      ...(parseParentIds(row.parent_ids) !== undefined
        ? { parentIds: parseParentIds(row.parent_ids) }
        : {}),
    }));
  }

  /** Ids of the memories a source wrote (dry run for anima_invalidate). */
  dryRunInvalidateBySource(source: string): string[] {
    const rows = this.db
      .prepare("SELECT id FROM memories WHERE source = ? AND is_active = 1")
      .all(source) as Array<{ id: number }>;
    return rows.map((row) => String(row.id));
  }

  /** Zero the confidence of every memory a source wrote (anima_invalidate). */
  invalidateBySource(source: string): number {
    const result = this.db
      .prepare(
        "UPDATE memories SET confidence = 0, updated_at = ? WHERE source = ? AND is_active = 1",
      )
      .run(new Date().toISOString(), source);
    return result.changes;
  }

  /** Link two memories already in this database; returns the synapse id. */
  addSynapse(
    sourceId: string,
    targetId: string,
    type: string,
    weight = 1.0,
    metadata: Record<string, unknown> = {},
  ): string {
    const from = Number.parseInt(sourceId, 10);
    const to = Number.parseInt(targetId, 10);
    if (Number.isNaN(from) || Number.isNaN(to)) {
      throw new MemoryWriteError("dedicated store synapses require numeric memory ids");
    }
    this.insertSynapse({ sourceId: from, targetId: to, type, weight, metadata });
    const row = this.db
      .prepare("SELECT id FROM synapses WHERE source_id = ? AND target_id = ? AND type = ?")
      .get(from, to, type) as { id: number } | null;
    return row ? String(row.id) : "";
  }

  /** Every synapse touching this memory, in either direction. */
  getSynapses(memoryId: string): Array<{
    id: string;
    sourceId: string;
    targetId: string;
    type: string;
    weight: number;
    metadata: Record<string, unknown>;
  }> {
    const id = Number.parseInt(memoryId, 10);
    if (Number.isNaN(id)) return [];
    const rows = this.db
      .prepare("SELECT * FROM synapses WHERE source_id = ? OR target_id = ?")
      .all(id, id) as Array<{
      id: number;
      source_id: number;
      target_id: number;
      type: string;
      weight: number;
      metadata: string;
    }>;
    return rows.map((row) => ({
      id: String(row.id),
      sourceId: String(row.source_id),
      targetId: String(row.target_id),
      type: row.type,
      weight: row.weight,
      metadata: parseJsonObject(row.metadata),
    }));
  }

  scratchpadSet(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO scratchpad (key, value, updated_at) VALUES (?, ?, ?)",
      )
      .run(key, value, new Date().toISOString());
  }

  scratchpadGet(key: string): {
    key: string;
    value: string | null;
    updated_at: string | null;
  } {
    const row = this.db
      .prepare("SELECT key, value, updated_at FROM scratchpad WHERE key = ?")
      .get(key) as { key: string; value: string; updated_at: string } | null;
    return row ?? { key, value: null, updated_at: null };
  }

  scratchpadDelete(key?: string): number {
    const result =
      key === undefined
        ? this.db.prepare("DELETE FROM scratchpad").run()
        : this.db.prepare("DELETE FROM scratchpad WHERE key = ?").run(key);
    return result.changes;
  }

  // ── Internals ────────────────────────────────────────────────────────────

  private memoryById(id: string): MemoryRow | null {
    const numId = Number.parseInt(id, 10);
    if (Number.isNaN(numId)) return null;
    return (this.db
      .prepare("SELECT * FROM memories WHERE id = ? AND is_active = 1")
      .get(numId) as MemoryRow | null);
  }

  private keywordSearch(
    query: string,
    page: {
      scopes?: readonly string[];
      minConfidence?: number;
      limit: number;
      offset: number;
    },
  ): MemoryRow[] {
    const words = query
      .toLowerCase()
      .split(/\s+/)
      .filter((word) => word.length > 1);
    const where = ["is_active = 1"];
    const params: Array<string | number> = [];
    if (words.length > 0) {
      where.push(`(${words.map(() => "LOWER(content) LIKE ?").join(" OR ")})`);
      params.push(...words.map((word) => `%${word}%`));
    }
    if (page.scopes && page.scopes.length > 0) {
      const filter = scopeFilterSql(page.scopes);
      where.push(`(${filter.sql})`);
      params.push(...filter.params);
    }
    if (page.minConfidence !== undefined) {
      where.push("confidence >= ?");
      params.push(page.minConfidence);
    } else {
      // Invalidated rows (confidence 0) stay out unless asked for explicitly.
      where.push("confidence > 0");
    }
    // Without keywords, recency is the only meaningful order.
    const orderBy =
      words.length > 0 ? "confidence DESC, updated_at DESC" : "updated_at DESC";
    return this.db
      .prepare(
        `SELECT * FROM memories
         WHERE ${where.join(" AND ")}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, page.limit, page.offset) as MemoryRow[];
  }

  private rowToEntry(row: MemoryRow): AgentMemoryEntry {
    const parentIds = parseParentIds(row.parent_ids);
    return {
      id: String(row.id),
      content: row.content,
      scope: rowScope(row),
      tags: parseTags(row.tags),
      confidence: row.confidence,
      source: row.source ?? this.agentName,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(parentIds !== undefined ? { parentIds } : {}),
      metadata: {
        _dedicated_memory_type: row.memory_type,
        abstraction: row.abstraction_level,
      },
    };
  }
}

// ── Scope ↔ memory type mapping ─────────────────────────────────────────────

const SCOPE_TO_TYPE: Record<string, string> = {
  fact: "fact",
  preference: "preference",
  behavior: "behavior",
  skill: "skill",
  relationship: "relationship",
  episode: "task",
  observation: "reflection",
  decision: "decision",
  scent: "reflection",
  private: "behavior",
  scar: "reflection",
  identity: "preference",
  project: "task",
  heartwood: "relationship",
  growth_ring: "learning",
  canopy: "reflection",
  narrative: "reflection",
};

const TYPE_TO_SCOPE: Record<string, MemoryScope> = {
  fact: "fact",
  preference: "preference",
  behavior: "behavior",
  skill: "skill",
  relationship: "relationship",
  task: "episode",
  learning: "observation",
  reflection: "observation",
  decision: "decision",
  correction: "observation",
};

const MEMORY_SCOPES: ReadonlySet<string> = new Set(Object.keys(SCOPE_TO_TYPE));

/** True when `value` is one of the contract's memory scopes. */
export function isMemoryScope(value: string): value is MemoryScope {
  return MEMORY_SCOPES.has(value);
}

/**
 * The entry scope for a backend row: the exact scope the writer asked for, or
 * the legacy many-to-one mapping for rows written before that column existed.
 */
function rowScope(row: { scope: string | null; memory_type: string }): MemoryScope {
  return row.scope && isMemoryScope(row.scope)
    ? row.scope
    : memoryTypeToScope(row.memory_type);
}

export function scopeToMemoryType(scope: string): string {
  return SCOPE_TO_TYPE[scope] ?? "reflection";
}

export function memoryTypeToScope(memoryType: string): MemoryScope {
  return TYPE_TO_SCOPE[memoryType] ?? "observation";
}

/**
 * SQL predicate selecting rows whose *reported* scope is one of `scopes`.
 *
 * A row carries its scope explicitly when the writer supplied one; otherwise it
 * reports the scope `rowScope` derives from its legacy memory type. The CASE
 * below restates that same rule, so a scoped query selects exactly the rows it
 * reports as being in scope. Rewriting the filter through `scopeToMemoryType`
 * would instead select rows that are reported under a *different* scope (a
 * legacy `behavior` row leaking into a `private` page) or omit rows whose
 * derived scope was requested (a legacy `reflection` row reported as
 * `observation`).
 */
function scopeFilterSql(scopes: readonly string[]): {
  sql: string;
  params: string[];
} {
  const known = [...MEMORY_SCOPES];
  const legacyMappings = Object.entries(TYPE_TO_SCOPE);
  const legacyCase = legacyMappings.map(() => "WHEN ? THEN ?").join(" ");
  const reportedScope = `(CASE WHEN scope IN (${known.map(() => "?").join(", ")})
      THEN scope
      ELSE CASE memory_type ${legacyCase} ELSE 'observation' END END)`;
  return {
    sql: `${reportedScope} IN (${scopes.map(() => "?").join(", ")})`,
    params: [...known, ...legacyMappings.flat(), ...scopes],
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A value must survive JSON parsing and serialization without losing data. */
export function parseComparableSynapseMetadata(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return undefined;

    // Ignore only insignificant whitespace. Any other mismatch is uncertain:
    // this also conservatively refuses some equivalent JSON spellings.
    let compact = "";
    let quoted = false;
    let escaped = false;
    for (const char of raw) {
      if (quoted) {
        compact += char;
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') {
        quoted = true;
        compact += char;
      } else if (!" \t\r\n".includes(char)) {
        compact += char;
      }
    }
    return JSON.stringify(parsed) === compact ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The parent ids a row carries, or undefined when it carries none.
 *
 * A row written before the `parent_ids` column existed has no parents, and so
 * does one whose value is not a JSON string array: provenance is never
 * inferred from anything else on the row.
 */
function parseParentIds(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as string[] : undefined;
  } catch {
    return undefined;
  }
}

function parseTags(tags: string | null): string[] {
  if (!tags) return [];
  try {
    return JSON.parse(tags);
  } catch {
    return [];
  }
}

function statSyncSafe(path: string): number {
  return statSync(path).size;
}
