import {
  NO_EGRESS_SCOPES,
  inspectScopeObject,
  storedScopeMarkers,
} from "./embedding-policy";

/**
 * Eligibility boundary for sending stored memory content to an embedding
 * provider.
 *
 * Both write-time embedding (`neuronHeld` -> `isHeldScope`) and hourly backfill
 * (`embeddingEgressDecision`) resolve through the same `embedding-policy` rules:
 * a locked scope, an explicit confidentiality flag, or an unreadable metadata
 * blob keeps a neuron off the provider entirely — it stays reachable by
 * full-text search.
 */

export interface EgressCandidate {
  /** The `neurons.scope` column; null on legacy rows. */
  scope?: string | null;
  /** The `neurons.type` column, which older rows used as their scope. */
  type?: string | null;
  /** Raw JSON metadata column (preferred) or parsed object. */
  metadata?: Record<string, unknown> | string | null;
}

export interface EgressDecision {
  eligible: boolean;
  reason?: string;
}

const LOCKED = new Set<string>(NO_EGRESS_SCOPES);

/**
 * Decide whether one stored neuron may be sent to the embedding provider.
 * Anything ambiguous (including unreadable metadata blobs) is ineligible:
 * the cost of skipping an embedding is a full-text-only record, the cost of
 * leaking is permanent.
 */
export function embeddingEgressDecision(candidate: EgressCandidate): EgressDecision {
  const resolved = typeof candidate.metadata === "string"
    ? storedScopeMarkers({ scope: candidate.scope, type: candidate.type, metadata: candidate.metadata })
    : inspectScopeObject(candidate.scope, candidate.type, candidate.metadata);

  if (resolved.unreadable) return { eligible: false, reason: "metadata:unreadable" };
  if (resolved.confidentialFlags.length > 0) {
    return { eligible: false, reason: `metadata.${resolved.confidentialFlags[0]}` };
  }
  if (candidate.scope && LOCKED.has(candidate.scope)) {
    return { eligible: false, reason: `scope:${candidate.scope}` };
  }
  if (candidate.type && LOCKED.has(candidate.type)) {
    return { eligible: false, reason: `type:${candidate.type}` };
  }
  const metaLocked = resolved.metadataMarkers.find((marker) => LOCKED.has(marker));
  if (metaLocked) {
    return { eligible: false, reason: `metadata:${metaLocked}` };
  }

  return { eligible: true };
}

/** Convenience predicate for filters. */
export function isEligibleForEmbedding(candidate: EgressCandidate): boolean {
  return embeddingEgressDecision(candidate).eligible;
}
