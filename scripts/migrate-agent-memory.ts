#!/usr/bin/env bun
/**
 * One-time migration: an agent's per-agent ANIMA memory.db -> its dedicated
 * episodic backend.
 *
 * Run:
 *   bun scripts/migrate-agent-memory.ts --from <memory.db> --to <dedicated.db> \
 *     [--agent <name>] [--apply] [--retire]
 *
 * Dry run by default: nothing is written without --apply. Every neuron in the
 * source is copied with its type, source, tags, confidence and timestamps;
 * neurons whose exact content already exists in the dedicated backend are
 * skipped, so a second run inserts nothing. Both databases are snapshotted to
 * `<path>.backup-<iso>` before anything is written.
 *
 * --retire renames the source `memory.db` (and its `-wal`/`-shm`) aside to
 * `memory.db.retired-<iso>` once the report proves every source neuron is
 * either migrated or already present. It never deletes anything.
 */

import { Database } from "bun:sqlite";
import { existsSync, renameSync } from "node:fs";
import {
  DedicatedEpisodicStore,
  memoryTypeToScope,
  scopeToMemoryType,
} from "../src/memory/dedicated-episodic-store";

export interface MigrationOptions {
  /** Source per-agent memory.db. */
  from: string;
  /** Destination dedicated backend database. */
  to: string;
  /** Row owner; defaults to the source column when present. */
  agent?: string;
  /** Write. Without it the migration only reports what it would do. */
  apply?: boolean;
  /** Rename the source aside once the migration is proven complete. */
  retire?: boolean;
  /** Timestamp used in backup/retired file names (tests pin it). */
  now?: string;
}

export interface MigrationReport {
  scanned: number;
  inserted: number;
  skipped: number;
  /** Synapses now present in the dedicated backend (0 on a dry run). */
  synapses: number;
  /** Synapses whose endpoints were not both migrated. */
  skippedSynapses?: number;
  applied: boolean;
  /** "semantic" when the backend has embeddings, otherwise "keyword-only". */
  embeddings: "semantic" | "keyword-only";
  backups: string[];
  /** Set when --retire moved the source aside. */
  retiredTo?: string;
  /** Set when --retire was requested but refused. */
  retireRefused?: string;
}

interface SourceNeuron {
  id: string | null;
  content: string;
  type: string;
  scope: string;
  tags: string[];
  source: string;
  confidence: number;
  createdAt: string;
  updatedAt: string;
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

/** Columns present on the source `neurons` table (older databases predate some). */
function sourceColumns(db: Database): Set<string> {
  const rows = db
    .prepare("SELECT name FROM pragma_table_info('neurons')")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function parseTags(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((tag) => typeof tag === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Read every neuron from the source. A `scope` column wins over the legacy
 * `type` column; unknown types map to `observation` through memoryTypeToScope.
 */
export function readSourceNeurons(db: Database, defaultSource: string): SourceNeuron[] {
  const columns = sourceColumns(db);
  if (columns.size === 0) return [];
  const pick = (column: string, fallback: string) =>
    columns.has(column) ? column : fallback;
  const rows = db
    .prepare(
      `SELECT ${pick("id", "NULL")} AS id,
              content, ${pick("type", "'observation'")} AS type,
              ${pick("scope", "NULL")} AS scope,
              ${pick("tags", "NULL")} AS tags,
              ${pick("source", "NULL")} AS source,
              ${pick("confidence", "NULL")} AS confidence,
              ${pick("created_at", "NULL")} AS created_at,
              ${pick("updated_at", "NULL")} AS updated_at
         FROM neurons`,
    )
    .all() as Array<{
    id: string | null;
    content: string;
    type: string | null;
    scope: string | null;
    tags: string | null;
    source: string | null;
    confidence: number | null;
    created_at: string | null;
    updated_at: string | null;
  }>;

  const now = new Date().toISOString();
  return rows.map((row) => ({
    id: typeof row.id === "string" ? row.id : null,
    content: row.content,
    type: row.type ?? "observation",
    scope: row.scope ?? memoryTypeToScope(row.type ?? "observation"),
    tags: parseTags(row.tags),
    source: row.source ?? defaultSource,
    confidence: typeof row.confidence === "number" ? row.confidence : 0.5,
    createdAt: row.created_at ?? now,
    updatedAt: row.updated_at ?? row.created_at ?? now,
  }));
}

/** Consistent snapshot of a SQLite database, including its WAL contents. */
export function backupDatabase(path: string, stamp: string): string {
  const backupPath = `${path}.backup-${stamp}`;
  const db = new Database(path, { readonly: true });
  try {
    db.prepare("VACUUM INTO ?").run(backupPath);
  } finally {
    db.close();
  }
  return backupPath;
}

interface SourceSynapse {
  sourceId: string;
  targetId: string;
  type: string;
  weight: number;
  metadata: Record<string, unknown>;
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
    .get(name) as { name: string } | null;
  return row !== null;
}

/** Read the source neuron graph; older databases have no synapses table. */
export function readSourceSynapses(db: Database): SourceSynapse[] {
  if (!tableExists(db, "synapses")) return [];
  const rows = db
    .prepare("SELECT source_id, target_id, type, weight, metadata FROM synapses")
    .all() as Array<{
    source_id: string;
    target_id: string;
    type: string;
    weight: number | null;
    metadata: string | null;
  }>;
  return rows.map((row) => {
    let metadata: Record<string, unknown> = {};
    if (typeof row.metadata === "string") {
      try {
        const parsed = JSON.parse(row.metadata);
        if (parsed && typeof parsed === "object") metadata = parsed as Record<string, unknown>;
      } catch {
        // keep empty metadata for an unreadable row
      }
    }
    return {
      sourceId: row.source_id,
      targetId: row.target_id,
      type: row.type,
      weight: typeof row.weight === "number" ? row.weight : 1,
      metadata,
    };
  });
}

/**
 * Copy the per-agent memory.db into the dedicated backend.
 *
 * Dedupe is by exact content, so the migration is idempotent: a second run
 * reports the same neurons as skipped and inserts nothing.
 */
export function migrateAgentMemory(options: MigrationOptions): MigrationReport {
  const { from, to } = options;
  if (!existsSync(from)) throw new Error(`source database not found: ${from}`);
  const stamp = (options.now ?? new Date().toISOString()).replace(/[:.]/g, "-");
  const defaultSource = options.agent ?? "agent";

  const source = new Database(from, { readonly: true });
  let neurons: SourceNeuron[];
  let synapses: SourceSynapse[];
  let hasNeuronTable: boolean;
  try {
    hasNeuronTable = tableExists(source, "neurons");
    neurons = readSourceNeurons(source, defaultSource);
    synapses = readSourceSynapses(source);
  } finally {
    source.close();
  }

  const store = new DedicatedEpisodicStore({
    dbPath: to,
    agentName: defaultSource,
  });
  const backups: string[] = [];
  const report: MigrationReport = {
    scanned: neurons.length,
    inserted: 0,
    skipped: 0,
    synapses: 0,
    applied: options.apply === true,
    embeddings: store.recallMode,
    backups,
  };

  try {
    if (!options.apply) {
      for (const neuron of neurons) {
        if (store.contentExists(neuron.content)) report.skipped++;
        else report.inserted++;
      }
      report.synapses = synapses.length;
      if (options.retire) {
        report.retireRefused = "refused: --retire needs --apply";
      }
      return report;
    }

    backups.push(backupDatabase(from, stamp), backupDatabase(to, stamp));

    const idBySourceId = new Map<string, number>();
    let skippedSynapses = 0;
    store.transaction(() => {
      for (const neuron of neurons) {
        const existing = store.findIdByContent(neuron.content);
        if (existing !== undefined) {
          report.skipped++;
          if (neuron.id) idBySourceId.set(neuron.id, existing);
          continue;
        }
        const inserted = store.insertRecord({
          memoryType: neuron.scope ? scopeToMemoryType(neuron.scope) : neuron.type,
          content: neuron.content,
          source: neuron.source,
          tags: neuron.tags,
          confidence: neuron.confidence,
          createdAt: neuron.createdAt,
          updatedAt: neuron.updatedAt,
        });
        if (neuron.id) idBySourceId.set(neuron.id, inserted);
        report.inserted++;
      }
      for (const synapse of synapses) {
        const fromId = idBySourceId.get(synapse.sourceId);
        const toId = idBySourceId.get(synapse.targetId);
        if (fromId === undefined || toId === undefined) {
          skippedSynapses++;
          continue;
        }
        if (
          store.insertSynapse({
            sourceId: fromId,
            targetId: toId,
            type: synapse.type,
            weight: synapse.weight,
            metadata: synapse.metadata,
          })
        ) {
          report.synapses++;
        }
      }
    });
    report.skippedSynapses = skippedSynapses;

    if (options.retire) {
      // No memory is lost: every source neuron must now be present. A source
      // with no neurons table at all is not a memory.db, so it is never moved.
      const missing = hasNeuronTable
        ? neurons.filter((neuron) => !store.contentExists(neuron.content))
        : [];
      if (!hasNeuronTable) {
        report.retireRefused = "refused: source has no neurons table";
      } else if (missing.length > 0) {
        report.retireRefused = `refused: ${missing.length} source neuron(s) missing from the dedicated backend`;
      } else {
        const retiredTo = `${from}.retired-${stamp}`;
        renameSync(from, retiredTo);
        for (const suffix of ["-wal", "-shm"]) {
          if (existsSync(`${from}${suffix}`)) renameSync(`${from}${suffix}`, `${retiredTo}${suffix}`);
        }
        report.retiredTo = retiredTo;
      }
    }

    return report;
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  const from = arg("from");
  const to = arg("to");
  if (!from || !to) {
    console.error(
      "usage: migrate-agent-memory.ts --from <memory.db> --to <dedicated.db> [--agent <name>] [--apply] [--retire]",
    );
    process.exit(2);
  }
  try {
    const report = migrateAgentMemory({
      from,
      to,
      agent: arg("agent"),
      apply: process.argv.includes("--apply"),
      retire: process.argv.includes("--retire"),
    });
    console.log(JSON.stringify(report));
  } catch (err) {
    console.error(`migration failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
