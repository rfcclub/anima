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
  /** Overlap end for a rotated-out key; null means no scheduled end. */
  notAfter: number | null;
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

/** A trusted timestamp source the evidence verifier accepts; evidence must be covered by one. */
export interface EvidenceCheckpoint {
  sequence: number;
  /** The trusted time the checkpoint was taken. */
  signedAt: number;
}

export type HistoricalEvidenceRefusal =
  | "trust-unavailable"
  | "unknown-agent"
  | "unknown-key"
  | "cross-agent"
  | "signature-invalid"
  | "no-trusted-checkpoint"
  | "checkpoint-not-covering-evidence"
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
  checkpoint: EvidenceCheckpoint | null;
  trustState: "available" | "unavailable";
}

/**
 * Verification of already-recorded history, kept strictly separate from current
 * authorization. A valid signature proves only that a key signed something: the
 * caller must supply `signatureVerified` and a trusted checkpoint covering the
 * claimed time. Signatures made at or after a declared compromise are refused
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
  if (!input.checkpoint) return { verdict: "refused", reason: "no-trusted-checkpoint" };
  if (input.checkpoint.signedAt < input.signedAt) return { verdict: "refused", reason: "checkpoint-not-covering-evidence" };
  if (input.signedAt < key.notBefore) return { verdict: "refused", reason: "outside-key-validity" };
  if (key.notAfter !== null && input.signedAt >= key.notAfter) return { verdict: "refused", reason: "outside-key-validity" };
  if (key.revocationReason === "compromise" && key.compromisedAt !== null && input.signedAt >= key.compromisedAt) {
    return { verdict: "refused", reason: "key-compromised" };
  }
  return {
    verdict: "historical-evidence",
    agentId: key.agentId,
    keyId: key.keyId,
    keyState: key.state,
    checkpointSequence: input.checkpoint.sequence,
    currentAuthorization: false,
    compromisedKey: key.revocationReason === "compromise",
  };
}
