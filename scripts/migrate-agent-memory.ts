#!/usr/bin/env bun
/**
 * One-time migration: an agent's per-agent ANIMA memory.db -> its dedicated
 * episodic backend.
 *
 * Run:
 *   bun scripts/migrate-agent-memory.ts --from <memory.db> --to <dedicated.db> \
 *     [--agent <name>] [--apply] [--retire]
 *
 * Dry run by default: nothing is written without --apply, and a dry run never
 * creates or opens the destination for writing. Every neuron in the source is
 * copied with its type, source, tags, confidence and timestamps; neurons whose
 * content is already active in the dedicated backend are skipped, so a second
 * run inserts nothing. Both databases are snapshotted to `<path>.backup-<iso>`
 * before anything is written, and the destination snapshot is taken before the
 * store opens (and so migrates) it.
 *
 * --retire renames the source `memory.db` (and its `-wal`/`-shm`) aside to
 * `memory.db.retired-<iso>` only after an exclusive fence over the source and a
 * verification of the *final* source snapshot against the destination. A neuron
 * that exists only as a forgotten (inactive) destination row is an unresolved
 * conflict: retirement is refused and the operator decides. Nothing is deleted.
 *
 * Rollback plan: stop writers and preserve copies of the current source,
 * destination, retired source, backups, and their WAL/SHM files where present.
 * Inspect copies at separate paths before restoring or switching stores; reconcile
 * destination writes made after the snapshot rather than overwriting them with an
 * older backup. A refused retirement keeps the source but may leave initial-copy
 * rows in the destination. Restoration is an operator decision, not automatic.
 */

import { Database } from "bun:sqlite";
import { existsSync, renameSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  DedicatedEpisodicStore,
  parseComparableSynapseMetadata,
  memoryTypeToScope,
  scopeToMemoryType,
  isHindsightSourceKey,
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
  /**
   * Test hook: runs after the writes and before the final source verification,
   * simulating a writer that commits to the source during the migration.
   */
  beforeVerify?: () => void;
  /**
   * Test hook: runs while the exclusive fence is held, after the final snapshot
   * and before the source is renamed aside. A writer here must be refused: this
   * is the window in which a memory could otherwise slip past verification.
   */
  duringFence?: () => void;
}

export interface MigrationReport {
  scanned: number;
  inserted: number;
  skipped: number;
  /** NULL sources filled on matching active rows (zero on a dry run). */
  sourcesBackfilled: number;
  /** Conflicts seen in the source snapshot and in rows checked during apply. */
  sourceConflicts: number;
  /** Whether apply checked destination mappings for its eligible rows. */
  destinationSourcesChecked: boolean;
  /** Apply was refused before writing because the source mappings were ambiguous. */
  applyRefused?: string;
  /** Synapses now present in the dedicated backend (0 on a dry run). */
  synapses: number;
  /** Synapses whose endpoints or payload could not be faithfully migrated. */
  skippedSynapses?: number;
  applied: boolean;
  /** "semantic" when the backend has embeddings, otherwise "keyword-only". */
  embeddings: "semantic" | "keyword-only";
  backups: string[];
  /** Set when --retire moved the source aside. */
  retiredTo?: string;
  /** Set when --retire was requested but refused. */
  retireRefused?: string;
  /**
   * Source contents that exist in the destination only as forgotten (inactive)
   * rows. Unresolved: they are neither migrated nor counted as duplicates.
   */
  inactiveConflicts?: number;
}

interface SourceNeuron {
  id: string | null;
  content: string;
  type: string;
  scope: string;
  tags: string[];
  source: string;
  /** Actual source from the source row; excludes the insertion fallback. */
  explicitSource: string | null;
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
  const idExpression = columns.has("id")
    ? "CASE WHEN typeof(id) IN ('text', 'integer') THEN CAST(id AS TEXT) ELSE NULL END"
    : "NULL";
  const rows = db
    .prepare(
      `SELECT ${idExpression} AS id,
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
    explicitSource: typeof row.source === "string" && row.source.length > 0 ? row.source : null,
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
  sourceId: string | null;
  targetId: string | null;
  type: string;
  weight: number;
  weightComparable: boolean;
  metadata: Record<string, unknown>;
  metadataComparable: boolean;
}

/** A final edge payload conflicts with a destination edge already at its key. */
class SynapseConflictError extends Error {}
class SynapseEndpointError extends Error {}
class SynapseMetadataError extends Error {}
class SynapseWeightError extends Error {}
class SourceProvenanceConflictError extends Error {}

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
    .prepare(`SELECT
      CASE WHEN typeof(source_id) IN ('text', 'integer') THEN CAST(source_id AS TEXT) ELSE NULL END AS source_id,
      CASE WHEN typeof(target_id) IN ('text', 'integer') THEN CAST(target_id AS TEXT) ELSE NULL END AS target_id,
      type, weight, typeof(weight) AS weight_type, metadata FROM synapses`)
    .all() as Array<{
    source_id: string | null;
    target_id: string | null;
    type: string;
    weight: number | null;
    weight_type: string;
    metadata: string | null;
  }>;
  return rows.map((row) => {
    const metadata = parseComparableSynapseMetadata(row.metadata);
    return {
      sourceId: row.source_id,
      targetId: row.target_id,
      type: row.type,
      weight: typeof row.weight === "number" ? row.weight : 1,
      weightComparable: typeof row.weight === "number" && Number.isFinite(row.weight) &&
        (row.weight_type !== "integer" || Number.isSafeInteger(row.weight)),
      metadata: metadata ?? {},
      metadataComparable: metadata !== undefined,
    };
  });
}

/** Snapshot of the source neuron graph, read from one connection. */
interface SourceSnapshot {
  hasNeuronTable: boolean;
  neurons: SourceNeuron[];
  synapses: SourceSynapse[];
}

function readSnapshot(db: Database, defaultSource: string): SourceSnapshot {
  const hasNeuronTable = tableExists(db, "neurons");
  return {
    hasNeuronTable,
    neurons: hasNeuronTable ? readSourceNeurons(db, defaultSource) : [],
    synapses: hasNeuronTable ? readSourceSynapses(db) : [],
  };
}

/** A normalized identifier must identify at most one source neuron. */
function ambiguousSourceId(neurons: SourceNeuron[]): string | undefined {
  const seen = new Set<string>();
  for (const neuron of neurons) {
    if (neuron.id === null) continue;
    if (seen.has(neuron.id)) return neuron.id;
    seen.add(neuron.id);
  }
  return undefined;
}

/** A source key cannot identify two different contents without operator input. */
function ambiguousSourceKeys(neurons: SourceNeuron[]): number {
  const contentBySource = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const neuron of neurons) {
    const source = neuron.explicitSource;
    if (source === null || !isHindsightSourceKey(source)) continue;
    const content = contentBySource.get(source);
    if (content !== undefined && content !== neuron.content) conflicts.add(source);
    else if (content === undefined) contentBySource.set(source, neuron.content);
  }
  return conflicts.size;
}

/** What a dry run can learn from the destination without opening it for write. */
interface DestinationProbe {
  active: Set<string>;
  inactive: Set<string>;
}

/**
 * Inspect an existing destination read-only. A missing destination holds
 * nothing, and probing it never creates the file, its directory or its schema.
 */
function probeDestination(path: string): DestinationProbe {
  const empty: DestinationProbe = { active: new Set(), inactive: new Set() };
  if (!existsSync(path)) return empty;
  const db = new Database(path, { readonly: true });
  try {
    if (!tableExists(db, "memories")) return empty;
    const rows = db
      .prepare("SELECT content, is_active FROM memories")
      .all() as Array<{ content: string; is_active: number }>;
    const active = new Set<string>();
    const inactive = new Set<string>();
    for (const row of rows) (row.is_active === 1 ? active : inactive).add(row.content);
    return { active, inactive };
  } finally {
    db.close();
  }
}

/**
 * Copy the per-agent memory.db into the dedicated backend.
 *
 * Dedupe is by exact content against the destination's *active* rows, so the
 * migration is idempotent: a second run reports the same neurons as skipped and
 * inserts nothing. Content that survives only as a forgotten (inactive) row is
 * an unresolved conflict, not a duplicate.
 */
export function migrateAgentMemory(options: MigrationOptions): MigrationReport {
  const { from, to } = options;
  if (!existsSync(from)) throw new Error(`source database not found: ${from}`);
  const stamp = (options.now ?? new Date().toISOString()).replace(/[:.]/g, "-");
  const defaultSource = options.agent ?? "agent";

  const source = new Database(from, { readonly: true });
  let snapshot: SourceSnapshot;
  try {
    snapshot = readSnapshot(source, defaultSource);
  } finally {
    source.close();
  }

  const { neurons, synapses, hasNeuronTable } = snapshot;
  const report: MigrationReport = {
    scanned: neurons.length,
    inserted: 0,
    skipped: 0,
    sourcesBackfilled: 0,
    sourceConflicts: 0,
    destinationSourcesChecked: false,
    synapses: 0,
    applied: options.apply === true,
    // recall() in the dedicated store only runs keyword search.
    embeddings: "keyword-only",
    backups: [],
  };
  report.sourceConflicts = ambiguousSourceKeys(neurons);

  // ── Dry run: strictly read-only, including the destination ────────────────
  if (!options.apply) {
    const probe = probeDestination(to);
    for (const neuron of neurons) {
      if (probe.active.has(neuron.content)) report.skipped++;
      else if (probe.inactive.has(neuron.content)) report.inactiveConflicts =
        (report.inactiveConflicts ?? 0) + 1;
      else report.inserted++;
    }
    report.synapses = synapses.length;
    if (options.retire) report.retireRefused = "refused: --retire needs --apply";
    return report;
  }

  if (report.sourceConflicts > 0) {
    report.applied = false;
    report.applyRefused = "refused: source provenance conflicts within the source snapshot";
    if (options.retire) report.retireRefused = report.applyRefused;
    return report;
  }

  // ── Apply: back up the originals before anything can mutate them ──────────
  const ambiguousId = ambiguousSourceId(neurons);
  if (ambiguousId !== undefined) {
    throw new Error(`refused: ambiguous normalized source neuron ID ${JSON.stringify(ambiguousId)}`);
  }
  const backups = report.backups;
  backups.push(backupDatabase(from, stamp));
  // The destination snapshot must predate the store constructor, which opens
  // the file, switches it to WAL and applies schema changes.
  const destinationExisted = existsSync(to);
  if (destinationExisted) backups.push(backupDatabase(to, stamp));

  const store = new DedicatedEpisodicStore({ dbPath: to, agentName: defaultSource });
  try {
    const idBySourceId = new Map<string, number>();
    let skippedSynapses = 0;
    let inactiveConflicts = 0;
    store.transaction(() => {
      for (const neuron of neurons) {
        const existing = store.findIdByContent(neuron.content);
        if (existing !== undefined) {
          report.skipped++;
          if (neuron.explicitSource !== null) {
            const result = store.backfillSource(existing, neuron.explicitSource);
            if (result === "backfilled") report.sourcesBackfilled++;
            if (result === "conflict") report.sourceConflicts++;
          }
          if (neuron.id !== null) idBySourceId.set(neuron.id, existing);
          continue;
        }
        if (store.findInactiveIdByContent(neuron.content) !== undefined) {
          // Present but forgotten: re-inserting would duplicate it and skipping
          // it would lose it. Report the conflict; the operator decides.
          inactiveConflicts++;
          continue;
        }
        if (neuron.explicitSource !== null && isHindsightSourceKey(neuron.explicitSource) && store.sourceExists(neuron.explicitSource)) {
          // Copying the same source onto a new row would make synchronization
          // ambiguous. Keep the original source database for reconciliation.
          report.sourceConflicts++;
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
          scope: neuron.scope,
        });
        if (neuron.id !== null) idBySourceId.set(neuron.id, inserted);
        report.inserted++;
      }
      for (const synapse of synapses) {
        if (!synapse.weightComparable || !synapse.metadataComparable) {
          skippedSynapses++;
          continue;
        }
        const fromId = synapse.sourceId === null ? undefined : idBySourceId.get(synapse.sourceId);
        const toId = synapse.targetId === null ? undefined : idBySourceId.get(synapse.targetId);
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
    report.destinationSourcesChecked = true;
    report.skippedSynapses = skippedSynapses;
    if (inactiveConflicts > 0) report.inactiveConflicts = inactiveConflicts;

    if (options.retire) {
      report.retireRefused = retireSource({
        from,
        stamp,
        store,
        report,
        hasNeuronTable,
        defaultSource,
        beforeVerify: options.beforeVerify,
        duringFence: options.duringFence,
      }) ?? undefined;
      if (report.retireRefused === undefined) report.retiredTo = `${from}.retired-${stamp}`;
    }

    return report;
  } finally {
    store.close();
  }
}

/**
 * Verify and then move the source aside, under an exclusive fence.
 *
 * The fence (`BEGIN EXCLUSIVE` on the source) is what makes the final snapshot
 * meaningful: no writer can commit between the verification and the rename, so
 * a memory written during the migration cannot slip through. Verification runs
 * against that final snapshot, never the first read. Returns a refusal reason,
 * or undefined when the source was retired.
 */
function retireSource(args: {
  from: string;
  stamp: string;
  store: DedicatedEpisodicStore;
  report: MigrationReport;
  hasNeuronTable: boolean;
  defaultSource: string;
  beforeVerify?: () => void;
  duringFence?: () => void;
}): string | undefined {
  const { from, stamp, store, hasNeuronTable, defaultSource } = args;
  args.beforeVerify?.();

  const fence = new Database(from);
  try {
    // Wait rather than fail: a live writer finishes, then we hold the file.
    fence.exec("PRAGMA busy_timeout = 5000");
    fence.exec("BEGIN EXCLUSIVE");
    const final = readSnapshot(fence, defaultSource);
    const ambiguousSources = ambiguousSourceKeys(final.neurons);
    if (ambiguousSources > 0) {
      args.report.sourceConflicts = ambiguousSources;
      return "refused: source provenance conflicts within the final source snapshot";
    }
    const ambiguousId = ambiguousSourceId(final.neurons);
    if (ambiguousId !== undefined) {
      return `refused: ambiguous normalized source neuron ID ${JSON.stringify(ambiguousId)} in the final snapshot`;
    }

    // A neuron counts as migrated when the destination holds it in an active
    // row. Content that survives only as a forgotten row is unresolved: it is
    // neither recallable nor safe to drop, so retirement stops here.
    const missing: SourceNeuron[] = [];
    const forgotten: SourceNeuron[] = [];
    for (const neuron of final.neurons) {
      if (store.contentExists(neuron.content)) continue;
      if (store.findInactiveIdByContent(neuron.content) !== undefined) forgotten.push(neuron);
      else missing.push(neuron);
    }

    if (!hasNeuronTable || !final.hasNeuronTable) {
      return "refused: source has no neurons table";
    }
    if (forgotten.length > 0) {
      return `refused: ${forgotten.length} source neuron(s) present only as forgotten (inactive) rows in the dedicated backend`;
    }
    if (missing.length > 0) {
      return `refused: ${missing.length} source neuron(s) missing from the dedicated backend in the final snapshot`;
    }

    // Edges can land in the source between the first read and this snapshot.
    // Their neurons are already in the destination, so reconcile the graph now
    // instead of retiring an active store that lost the relationship.
    const contentById = new Map<string, string>();
    for (const neuron of final.neurons) {
      if (neuron.id !== null) contentById.set(neuron.id, neuron.content);
    }
    let finalSourcesBackfilled = 0;
    let finalSourceConflicts = 0;
    try {
      store.transaction(() => {
        for (const neuron of final.neurons) {
          if (neuron.explicitSource === null) continue;
          const id = store.findIdByContent(neuron.content);
          if (id !== undefined) {
            const result = store.backfillSource(id, neuron.explicitSource);
            if (result === "backfilled") finalSourcesBackfilled++;
            if (result === "conflict") finalSourceConflicts++;
          }
        }
        if (finalSourceConflicts > 0) throw new SourceProvenanceConflictError();
        for (const synapse of final.synapses) {
          if (!synapse.weightComparable) {
            throw new SynapseWeightError(JSON.stringify([synapse.sourceId, synapse.targetId, synapse.type]));
          }
          if (!synapse.metadataComparable) {
            throw new SynapseMetadataError(JSON.stringify([synapse.sourceId, synapse.targetId, synapse.type]));
          }
          const fromContent = synapse.sourceId === null ? undefined : contentById.get(synapse.sourceId);
          const toContent = synapse.targetId === null ? undefined : contentById.get(synapse.targetId);
          if (fromContent === undefined || toContent === undefined) {
            throw new SynapseEndpointError(JSON.stringify([synapse.sourceId, synapse.targetId, synapse.type]));
          }
          const fromId = store.findIdByContent(fromContent);
          const toId = store.findIdByContent(toContent);
          if (fromId === undefined || toId === undefined) {
            throw new SynapseEndpointError(JSON.stringify([synapse.sourceId, synapse.targetId, synapse.type]));
          }
          const existing = store.findSynapse(fromId, toId, synapse.type);
          if (existing !== undefined) {
            if (!existing.metadataComparable) {
              throw new SynapseMetadataError(JSON.stringify([synapse.sourceId, synapse.targetId, synapse.type]));
            }
            if (existing.weight !== synapse.weight || !isDeepStrictEqual(existing.metadata, synapse.metadata)) {
              // Roll back any earlier additions in this reconciliation. Neither
              // the source nor an independent destination edge may be lost.
              throw new SynapseConflictError(JSON.stringify([synapse.sourceId, synapse.targetId, synapse.type]));
            }
            continue;
          }
          store.insertSynapse({
            sourceId: fromId,
            targetId: toId,
            type: synapse.type,
            weight: synapse.weight,
            metadata: synapse.metadata,
          });
        }
      });
    } catch (error) {
      if (error instanceof SourceProvenanceConflictError) {
        args.report.sourceConflicts = finalSourceConflicts;
        return "refused: source provenance conflicts with an existing destination mapping in the final snapshot";
      }
      if (error instanceof SynapseConflictError) {
        return `refused: source and destination synapse payloads differ in the final snapshot for key ${error.message}`;
      }
      if (error instanceof SynapseEndpointError) {
        return `refused: source synapse endpoint cannot be mapped in the final snapshot for key ${error.message}`;
      }
      if (error instanceof SynapseMetadataError) {
        return `refused: source or destination synapse metadata cannot be compared for key ${error.message}`;
      }
      if (error instanceof SynapseWeightError) {
        return `refused: source synapse weight cannot be compared for key ${error.message}`;
      }
      throw error;
    }
    args.report.sourcesBackfilled += finalSourcesBackfilled;

    // Nothing may commit between this snapshot and the rename: the fence is
    // still held, so a writer here is refused rather than lost.
    args.duringFence?.();

    const retiredTo = `${from}.retired-${stamp}`;
    renameSync(from, retiredTo);
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(`${from}${suffix}`)) renameSync(`${from}${suffix}`, `${retiredTo}${suffix}`);
    }
    return undefined;
  } finally {
    try {
      fence.exec("ROLLBACK");
    } catch {
      // the rename moved the file out from under the fence
    }
    fence.close();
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
