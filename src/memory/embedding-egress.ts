import type { MemoryScope } from "./contract";
import { LOCKED_SCOPES } from "./scoped-store";

/**
 * Eligibility boundary for sending stored memory content to an embedding
 * provider.
 *
 * Write-time embedding is in the same turn that produced the memory, so the
 * author sees it happen. The hourly backfill is different: it is unattended
 * egress for records written long ago, possibly while a stricter policy was
 * active. A locked scope (see `LOCKED_SCOPES`) or an explicit confidentiality
 * marker therefore keeps a neuron off the provider entirely — it stays
 * reachable by full-text search.
 */

export interface EgressCandidate {
  /** The `neurons.scope` column; null on legacy rows. */
  scope?: string | null;
  /** The `neurons.type` column, which older rows used as their scope. */
  type?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface EgressDecision {
  eligible: boolean;
  reason?: string;
}

const LOCKED = new Set<string>(LOCKED_SCOPES);

/** Keys that legacy writers stamped with a scope inside the metadata blob. */
const SCOPE_MARKERS = ["_scope", "scope"] as const;

/** Metadata flags meaning "do not send this content anywhere". */
const CONFIDENTIAL_MARKERS = ["confidential", "private", "locked", "no_egress"] as const;

function isLocked(value: unknown): boolean {
  return typeof value === "string" && LOCKED.has(value);
}

/**
 * Decide whether one stored neuron may be sent to the embedding provider.
 * Anything ambiguous is ineligible: the cost of skipping an embedding is a
 * full-text-only record, the cost of leaking is permanent.
 */
export function embeddingEgressDecision(candidate: EgressCandidate): EgressDecision {
  const metadata = candidate.metadata ?? {};

  for (const marker of CONFIDENTIAL_MARKERS) {
    if (metadata[marker] === true) return { eligible: false, reason: `metadata.${marker}` };
  }

  if (isLocked(candidate.scope)) return { eligible: false, reason: `scope:${candidate.scope}` };
  if (isLocked(candidate.type)) return { eligible: false, reason: `type:${candidate.type}` };

  for (const marker of SCOPE_MARKERS) {
    const value = metadata[marker];
    if (isLocked(value)) return { eligible: false, reason: `metadata.${marker}:${String(value)}` };
  }

  // Legacy rows put the scope in `_scope`; a scope column that disagrees with
  // it means the row predates the column and the marker is authoritative.
  const declared = typeof metadata._scope === "string" ? (metadata._scope as MemoryScope) : null;
  if (declared && LOCKED.has(declared)) return { eligible: false, reason: `metadata._scope:${declared}` };

  return { eligible: true };
}

/** Convenience predicate for filters. */
export function isEligibleForEmbedding(candidate: EgressCandidate): boolean {
  return embeddingEgressDecision(candidate).eligible;
}
