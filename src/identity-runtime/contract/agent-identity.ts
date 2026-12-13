/**
 * Stable agent identity vs. replaceable cryptographic credentials.
 *
 * The stable agent ID is the identity: SOUL, memory, relations and work history
 * are keyed by it and survive every key change. Keys are versioned credentials
 * that authorize work; they expire, rotate and get revoked, and none of that
 * touches the identity record except by bumping its revision.
 *
 * This module is the pure decision surface (no I/O, no secrets): the durable
 * transitions live in `../agent-identity-store.ts`. Private material never
 * appears here -- a key record carries only the public key a verifier needs.
 */

export const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const KEY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/** `Ed25519` is the only algorithm accepted today; the field exists for future multi-algorithm rollouts. */
export const KEY_ALGORITHMS = ["Ed25519"] as const;
export type KeyAlgorithm = (typeof KEY_ALGORITHMS)[number];

/**
 * A key's purpose narrows what its signature may authorize. A key enrolled for
 * mesh admission can never sign a continuity write, and vice versa.
 */
export const KEY_PURPOSES = ["continuity", "mesh-enroll", "evidence"] as const;
export type KeyPurpose = (typeof KEY_PURPOSES)[number];

export type KeyState = "pending" | "active" | "retired" | "revoked";
export type RevocationReason = "rotation" | "compromise" | "operator" | "expiry";

/**
 * The only legal key-lifecycle transitions. `revoked` is terminal: a revoked key
 * can never be reactivated, and a retired key can still be revoked later when a
 * compromise is discovered after rotation.
 */
export const KEY_STATE_TRANSITIONS: Readonly<Record<KeyState, readonly KeyState[]>> = {
  pending: ["active", "revoked"],
  active: ["retired", "revoked"],
  retired: ["revoked"],
  revoked: [],
};

export function canTransitionKey(from: KeyState, to: KeyState): boolean {
  return KEY_STATE_TRANSITIONS[from].includes(to);
}

/** One credential of a stable identity. `publicKey` is base64url of raw 32 bytes; no private half is ever stored. */
export interface AgentIdentityKey {
  keyId: string;
  agentId: string;
  /** Monotonic per agent and never reused, so a version names exactly one credential. */
  version: number;
  purpose: KeyPurpose;
  algorithm: KeyAlgorithm;
  publicKey: string;
  /** The trust anchor whose authorization enrolled or last rotated this key. */
  trustAnchorId: string;
  state: KeyState;
  notBefore: number;
  /** Effective end of authority: the key's own expiry, capped by any rotation overlap. */
  notAfter: number | null;
  /**
   * The successor this key was rotated to, recorded separately from `notAfter`.
   * A key with no successor was simply enrolled with a finite validity window and
   * is NOT a half-finished rotation.
   */
  supersededBy: string | null;
  createdAt: number;
  activatedAt: number | null;
  retiredAt: number | null;
  revokedAt: number | null;
  revocationReason: RevocationReason | null;
  /** When the operator declared the private half compromised; distinguishes pre/post-compromise signatures. */
  compromisedAt: number | null;
}

/**
 * The durable identity. Nothing key-related is on it: revision bumps when keys
 * change so optimistic checks can tell a stale view from a current one, while
 * `agentId` and `createdAt` prove the identity itself did not change.
 */
export interface AgentIdentityRecord {
  agentId: string;
  createdAt: number;
  revision: number;
  keys: readonly AgentIdentityKey[];
}

export type KeyAuthorityRefusal =
  | "trust-unavailable"
  | "unknown-agent"
  | "unknown-key"
  | "cross-agent"
  | "revoked"
  | "not-active"
  | "not-yet-valid"
  | "expired"
  | "purpose-mismatch";

export type KeyAuthority =
  | { allowed: true; agentId: string; keyId: string; purpose: KeyPurpose; version: number; notAfter: number | null }
  | { allowed: false; reason: KeyAuthorityRefusal };

export interface AuthorizeKeyInput {
  identity: AgentIdentityRecord | null;
  agentId: string;
  keyId: string;
  purpose: KeyPurpose;
  at: number;
  /** `unavailable` when the trust store could not be read: callers then fail closed. */
  trustState: "available" | "unavailable";
}

/**
 * Current authority for new work. Historical evidence is deliberately NOT
 * accepted here: only an active, unexpired key of the requested purpose for the
 * exact agent may authorize, so a revoked key can never grant new authority and
 * one agent's key can never be substituted for another's.
 */
export function authorizeKey(input: AuthorizeKeyInput): KeyAuthority {
  if (input.trustState === "unavailable") return { allowed: false, reason: "trust-unavailable" };
  const identity = input.identity;
  if (!identity || identity.agentId !== input.agentId) return { allowed: false, reason: "unknown-agent" };
  const key = identity.keys.find((candidate) => candidate.keyId === input.keyId);
  if (!key) return { allowed: false, reason: "unknown-key" };
  if (key.agentId !== input.agentId) return { allowed: false, reason: "cross-agent" };
  if (key.state === "revoked") return { allowed: false, reason: "revoked" };
  if (key.state !== "active") return { allowed: false, reason: "not-active" };
  if (input.at < key.notBefore) return { allowed: false, reason: "not-yet-valid" };
  if (key.notAfter !== null && input.at >= key.notAfter) return { allowed: false, reason: "expired" };
  if (key.purpose !== input.purpose) return { allowed: false, reason: "purpose-mismatch" };
  return { allowed: true, agentId: key.agentId, keyId: key.keyId, purpose: key.purpose, version: key.version, notAfter: key.notAfter };
}

// ── canonical encoding and the mutation a grant authorizes ─────────────────────

/**
 * Deterministic JSON: object keys are emitted in sorted order at every depth, so
 * two structurally identical inputs always encode to the same bytes. Optional
 * properties that are `undefined` are dropped, exactly as `JSON.stringify` does,
 * but observable property order can never influence the result.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${entries.join(",")}}`;
}

/** Domain separator: a proof for one protocol can never be replayed into another. */
export const IDENTITY_MUTATION_DOMAIN = "anima.identity.v1";

export type IdentityOperationKind = "enroll" | "rotate" | "revoke" | "recover";

/**
 * Freshness policy carried by the mutation: a grant must be issued no earlier
 * than `at - maxAgeMs`, so an old proof cannot authorize a new transition.
 */
export interface GrantFreshness {
  maxAgeMs: number;
  /** The store clock reading at which the mutation is applied. */
  at: number;
}

/**
 * The canonical, domain-separated description of the exact lifecycle mutation a
 * grant authorizes. The verifier receives this alongside the opaque proof, so it
 * can compare the grant's signed claims with the requested operation, agent,
 * target key, replacement public key, policy fields and freshness window.
 */
export interface IdentityMutation {
  domain: typeof IDENTITY_MUTATION_DOMAIN;
  operation: IdentityOperationKind;
  /** The operation identity: a proof is bound to this exact request. */
  operationId: string;
  agentId: string;
  /**
   * The key the operation acts on. For `enroll`, `rotate` and `revoke` this is the
   * target key; for `recover` it is the replacement key, with the compromised key
   * named separately in `compromisedKeyId`.
   */
  keyId: string;
  /** Only for `recover`: the key whose private half is known compromised. */
  compromisedKeyId: string | null;
  /** Replacement/new public key, when the operation adds one. */
  publicKey: string | null;
  purpose: KeyPurpose | null;
  notBefore: number | null;
  notAfter: number | null;
  overlapMs: number | null;
  reason: string | null;
  /** Revision the caller expected; a grant for one revision cannot authorize another. */
  expectedRevision: number | null;
  freshness: GrantFreshness;
}

/** The canonical string a verifier must require its proof to bind. */
export function encodeIdentityMutation(mutation: IdentityMutation): string {
  const { domain, ...rest } = mutation;
  return `${domain}|${canonicalJson(rest)}`;
}

// ── recovery authority ────────────────────────────────────────────────────────

export type RecoveryAuthorityRefusal =
  | "trust-unavailable"
  | "anchor-not-registered"
  | "not-a-recovery-anchor"
  | "same-anchor-as-compromised-key";

export interface RecoveryAuthorityInput {
  /** Anchor that would authorize the recovery. */
  authorizationAnchorId: string;
  /** Anchors configured as independent recovery roots; fixed by the operator. */
  recoveryAnchors: readonly string[];
  /** Every anchor the store trusts. */
  trustAnchors: readonly string[];
  /** The key whose private half is compromised, or null when it is unknown. */
  compromisedKey: AgentIdentityKey | null;
  trustState: "available" | "unavailable";
}

/**
 * What counts as independent recovery authority. The recovering anchor must be a
 * registered recovery root AND must not be the anchor that enrolled or last
 * rotated the compromised key: a key's own lineage cannot vouch for its
 * replacement, and neither can the compromised key's own signature.
 */
export function recoveryAuthority(
  input: RecoveryAuthorityInput,
): { allowed: true; anchorId: string } | { allowed: false; reason: RecoveryAuthorityRefusal } {
  if (input.trustState === "unavailable") return { allowed: false, reason: "trust-unavailable" };
  if (!input.trustAnchors.includes(input.authorizationAnchorId)) return { allowed: false, reason: "anchor-not-registered" };
  if (!input.recoveryAnchors.includes(input.authorizationAnchorId)) return { allowed: false, reason: "not-a-recovery-anchor" };
  if (input.compromisedKey && input.compromisedKey.trustAnchorId === input.authorizationAnchorId) {
    return { allowed: false, reason: "same-anchor-as-compromised-key" };
  }
  return { allowed: true, anchorId: input.authorizationAnchorId };
}

// ── historical evidence ───────────────────────────────────────────────────────

/**
 * A trusted timestamp checkpoint the evidence verifier accepts. It must (a) be
 * itself verified by trusted time, (b) be bound to the exact evidence artifact
 * through its digest, and (c) predate the earliest known compromise or
 * revocation of the signing key.
 */
export interface EvidenceCheckpoint {
  sequence: number;
  /** The trusted time the checkpoint was taken. */
  signedAt: number;
  /** Digest of the exact evidence artifact this checkpoint covers. */
  evidenceDigest: string;
  /** Whether the checkpoint's own timestamp was verified by a trusted authority. */
  verified: boolean;
}

export type HistoricalEvidenceRefusal =
  | "trust-unavailable"
  | "unknown-agent"
  | "unknown-key"
  | "cross-agent"
  | "signature-invalid"
  | "no-trusted-checkpoint"
  | "checkpoint-not-verified"
  | "checkpoint-evidence-mismatch"
  | "checkpoint-not-covering-evidence"
  | "checkpoint-after-compromise"
  | "checkpoint-after-revocation"
  | "outside-key-validity"
  | "key-compromised";

export type HistoricalEvidenceVerdict =
  | {
      verdict: "historical-evidence";
      agentId: string;
      keyId: string;
      keyState: KeyState;
      checkpointSequence: number;
      /** Always false: evidence verifies history, it never authorizes current work. */
      currentAuthorization: false;
      /** True when the key was later found compromised, so the evidence must be re-examined. */
      compromisedKey: boolean;
    }
  | { verdict: "refused"; reason: HistoricalEvidenceRefusal };

export interface HistoricalEvidenceInput {
  identity: AgentIdentityRecord | null;
  agentId: string;
  keyId: string;
  /** The signature's claimed signing time; only trusted through a covering checkpoint. */
  signedAt: number;
  signatureVerified: boolean;
  /** Digest of the presented evidence artifact; must match the checkpoint's binding. */
  evidenceDigest: string;
  checkpoint: EvidenceCheckpoint | null;
  trustState: "available" | "unavailable";
}

/**
 * Verification of already-recorded history, kept strictly separate from current
 * authorization. A valid signature proves only that a key signed something: the
 * caller must supply `signatureVerified` and a verified trusted checkpoint that
 * is bound to this exact evidence artifact and whose trusted time predates the
 * key's compromise or revocation. Only then does the claimed signing time mean
 * anything. Signatures made at or after a declared compromise are refused
 * outright; earlier ones are returned as historical evidence (never authority).
 */
export function classifyHistoricalEvidence(input: HistoricalEvidenceInput): HistoricalEvidenceVerdict {
  if (input.trustState === "unavailable") return { verdict: "refused", reason: "trust-unavailable" };
  const identity = input.identity;
  if (!identity || identity.agentId !== input.agentId) return { verdict: "refused", reason: "unknown-agent" };
  const key = identity.keys.find((candidate) => candidate.keyId === input.keyId);
  if (!key) return { verdict: "refused", reason: "unknown-key" };
  if (key.agentId !== input.agentId) return { verdict: "refused", reason: "cross-agent" };
  if (!input.signatureVerified) return { verdict: "refused", reason: "signature-invalid" };
  const checkpoint = input.checkpoint;
  if (!checkpoint) return { verdict: "refused", reason: "no-trusted-checkpoint" };
  if (!checkpoint.verified) return { verdict: "refused", reason: "checkpoint-not-verified" };
  if (!input.evidenceDigest || checkpoint.evidenceDigest !== input.evidenceDigest) {
    return { verdict: "refused", reason: "checkpoint-evidence-mismatch" };
  }
  if (checkpoint.signedAt < input.signedAt) return { verdict: "refused", reason: "checkpoint-not-covering-evidence" };
  if (input.signedAt < key.notBefore) return { verdict: "refused", reason: "outside-key-validity" };
  if (key.notAfter !== null && input.signedAt >= key.notAfter) return { verdict: "refused", reason: "outside-key-validity" };
  if (key.compromisedAt !== null && input.signedAt >= key.compromisedAt) {
    return { verdict: "refused", reason: "key-compromised" };
  }
  // The claimed time is only as trustworthy as the checkpoint: if the trusted
  // observation itself is dated at or after the earliest known compromise (or
  // revocation) of the key, we cannot tell pre-compromise evidence from a
  // forgery, so the answer is indeterminate and refused.
  if (key.compromisedAt !== null && checkpoint.signedAt >= key.compromisedAt) {
    return { verdict: "refused", reason: "checkpoint-after-compromise" };
  }
  if (key.revokedAt !== null && checkpoint.signedAt >= key.revokedAt) {
    return { verdict: "refused", reason: "checkpoint-after-revocation" };
  }
  return {
    verdict: "historical-evidence",
    agentId: key.agentId,
    keyId: key.keyId,
    keyState: key.state,
    checkpointSequence: checkpoint.sequence,
    currentAuthorization: false,
    compromisedKey: key.revocationReason === "compromise",
  };
}
