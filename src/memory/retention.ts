/**
 * Memory retention policy.
 *
 * Long-term memory has features but no operations: soft-deleted turns stay in
 * `turns` forever and neurons never expire. This module is the policy, not the
 * scheduler — `scripts/memory-retention.ts` decides when it runs.
 *
 * Two rules:
 * - a soft-deleted turn older than `deletedTurnDays` is purged (its content is
 *   already gone from every read path; keeping the row only grows the table);
 * - a neuron whose `updated_at` is older than `neuronDays` is expired.
 *
 * Content in a locked scope is never expired: identity, private and heartwood
 * rows are the part of memory an agent cannot rebuild.
 */

import type { AnimaEntityStore } from "./anima-entity-store";
import type { SessionStore } from "./session-store";
import { NO_EGRESS_SCOPES } from "./embedding-policy";

/** Scopes retention never expires — the same set whose content never leaves the machine. */
export const RETENTION_EXEMPT_SCOPES: readonly string[] = NO_EGRESS_SCOPES;

export interface RetentionPolicy {
  /** Purge soft-deleted turns whose timestamp is older than this many days. */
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

export interface RetentionReport {
  turns: number;
  neurons: number;
  embeddings: number;
}

export interface RunRetentionOptions {
  sessionStores: readonly SessionStore[];
  memoryStores: readonly AnimaEntityStore[];
  now?: number;
  policy?: RetentionPolicy;
}

/**
 * Apply the retention policy to every store handed in. A failing store is
 * reported, not fatal: one unreadable database must not stop the rest.
 */
export async function runMemoryRetention(
  options: RunRetentionOptions,
): Promise<RetentionReport> {
  const now = options.now ?? Date.now();
  const policy = options.policy ?? DEFAULT_RETENTION;
  const turnCutoff = daysAgo(now, policy.deletedTurnDays);
  const neuronCutoff = daysAgo(now, policy.neuronDays);

  const report: RetentionReport = { turns: 0, neurons: 0, embeddings: 0 };

  for (const store of options.sessionStores) {
    report.turns += store.purgeDeletedTurns(turnCutoff);
  }

  for (const store of options.memoryStores) {
    report.neurons += store.purgeStaleNeurons(neuronCutoff, RETENTION_EXEMPT_SCOPES);
    report.embeddings += store.purgeDisallowedEmbeddings(RETENTION_EXEMPT_SCOPES);
  }

  return report;
}
