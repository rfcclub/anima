/**
 * Memory retention policy.
 *
 * Long-term memory has features but no operations: soft-deleted turns stay in
 * `turns` forever and neurons never expire. This module is the policy, not the
 * scheduler — `scripts/memory-retention.ts` decides when it runs.
 *
 * Two rules:
 * - a turn soft-deleted more than `deletedTurnDays` ago is purged (its content is
 *   already gone from every read path; keeping the row only grows the table);
 * - a neuron whose `updated_at` is older than `neuronDays` is expired.
 *
 * Content in a locked scope is never expired: identity, private and heartwood
 * rows are the part of memory an agent cannot rebuild. A row counts as locked if
 * any marker it carries says so (`scope`, legacy `type`, `metadata.scope`), and
 * a row whose metadata cannot be read is held rather than deleted.
 *
 * Invariant: preview and apply use *identical* predicates. `previewMemoryRetention`
 * must call the same count helper that `runMemoryRetention` deletes through
 * (`countDeletedTurns`/`purgeDeletedTurns`, `countStaleNeurons`/`purgeStaleNeurons`,
 * `countDisallowedEmbeddings`/`purgeDisallowedEmbeddings`), each pair sharing one
 * private predicate on the store. A dry run reports exactly the rows an apply
 * would remove; never re-derive a cutoff, a scope filter or a reference check here.
 */

import type { AnimaEntityStore } from "./anima-entity-store";
import type { SessionStore } from "./session-store";
import { NO_EGRESS_SCOPES } from "./embedding-policy";

/** Scopes retention never expires — the same set whose content never leaves the machine. */
export const RETENTION_EXEMPT_SCOPES: readonly string[] = NO_EGRESS_SCOPES;

export interface RetentionPolicy {
  /** Purge turns soft-deleted more than this many days ago. */
  deletedTurnDays: number;
  /** Expire neurons not updated for this many days. */
  neuronDays: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = {
  deletedTurnDays: 30,
  neuronDays: 180,
};

/** ISO cutoff `days` before `now` — the boundary every purge compares against. */
export function daysAgo(now: number, days: number): string {
  return new Date(now - days * 86_400_000).toISOString();
}

/** A store the sweep could not read or write. The sweep continues past it. */
export interface RetentionFailure {
  /** Which kind of store failed. */
  kind: "sessions" | "memory";
  /** The database the store points at, when it can be named. */
  store: string;
  error: string;
}

export interface RetentionReport {
  turns: number;
  neurons: number;
  embeddings: number;
  /** Stores that failed. Non-empty means the sweep is incomplete. */
  failures: RetentionFailure[];
}

export interface RunRetentionOptions {
  sessionStores: readonly SessionStore[];
  memoryStores: readonly AnimaEntityStore[];
  now?: number;
  policy?: RetentionPolicy;
}

interface Cutoffs {
  turnCutoff: string;
  neuronCutoff: string;
}

function cutoffsFor(options: RunRetentionOptions): Cutoffs {
  const now = options.now ?? Date.now();
  const policy = options.policy ?? DEFAULT_RETENTION;
  return {
    turnCutoff: daysAgo(now, policy.deletedTurnDays),
    neuronCutoff: daysAgo(now, policy.neuronDays),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sessionLabel(store: SessionStore): string {
  try {
    return store.path;
  } catch {
    return "unknown";
  }
}

function memoryLabel(store: AnimaEntityStore): string {
  try {
    return store.path;
  } catch {
    return "unknown";
  }
}

/**
 * Count what the retention policy would remove, using the same predicates the
 * purge uses. Reads only; the caller is responsible for opening the stores
 * without writing (see `openReadOnly` on both stores).
 */
export function previewMemoryRetention(options: RunRetentionOptions): RetentionReport {
  const { turnCutoff, neuronCutoff } = cutoffsFor(options);
  const report: RetentionReport = { turns: 0, neurons: 0, embeddings: 0, failures: [] };

  for (const store of options.sessionStores) {
    try {
      report.turns += store.countDeletedTurns(turnCutoff);
    } catch (error) {
      report.failures.push({ kind: "sessions", store: sessionLabel(store), error: errorMessage(error) });
    }
  }

  for (const store of options.memoryStores) {
    try {
      report.neurons += store.countStaleNeurons(neuronCutoff, RETENTION_EXEMPT_SCOPES);
      report.embeddings += store.countDisallowedEmbeddings(RETENTION_EXEMPT_SCOPES);
    } catch (error) {
      report.failures.push({ kind: "memory", store: memoryLabel(store), error: errorMessage(error) });
    }
  }

  return report;
}

/**
 * Apply the retention policy to every store handed in.
 *
 * A failing store is reported in `report.failures` and the sweep moves on: one
 * unreadable or busy database must not leave every later database untouched.
 * A non-empty `failures` means the sweep is incomplete — the caller should exit
 * nonzero and retry.
 */
export async function runMemoryRetention(
  options: RunRetentionOptions,
): Promise<RetentionReport> {
  const { turnCutoff, neuronCutoff } = cutoffsFor(options);
  const report: RetentionReport = { turns: 0, neurons: 0, embeddings: 0, failures: [] };

  for (const store of options.sessionStores) {
    try {
      report.turns += store.purgeDeletedTurns(turnCutoff);
    } catch (error) {
      report.failures.push({ kind: "sessions", store: sessionLabel(store), error: errorMessage(error) });
    }
  }

  for (const store of options.memoryStores) {
    try {
      report.neurons += store.purgeStaleNeurons(neuronCutoff, RETENTION_EXEMPT_SCOPES);
      report.embeddings += store.purgeDisallowedEmbeddings(RETENTION_EXEMPT_SCOPES);
    } catch (error) {
      report.failures.push({ kind: "memory", store: memoryLabel(store), error: errorMessage(error) });
    }
  }

  return report;
}
