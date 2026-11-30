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
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type {
  AgentMemoryEntry,
  AgentMemoryStore,
  MemoryScope,
  RecallOptions,
  BootstrapOptions,
} from "./contract";
import { MemoryWriteError } from "./errors";

// ── Backend row types ────────────────────────────────────────────────────────

interface MemoryRow {
  id: number;
  memory_type: string;
  content: string;
  confidence: number;
  tags: string | null;
  created_at: string;
  updated_at: string;
  is_active: number;
  abstraction_level: string | null;
}

export interface DedicatedEpisodicStoreOptions {
  /** Path to the dedicated backend database. */
  dbPath: string;
  /** Row owner recorded on read; also the default entry source. */
  agentName: string;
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
 * (`memories` rows). Recall is keyword (LIKE) based; when the backend exposes
 * an embeddings table, `semanticRecall` reports that it is available, otherwise
 * `recallMode` reports `"keyword-only"` so callers never assume embeddings.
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
        abstraction_level TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        deactivated_at TEXT
      )
    `);
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_memories_active ON memories(is_active)",
    );
  }

  /** True when the backend carries an embeddings table. */
  get hasEmbeddings(): boolean {
    return this.tableExists("embeddings");
  }

  /** Whether recall for this agent is semantic or keyword-only. */
  get recallMode(): "semantic" | "keyword-only" {
    return this.hasEmbeddings ? "semantic" : "keyword-only";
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
    const now = new Date().toISOString();
    const confidence = entry.confidence ?? 0.8;
    const tagsJson = JSON.stringify(entry.tags ?? []);

    let id: number;
    try {
      const result = this.db
        .prepare(
          `INSERT INTO memories (memory_type, content, confidence, tags, abstraction_level, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'direct', ?, ?)`,
        )
        .run(
          scopeToMemoryType(entry.scope),
          entry.content.substring(0, 2000),
          confidence,
          tagsJson,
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
    };
  }

  async recall(
    query: string,
    options?: RecallOptions,
  ): Promise<AgentMemoryEntry[]> {
    if (!query || query.trim().length === 0) return [];
    const topK = options?.topK ?? 10;
    const rows = this.keywordSearch(query, topK * 2)
      .map((row) => this.rowToEntry(row))
      .filter((entry) =>
        	  options?.scopes && options.scopes.length > 0
          ? options.scopes.includes(entry.scope)
          : true,
      )
      .filter((entry) =>
        options?.minConfidence === undefined
          ? true
          : entry.confidence >= options.minConfidence,
      );
    const offset = options?.offset ?? 0;
    return rows.slice(offset, offset + topK);
  }

  async bootstrap(options?: BootstrapOptions): Promise<AgentMemoryEntry[]> {
    const maxEntries = options?.maxEntries ?? 10;
    const rows = this.db
      .prepare(
        `SELECT * FROM memories WHERE is_active = 1
         ORDER BY confidence DESC, updated_at DESC LIMIT ?`,
      )
      .all(maxEntries) as MemoryRow[];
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
    return row ? this.rowToEntry(row) : undefined;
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
      total_synapses: 0,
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
    const rows = this.db.prepare("SELECT memory_type FROM memories").all() as Array<{ memory_type: string }>;
    const by_scope: Record<string, number> = {};
    for (const row of rows) {
      const scope = memoryTypeToScope(row.memory_type);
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
    return { neurons: filtered, synapses: [] };
  }

  importAll(entries: unknown[], _synapses: unknown[], merge: boolean): { imported: number; skipped: number; errors: string[] } {
    let imported = 0;
    let skipped = 0;
    const errors: string[] = [];
    for (const raw of entries as Array<Record<string, unknown>>) {
      const content = typeof raw.content === "string" ? raw.content : "";
      try {
        if (merge && this.contentExists(content)) {
          skipped++;
          continue;
        }
        this.db
          .prepare(
            `INSERT INTO memories (memory_type, content, confidence, tags, abstraction_level, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'direct', ?, ?)`,
          )
          .run(
            scopeToMemoryType(String(raw.scope ?? "fact")),
            content.substring(0, 2000),
            typeof raw.confidence === "number" ? raw.confidence : 0.5,
            JSON.stringify(Array.isArray(raw.tags) ? raw.tags : []),
            typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
            new Date().toISOString(),
          );
        imported++;
      } catch (err) {
        errors.push(errorMessage(err));
      }
    }
    return { imported, skipped, errors };
  }

  /** True when the dedicated backend already holds this exact content. */
  contentExists(content: string): boolean {
    const row = this.db
      .prepare("SELECT 1 as present FROM memories WHERE content = ? LIMIT 1")
      .get(content) as { present: number } | null;
    return row !== null;
  }

  close(): void {
    this.db.close();
  }

  // ── Internals ────────────────────────────────────────────────────────────

  private keywordSearch(query: string, limit: number): MemoryRow[] {
    const words = query
      .toLowerCase()
      .split(/\s+/)
      .filter((word) => word.length > 1);
    if (words.length === 0) {
      return this.db
        .prepare(
          "SELECT * FROM memories WHERE is_active = 1 ORDER BY updated_at DESC LIMIT ?",
        )
        .all(limit) as MemoryRow[];
    }
    const likeClauses = words.map(() => "LOWER(content) LIKE ?").join(" OR ");
    return this.db
      .prepare(
        `SELECT * FROM memories
         WHERE is_active = 1 AND (${likeClauses})
         ORDER BY confidence DESC, updated_at DESC
         LIMIT ?`,
      )
      .all(...words.map((word) => `%${word}%`), limit) as MemoryRow[];
  }

  private rowToEntry(row: MemoryRow): AgentMemoryEntry {
    return {
      id: String(row.id),
      content: row.content,
      scope: memoryTypeToScope(row.memory_type),
      tags: parseTags(row.tags),
      confidence: row.confidence,
      source: this.agentName,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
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

export function scopeToMemoryType(scope: string): string {
  return SCOPE_TO_TYPE[scope] ?? "reflection";
}

export function memoryTypeToScope(memoryType: string): MemoryScope {
  return TYPE_TO_SCOPE[memoryType] ?? "observation";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { statSync } = require("node:fs") as typeof import("node:fs");
  return statSync(path).size;
}
