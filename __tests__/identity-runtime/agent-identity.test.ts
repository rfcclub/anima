import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorizeKey,
  classifyHistoricalEvidence,
  type AgentIdentityRecord,
  canonicalJson,
  encodeIdentityMutation,
} from "../../src/identity-runtime/contract/agent-identity";
import {
  AgentIdentityStore,
  type AgentIdentityStoreOptions,
  type IdentityMutation,
  type TrustAnchorGrant,
} from "../../src/identity-runtime/agent-identity-store";

/**
 * Synthetic agents and synthetic Ed25519 keys only. Nothing here reads a real
 * credential, host key or provider secret: the store never accepts private
 * material, so the tests only ever hand it public halves.
 */

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function newKey(): { publicKey: string; privateKey: KeyObject } {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  return { publicKey: der.subarray(der.length - 32).toString("base64url"), privateKey: pair.privateKey };
}

/**
 * The operator trust anchors are fixed at construction; the store exposes no way
 * to add or replace one. `dr-root` is additionally configured as the independent
 * recovery root: `operator-root` can enroll, rotate and revoke but can never
 * recover from a compromise.
 */
function store(
  file = "identity.db",
  anchors: string[] = ["operator-root", "dr-root"],
  overrides: Partial<AgentIdentityStoreOptions> = {},
) {
  const dbPath = join(root!, file);
  return new AgentIdentityStore({
    dbPath,
    trustAnchors: anchors,
    recoveryAnchors: ["dr-root"],
    verifyAuthorization: (grant: TrustAnchorGrant) => grant.proof === `proof:${grant.anchorId}`,
    now: () => 1_000,
    ...overrides,
  });
}

/** A verifier that compares the grant's claims against the mutation it is asked to authorize. */
function claimStore(file = "claim.db", claims: { agentId: string; keyId: string; proof: string }) {
  return store(file, ["operator-root", "dr-root"], {
    verifyAuthorization: (grant: TrustAnchorGrant, mutation) => {
      if (grant.proof !== claims.proof) return false;
      return mutation.agentId === claims.agentId && mutation.keyId === claims.keyId && mutation.operationId.length > 0;
    },
  });
}

const grant = (anchorId = "operator-root"): TrustAnchorGrant => ({ anchorId, proof: `proof:${anchorId}` });

function fresh() {
  root = mkdtempSync(join(tmpdir(), "agent-identity-"));
  return store();
}

describe("enrollment", () => {
  test("[AC-1] enrolls the first key of a new stable identity under a trusted anchor", () => {
    const s = fresh();
    const key = newKey();
    const result = s.enroll({
      operationId: "op-enroll-1",
      agentId: "synthetic-el",
      keyId: "synthetic-el-1",
      purpose: "continuity",
      publicKey: key.publicKey,
      notBefore: 1_000,
      authorization: grant(),
    });
    expect(result.ok).toBe(true);
    const identity = s.identity("synthetic-el")!;
    expect(identity.agentId).toBe("synthetic-el");
    expect(identity.createdAt).toBe(1_000);
    expect(identity.keys.map((k) => [k.keyId, k.version, k.state, k.trustAnchorId])).toEqual([
      ["synthetic-el-1", 1, "active", "operator-root"],
    ]);
    expect(s.audit("synthetic-el").map((e) => [e.kind, e.keyId])).toEqual([
      ["identity_created", null],
      ["key_enrolled", "synthetic-el-1"],
    ]);
  });

  test("[AC-1] refuses enrollment without a trusted anchor, with an unknown anchor, or when trust state is unavailable", () => {
    const s = fresh();
    const key = newKey();
    const base = {
      operationId: "op-1",
      agentId: "synthetic-el",
      keyId: "synthetic-el-1",
      purpose: "continuity" as const,
      publicKey: key.publicKey,
      notBefore: 1_000,
    };
    expect(s.enroll({ ...base, authorization: null }).ok).toBe(false);
    expect(s.enroll({ ...base, authorization: { anchorId: "not-registered", proof: "proof:not-registered" } })).toEqual({
      ok: false,
      reason: "unauthorized-enrollment",
    });
    expect(s.enroll({ ...base, authorization: { anchorId: "operator-root", proof: "wrong" } }).ok).toBe(false);
    expect(s.enroll({ ...base, authorization: { anchorId: "operator-root", proof: "bad", trustState: "unavailable" } }).ok).toBe(false);
    expect(s.identity("synthetic-el")).toBeNull();
  });

  test("[AC-1] an agent cannot enroll itself a second identity or change the trust root", () => {
    const s = fresh();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "synthetic-el-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    const second = s.enroll({ operationId: "op-2", agentId: "synthetic-el", keyId: "synthetic-el-2", purpose: "evidence", publicKey: newKey().publicKey, notBefore: 1_000, authorization: { anchorId: "self", proof: "proof:self" } });
    expect(second).toEqual({ ok: false, reason: "unauthorized-enrollment" });
    // The public surface offers no trust-root mutation at all.
    expect(Object.keys(s).filter((member) => /anchor|trust/i.test(member) && typeof (s as unknown as Record<string, unknown>)[member] === "function")).toEqual([]);
  });

  test("[AC-1] validates identity, key and purpose identifiers before writing anything", () => {
    const s = fresh();
    const key = newKey();
    for (const agentId of ["", "Synthetic", "-x", "a".repeat(65)]) {
      expect(s.enroll({ operationId: "op-1", agentId, keyId: "k-1", purpose: "continuity", publicKey: key.publicKey, notBefore: 1_000, authorization: grant() })).toEqual({ ok: false, reason: "invalid-identity" });
    }
    expect(s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: "AAAA", notBefore: 1_000, authorization: grant() })).toEqual({ ok: false, reason: "invalid-public-key" });
    expect(s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "root" as never, publicKey: key.publicKey, notBefore: 1_000, authorization: grant() })).toEqual({ ok: false, reason: "invalid-purpose" });
    expect(s.audit("synthetic-el")).toEqual([]);
  });
});

describe("rotation", () => {
  function enrolled(s: AgentIdentityStore) {
    s.enroll({ operationId: "op-enroll", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    return s;
  }

  test("[AC-2] rotation keeps the stable identity and the old key valid through the overlap", () => {
    const s = enrolled(fresh());
    const before = s.identity("synthetic-el")!;
    const result = s.rotate({
      operationId: "op-rotate-1",
      agentId: "synthetic-el",
      keyId: "k-2",
      publicKey: newKey().publicKey,
      notBefore: 1_000,
      overlapMs: 60_000,
      reason: "rotation",
      authorization: grant(),
    });
    expect(result.ok).toBe(true);
    const after = s.identity("synthetic-el")!;
    expect(after.agentId).toBe(before.agentId);
    expect(after.createdAt).toBe(before.createdAt);
    expect(after.revision).toBe(before.revision + 1);
    const old = after.keys.find((k) => k.keyId === "k-1")!;
    const next = after.keys.find((k) => k.keyId === "k-2")!;
    expect([next.version, next.state]).toEqual([2, "active"]);
    expect([old.state, old.notAfter]).toEqual(["active", 61_000]);
    // Both keys authorize inside the overlap; only the new one survives it.
    expect(authorizeKey({ identity: after, agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 60_000, trustState: "available" }).allowed).toBe(true);
    expect(authorizeKey({ identity: after, agentId: "synthetic-el", keyId: "k-2", purpose: "continuity", at: 60_000, trustState: "available" }).allowed).toBe(true);
    expect(authorizeKey({ identity: after, agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 61_000, trustState: "available" })).toEqual({ allowed: false, reason: "expired" });
    expect(s.audit("synthetic-el").map((e) => e.kind)).toEqual(["identity_created", "key_enrolled", "key_rotated", "key_enrolled"]);
  });

  test("[AC-2] rotation refuses an untrusted anchor, a cross-agent key, and a duplicate key id", () => {
    const s = enrolled(fresh());
    s.enroll({ operationId: "op-other", agentId: "synthetic-br", keyId: "br-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    const rotated = s.rotate({ operationId: "op-r", agentId: "synthetic-el", keyId: "br-1", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() });
    expect(rotated).toEqual({ ok: false, reason: "key-belongs-to-another-agent" });
    expect(s.rotate({ operationId: "op-r", agentId: "synthetic-el", keyId: "k-1", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() })).toEqual({ ok: false, reason: "duplicate-key" });
    expect(s.rotate({ operationId: "op-r", agentId: "synthetic-el", keyId: "k-3", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: { anchorId: "nope", proof: "proof:nope" } })).toEqual({ ok: false, reason: "unauthorized-rotation" });
    expect(s.identity("synthetic-el")!.keys).toHaveLength(1);
  });

  test("[AC-2] a stale rotation view is refused instead of forking two rotations", () => {
    const s = enrolled(fresh());
    const viewed = s.identity("synthetic-el")!;
    expect(s.rotate({ operationId: "op-a", agentId: "synthetic-el", keyId: "k-2", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant(), expectedRevision: viewed.revision }).ok).toBe(true);
    expect(s.rotate({ operationId: "op-b", agentId: "synthetic-el", keyId: "k-3", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant(), expectedRevision: viewed.revision })).toEqual({ ok: false, reason: "stale-revision" });
    expect(s.rotate({ operationId: "op-b", agentId: "synthetic-el", keyId: "k-3", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant(), expectedRevision: viewed.revision }).ok).toBe(false);
    expect(s.identity("synthetic-el")!.keys.map((k) => k.keyId)).toEqual(["k-1", "k-2"]);
  });

  test("[AC-2] concurrent rotation of one identity commits exactly one winner", async () => {
    const s = enrolled(fresh());
    const attempts = Array.from({ length: 8 }, (_, i) =>
      Promise.resolve().then(() =>
        s.rotate({ operationId: `op-c-${i}`, agentId: "synthetic-el", keyId: `k-c-${i}`, publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() }),
      ),
    );
    const results = await Promise.all(attempts);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "concurrent-rotation")).toHaveLength(7);
    expect(s.identity("synthetic-el")!.keys).toHaveLength(2);
  });

  test("[AC-2] a rotation interrupted by a crash leaves no half-written key and is retryable", () => {
    root = mkdtempSync(join(tmpdir(), "agent-identity-crash-"));
    const s = store("crash.db");
    s.enroll({ operationId: "op-enroll", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    const replacement = newKey().publicKey;
    const interrupted = s.rotate({
      operationId: "op-crash",
      agentId: "synthetic-el",
      keyId: "k-2",
      publicKey: replacement,
      notBefore: 1_000,
      overlapMs: 0,
      reason: "rotation",
      authorization: grant(),
      faultAfterStateWrite: true,
    } as never);
    expect(interrupted).toEqual({ ok: false, reason: "interrupted" });
    s.close();
    const reopened = store("crash.db");
    expect(reopened.identity("synthetic-el")!.keys.map((k) => k.keyId)).toEqual(["k-1"]);
    expect(reopened.audit("synthetic-el").map((e) => e.kind)).toEqual(["identity_created", "key_enrolled"]);
    // The pending operation is visible to a recovery tool and the retry succeeds.
    expect(reopened.pendingOperations()).toEqual(["op-crash"]);
    // Recovery keeps the operation digest: a retry that changed the replacement key
    // is refused rather than silently applying a different mutation.
    expect(reopened.rotate({ operationId: "op-crash", agentId: "synthetic-el", keyId: "k-2", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() })).toEqual({ ok: false, reason: "operation-replay-mismatch" });
    expect(reopened.rotate({ operationId: "op-crash", agentId: "synthetic-el", keyId: "k-2", publicKey: replacement, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() })).toEqual({ ok: false, reason: "operation-pending" });
    expect(reopened.recoverOperation("op-crash")).toBe("abandoned");
    expect(reopened.rotate({ operationId: "op-crash", agentId: "synthetic-el", keyId: "k-2", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() })).toEqual({ ok: false, reason: "operation-replay-mismatch" });
    expect(reopened.rotate({ operationId: "op-crash", agentId: "synthetic-el", keyId: "k-2", publicKey: replacement, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() }).ok).toBe(true);
  });
});

describe("revocation and expiry", () => {
  test("[AC-3] a revoked key never grants new authority, and revocation survives restart", () => {
    const s = fresh();
    s.enroll({ operationId: "op-enroll", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    expect(s.revoke({ operationId: "op-revoke", agentId: "synthetic-el", keyId: "k-1", reason: "operator", authorization: grant() }).ok).toBe(true);
    expect(s.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 1_000 })).toEqual({ allowed: false, reason: "revoked" });
    expect(s.revoke({ operationId: "op-revoke-2", agentId: "synthetic-el", keyId: "k-1", reason: "operator", authorization: grant() })).toEqual({ ok: false, reason: "already-revoked" });
    s.close();
    const reopened = store();
    expect(reopened.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 1_000 })).toEqual({ allowed: false, reason: "revoked" });
  });

  test("[AC-3] revocation is terminal and a retired key can still be revoked", () => {
    const s = fresh();
    s.enroll({ operationId: "op-enroll", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    s.rotate({ operationId: "op-rotate", agentId: "synthetic-el", keyId: "k-2", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() });
    s.retireDueKeys("synthetic-el", 1_000);
    expect(s.identity("synthetic-el")!.keys.find((k) => k.keyId === "k-1")!.state).toBe("retired");
    expect(s.revoke({ operationId: "op-revoke", agentId: "synthetic-el", keyId: "k-1", reason: "compromise", authorization: grant() }).ok).toBe(true);
    expect(s.identity("synthetic-el")!.keys.find((k) => k.keyId === "k-1")!.state).toBe("revoked");
  });

  test("[AC-3] an expired or not-yet-valid key grants no authority", () => {
    const s = fresh();
    s.enroll({ operationId: "op-enroll", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 2_000, authorization: grant() });
    expect(s.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 1_999 })).toEqual({ allowed: false, reason: "not-yet-valid" });
    expect(s.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 2_000 }).allowed).toBe(true);
    expect(s.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "mesh-enroll", at: 2_000 })).toEqual({ allowed: false, reason: "purpose-mismatch" });
  });

  test("[AC-3] no cross-agent substitution, unknown key, or authority while trust is unavailable", () => {
    const s = fresh();
    s.enroll({ operationId: "op-a", agentId: "synthetic-el", keyId: "k-el", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    s.enroll({ operationId: "op-b", agentId: "synthetic-br", keyId: "k-br", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    expect(s.authorize({ agentId: "synthetic-br", keyId: "k-el", purpose: "continuity", at: 1_000 })).toEqual({ allowed: false, reason: "unknown-key" });
    expect(s.authorize({ agentId: "synthetic-el", keyId: "k-missing", purpose: "continuity", at: 1_000 })).toEqual({ allowed: false, reason: "unknown-key" });
    s.close();
    const reopened = store();
    expect(reopened.authorize({ agentId: "synthetic-el", keyId: "k-el", purpose: "continuity", at: 1_000, trustState: "unavailable" })).toEqual({ allowed: false, reason: "trust-unavailable" });
  });

  test("[AC-3] a stale cache is refused rather than trusted after revocation", () => {
    const s = fresh();
    s.enroll({ operationId: "op-a", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    const cached = s.identity("synthetic-el")!;
    s.revoke({ operationId: "op-r", agentId: "synthetic-el", keyId: "k-1", reason: "operator", authorization: grant() });
    expect(s.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 1_000, cachedRevision: cached.revision })).toEqual({ allowed: false, reason: "stale-view" });
  });
});

describe("replay and idempotency", () => {
  test("[AC-4] replaying a completed operation returns the recorded result and appends no second audit event", () => {
    const s = fresh();
    const key = newKey();
    const input = { operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity" as const, publicKey: key.publicKey, notBefore: 1_000, authorization: grant() };
    const first = s.enroll(input);
    const second = s.enroll(input);
    expect(second).toEqual(first);
    expect(s.audit("synthetic-el")).toHaveLength(2);
  });

  test("[AC-4] a replay with changed content under the same operation id is refused", () => {
    const s = fresh();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    expect(s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() })).toEqual({ ok: false, reason: "operation-replay-mismatch" });
  });

  test("[AC-4] a replayed historical signature is refused once the key is retired and outside its window", () => {
    const s = fresh();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    s.rotate({ operationId: "op-2", agentId: "synthetic-el", keyId: "k-2", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 10, reason: "rotation", authorization: grant() });
    expect(s.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 1_000 }).allowed).toBe(true);
    expect(s.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 1_011 })).toEqual({ allowed: false, reason: "expired" });
  });
});

describe("compromise recovery", () => {
  function enrolled() {
    const s = fresh();
    // notBefore precedes the enrollment clock so a pre-compromise signature can fall inside key validity.
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 500, authorization: grant() });
    return s;
  }

  test("[AC-5] recovery refuses a signature by the compromised key alone", () => {
    const s = enrolled();
    expect(s.recoverCompromisedKey({
      operationId: "op-r",
      agentId: "synthetic-el",
      compromisedKeyId: "k-1",
      keyId: "k-2",
      publicKey: newKey().publicKey,
      reason: "compromise",
      authorization: { kind: "key-signature", keyId: "k-1" },
    })).toEqual({ ok: false, reason: "requires-independent-authorization" });
    expect(s.identity("synthetic-el")!.keys.find((k) => k.keyId === "k-1")!.state).toBe("active");
  });

  test("[AC-5] recovery needs an independent trusted anchor and revokes the compromised key atomically", () => {
    const s = enrolled();
    const before = s.identity("synthetic-el")!;
    expect(s.recoverCompromisedKey({ operationId: "op-r", agentId: "synthetic-el", compromisedKeyId: "k-1", keyId: "k-2", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant("dr-root") } }).ok).toBe(true);
    const after = s.identity("synthetic-el")!;
    expect(after.agentId).toBe("synthetic-el");
    expect(after.createdAt).toBe(before.createdAt);
    const compromised = after.keys.find((k) => k.keyId === "k-1")!;
    expect([compromised.state, compromised.revocationReason, compromised.compromisedAt]).toEqual(["revoked", "compromise", 1_000]);
    expect(after.keys.find((k) => k.keyId === "k-2")!.state).toBe("active");
    expect(s.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 1_000 })).toEqual({ allowed: false, reason: "revoked" });
    expect(s.audit("synthetic-el").map((e) => e.kind)).toEqual(["identity_created", "key_enrolled", "key_revoked", "key_enrolled", "compromise_recovered"]);
  });

  test("[AC-5] recovery refuses an unknown compromised key, a cross-agent key, and unavailable trust", () => {
    const s = enrolled();
    expect(s.recoverCompromisedKey({ operationId: "op-r", agentId: "synthetic-el", compromisedKeyId: "nope", keyId: "k-2", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant() } })).toEqual({ ok: false, reason: "unknown-key" });
    s.enroll({ operationId: "op-2", agentId: "synthetic-br", keyId: "br-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    expect(s.recoverCompromisedKey({ operationId: "op-r2", agentId: "synthetic-el", compromisedKeyId: "br-1", keyId: "k-2", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant() } })).toEqual({ ok: false, reason: "key-belongs-to-another-agent" });
    expect(s.recoverCompromisedKey({ operationId: "op-r3", agentId: "synthetic-el", compromisedKeyId: "k-1", keyId: "k-3", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant(), trustState: "unavailable" } })).toEqual({ ok: false, reason: "trust-unavailable" });
  });

  test("[AC-5] post-compromise signatures are refused as evidence while earlier ones stay historical evidence", () => {
    const s = enrolled();
    s.recoverCompromisedKey({ operationId: "op-r", agentId: "synthetic-el", compromisedKeyId: "k-1", keyId: "k-2", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant("dr-root") } });
    const identity = s.identity("synthetic-el")!;
    const evidenceDigest = "digest:record-1";
    // A late checkpoint: its trusted time is at/after the compromise, so it cannot
    // establish that the evidence existed beforehand.
    const late = { sequence: 7, signedAt: 2_000, evidenceDigest, verified: true };
    expect(classifyHistoricalEvidence({ identity, agentId: "synthetic-el", keyId: "k-1", signedAt: 1_500, signatureVerified: true, evidenceDigest, checkpoint: late, trustState: "available" })).toEqual({ verdict: "refused", reason: "key-compromised" });
    expect(classifyHistoricalEvidence({ identity, agentId: "synthetic-el", keyId: "k-1", signedAt: 900, signatureVerified: true, evidenceDigest, checkpoint: late, trustState: "available" })).toEqual({ verdict: "refused", reason: "checkpoint-after-compromise" });
    // A checkpoint that predates the compromise, bound to this exact artifact, is
    // the only provenance that establishes pre-compromise evidence.
    const early = { sequence: 3, signedAt: 950, evidenceDigest, verified: true };
    const earlier = classifyHistoricalEvidence({ identity, agentId: "synthetic-el", keyId: "k-1", signedAt: 900, signatureVerified: true, evidenceDigest, checkpoint: early, trustState: "available" });
    expect(earlier.verdict).toBe("historical-evidence");
    if (earlier.verdict === "historical-evidence") {
      expect(earlier.currentAuthorization).toBe(false);
      expect(earlier.compromisedKey).toBe(true);
      expect(earlier.checkpointSequence).toBe(3);
    }
  });
});

describe("continuity, backup and metadata", () => {
  test("[AC-6] identity and memory continuity across rotation, host migration and compromise recovery", () => {
    const s = fresh();
    // Synthetic memory keyed by the stable agent id only.
    const memory = new Map<string, string[]>([["synthetic-el", ["born under the first key"]]]);
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    s.rotate({ operationId: "op-2", agentId: "synthetic-el", keyId: "k-2", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "host-migration", authorization: grant() });
    memory.get("synthetic-el")!.push("wrote while the host moved");
    s.retireDueKeys("synthetic-el", 1_000);
    s.recoverCompromisedKey({ operationId: "op-3", agentId: "synthetic-el", compromisedKeyId: "k-1", keyId: "k-3", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant("dr-root") } });
    const identity = s.identity("synthetic-el")!;
    expect(identity.agentId).toBe("synthetic-el");
    expect(memory.get(identity.agentId)).toEqual(["born under the first key", "wrote while the host moved"]);
    expect(identity.keys.map((k) => [k.keyId, k.version])).toEqual([["k-1", 1], ["k-2", 2], ["k-3", 3]]);
    expect(identity.keys.filter((k) => k.state === "active").map((k) => k.keyId)).toEqual(["k-2", "k-3"]);
  });

  test("[AC-6] a backup restores the same identity, keys and authority decisions", () => {
    const s = fresh();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    s.revoke({ operationId: "op-2", agentId: "synthetic-el", keyId: "k-1", reason: "operator", authorization: grant() });
    const snapshot = s.identity("synthetic-el")!;
    const backupPath = join(root!, "backup.db");
    s.backup(backupPath);
    s.close();
    const restored = new AgentIdentityStore({
      dbPath: backupPath,
      trustAnchors: ["operator-root", "dr-root"],
      verifyAuthorization: (g: TrustAnchorGrant) => g.proof === `proof:${g.anchorId}`,
      now: () => 1_000,
    });
    expect(restored.identity("synthetic-el")).toEqual(snapshot);
    expect(restored.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 1_000 })).toEqual({ allowed: false, reason: "revoked" });
  });

  test("[AC-6] exported metadata and audit details carry no private material", () => {
    const s = fresh();
    const key = newKey();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: key.publicKey, notBefore: 1_000, authorization: grant() });
    s.rotate({ operationId: "op-2", agentId: "synthetic-el", keyId: "k-2", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() });
    const pem = key.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const exported = JSON.stringify({ metadata: s.exportMetadata("synthetic-el"), audit: s.audit("synthetic-el") });
    expect(exported).not.toContain("PRIVATE");
    expect(exported).not.toContain(pem.split("\n")[1]!);
    expect(JSON.parse(exported).metadata.keys[0]).toEqual({
      keyId: "k-1",
      version: 1,
      purpose: "continuity",
      algorithm: "Ed25519",
      publicKey: key.publicKey,
      trustAnchorId: "operator-root",
      state: "active",
      notBefore: 1_000,
      notAfter: 1_000,
      supersededBy: "k-2",
    });
  });

  test("[AC-6] an unreadable or corrupt store fails closed instead of reporting authority", () => {
    root = mkdtempSync(join(tmpdir(), "agent-identity-"));
    const dbPath = join(root, "corrupt.db");
    const s = new AgentIdentityStore({ dbPath, trustAnchors: ["operator-root"], verifyAuthorization: () => true, now: () => 1_000 });
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: { anchorId: "operator-root", proof: "x" } });
    s.close();
    require("node:fs").writeFileSync(dbPath, "not a database");
    const reopened = new AgentIdentityStore({ dbPath, trustAnchors: ["operator-root"], verifyAuthorization: () => true, now: () => 1_000 });
    expect(reopened.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 1_000 })).toEqual({ allowed: false, reason: "trust-unavailable" });
  });

  test("[AC-6] the record type refuses a key of another agent at the pure boundary", () => {
    const identity: AgentIdentityRecord = {
      agentId: "synthetic-el",
      createdAt: 1_000,
      revision: 1,
      keys: [],
    };
    expect(authorizeKey({ identity, agentId: "synthetic-br", keyId: "k", purpose: "continuity", at: 1_000, trustState: "available" })).toEqual({ allowed: false, reason: "unknown-agent" });
    expect(readFileSync(require.resolve("../../src/identity-runtime/contract/agent-identity"), "utf8")).not.toContain("PRIVATE KEY");
  });
});

describe("review follow-ups: bound grants, fenced operations and evidence provenance", () => {
  test("[P1] the verifier receives the canonical mutation and a proof for another target is refused", () => {
    root = mkdtempSync(join(tmpdir(), "agent-identity-claims-"));
    // The grant's claims bind agent `synthetic-el` and key `k-1` only.
    const s = claimStore("claims.db", { agentId: "synthetic-el", keyId: "k-1", proof: "proof:operator-root" });
    const key = newKey();
    expect(s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: key.publicKey, notBefore: 1_000, authorization: grant() }).ok).toBe(true);
    // Same proof, different agent: refused because the mutation does not match.
    expect(s.enroll({ operationId: "op-2", agentId: "synthetic-br", keyId: "k-2", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() })).toEqual({ ok: false, reason: "unauthorized-enrollment" });
    // Same agent, different target key: refused for the same reason.
    expect(s.rotate({ operationId: "op-3", agentId: "synthetic-el", keyId: "k-other", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() })).toEqual({ ok: false, reason: "unauthorized-rotation" });
  });

  test("[P1] the mutation is domain-separated, canonical and carries the operation identity and freshness policy", () => {
    root = mkdtempSync(join(tmpdir(), "agent-identity-mutation-"));
    const seen: IdentityMutation[] = [];
    const s = store("mutation.db", ["operator-root", "dr-root"], {
      verifyAuthorization: (g: TrustAnchorGrant, mutation: IdentityMutation) => {
        if (g.proof !== `proof:${g.anchorId}`) return false;
        seen.push(mutation);
        return true;
      },
    });
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    const mutation = seen[0]!;
    expect(mutation.domain).toBe("anima.identity.v1");
    expect(mutation.operation).toBe("enroll");
    expect(mutation.operationId).toBe("op-1");
    expect(mutation.agentId).toBe("synthetic-el");
    expect(mutation.keyId).toBe("k-1");
    expect(mutation.freshness).toEqual({ maxAgeMs: 5 * 60_000, at: 1_000 });
    // Canonical encoding is independent of property order.
    expect(encodeIdentityMutation(mutation)).toBe(encodeIdentityMutation({ ...mutation }));
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
  });

  test("[P1] recovery requires an anchor configured as an independent recovery root and never the compromised key's own anchor", () => {
    const s = fresh();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 500, authorization: grant() });
    // `operator-root` is a trusted anchor but not a recovery root.
    expect(s.recoverCompromisedKey({ operationId: "op-r1", agentId: "synthetic-el", compromisedKeyId: "k-1", keyId: "k-2", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant("operator-root") } })).toEqual({ ok: false, reason: "not-a-recovery-anchor" });
    // A recovery root can serve, but only when it is independent of the key's lineage.
    expect(s.recoverCompromisedKey({ operationId: "op-r2", agentId: "synthetic-el", compromisedKeyId: "k-1", keyId: "k-2", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant("dr-root") } }).ok).toBe(true);
  });

  test("[P1] recovery refuses an already-revoked key instead of appending a duplicate revocation", () => {
    const s = fresh();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 500, authorization: grant() });
    expect(s.recoverCompromisedKey({ operationId: "op-r1", agentId: "synthetic-el", compromisedKeyId: "k-1", keyId: "k-2", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant("dr-root") } }).ok).toBe(true);
    const auditBefore = s.audit("synthetic-el").map((e) => e.kind);
    expect(s.recoverCompromisedKey({ operationId: "op-r2", agentId: "synthetic-el", compromisedKeyId: "k-1", keyId: "k-3", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant("dr-root") } })).toEqual({ ok: false, reason: "already-revoked" });
    expect(s.audit("synthetic-el").map((e) => e.kind)).toEqual(auditBefore);
    expect(s.identity("synthetic-el")!.keys.map((k) => k.keyId)).toEqual(["k-1", "k-2"]);
  });

  test("[P2] a key enrolled with a finite validity can rotate ahead of expiry and its overlap never extends it", () => {
    const s = fresh();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, notAfter: 5_000, authorization: grant() });
    // `notAfter` is an ordinary expiry, not a half-finished rotation.
    expect(s.rotate({ operationId: "op-2", agentId: "synthetic-el", keyId: "k-2", publicKey: newKey().publicKey, notBefore: 2_000, overlapMs: 60_000, reason: "rotation", authorization: grant() }).ok).toBe(true);
    const old = s.identity("synthetic-el")!.keys.find((k) => k.keyId === "k-1")!;
    expect(old.supersededBy).toBe("k-2");
    // Overlap capped at the predecessor's own expiry, never extended past it.
    expect(old.notAfter).toBe(5_000);
  });

  test("[P1] recovery fences the interrupted holder: the abandoned attempt cannot apply or complete its mutation", () => {
    root = mkdtempSync(join(tmpdir(), "agent-identity-fence-"));
    const path = join(root, "fence.db");
    const first = store("fence.db");
    first.enroll({ operationId: "op-enroll", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    const replacement = newKey().publicKey;
    // Attempt A starts, is interrupted after its state write (rolled back), and its
    // pending row remains with A's attempt token.
    expect(first.rotate({ operationId: "op-race", agentId: "synthetic-el", keyId: "k-2", publicKey: replacement, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant(), faultAfterStateWrite: true } as never)).toEqual({ ok: false, reason: "interrupted" });
    first.close();

    // A second store instance recovers the operation; the retry commits.
    const second = store("fence.db");
    expect(second.recoverOperation("op-race")).toBe("abandoned");
    expect(second.rotate({ operationId: "op-race", agentId: "synthetic-el", keyId: "k-2", publicKey: replacement, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() }).ok).toBe(true);
    second.close();

    // The abandoned holder cannot now re-apply the same operation: the row is
    // completed, so a replay returns the recorded result and writes nothing new.
    const third = store("fence.db");
    const before = third.identity("synthetic-el")!;
    const replay = third.rotate({ operationId: "op-race", agentId: "synthetic-el", keyId: "k-2", publicKey: replacement, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() });
    expect(replay.ok).toBe(true);
    expect(third.identity("synthetic-el")).toEqual(before);
    third.close();
    // Durable proof that completion is fenced: the row is completed and carries no
    // attempt token, so no stale holder's token can ever match it again.
    const probe = new Database(path, { readonly: true });
    const row = probe.query("SELECT status, attempt_token, content_hash FROM agent_identity_operations WHERE operation_id = 'op-race'").get() as
      | { status: string; attempt_token: string | null; content_hash: string }
      | null;
    probe.close();
    expect(row?.status).toBe("completed");
    expect(row?.attempt_token).toBeNull();
    expect(row?.content_hash).toHaveLength(64);
    expect(readFileSync(path).length).toBeGreaterThan(0);
  });

  test("[P1] evidence is refused unless a verified checkpoint binds this exact artifact and predates the compromise", () => {
    const s = fresh();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 500, authorization: grant() });
    s.recoverCompromisedKey({ operationId: "op-r", agentId: "synthetic-el", compromisedKeyId: "k-1", keyId: "k-2", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant("dr-root") } });
    const identity = s.identity("synthetic-el")!;
    const base = { identity, agentId: "synthetic-el", keyId: "k-1", signedAt: 900, signatureVerified: true, trustState: "available" as const };
    // Unverified checkpoint: refused.
    expect(classifyHistoricalEvidence({ ...base, evidenceDigest: "d1", checkpoint: { sequence: 1, signedAt: 950, evidenceDigest: "d1", verified: false } })).toEqual({ verdict: "refused", reason: "checkpoint-not-verified" });
    // Checkpoint bound to a different artifact: refused.
    expect(classifyHistoricalEvidence({ ...base, evidenceDigest: "d1", checkpoint: { sequence: 1, signedAt: 950, evidenceDigest: "d2", verified: true } })).toEqual({ verdict: "refused", reason: "checkpoint-evidence-mismatch" });
    // Checkpoint observed after the compromise: provenance is indeterminate, refused.
    expect(classifyHistoricalEvidence({ ...base, evidenceDigest: "d1", checkpoint: { sequence: 1, signedAt: 1_500, evidenceDigest: "d1", verified: true } })).toEqual({ verdict: "refused", reason: "checkpoint-after-compromise" });
    // Verified, bound and pre-compromise: accepted as history only.
    const verdict = classifyHistoricalEvidence({ ...base, evidenceDigest: "d1", checkpoint: { sequence: 1, signedAt: 950, evidenceDigest: "d1", verified: true } });
    expect(verdict.verdict).toBe("historical-evidence");
    if (verdict.verdict === "historical-evidence") expect(verdict.currentAuthorization).toBe(false);
  });

  test("[P1] a revoked credential grants no authority even inside its notAfter window", () => {
    const s = fresh();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, notAfter: 9_000, authorization: grant() });
    s.revoke({ operationId: "op-2", agentId: "synthetic-el", keyId: "k-1", reason: "operator", authorization: grant() });
    expect(s.authorize({ agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", at: 2_000 })).toEqual({ allowed: false, reason: "revoked" });
    const identity = s.identity("synthetic-el")!;
    const checkpoint = { sequence: 1, signedAt: 1_500, evidenceDigest: "d", verified: true };
    // A revoked key's signatures observed after revocation are not trustworthy evidence.
    expect(classifyHistoricalEvidence({ identity, agentId: "synthetic-el", keyId: "k-1", signedAt: 1_200, signatureVerified: true, evidenceDigest: "d", checkpoint, trustState: "available" })).toEqual({ verdict: "refused", reason: "checkpoint-after-revocation" });
  });

  test("[P2] operation content hashing is independent of input property order", () => {
    const s = fresh();
    const key = newKey();
    const a = { operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity" as const, publicKey: key.publicKey, notBefore: 1_000, authorization: grant() };
    expect(s.enroll(a).ok).toBe(true);
    // Same content, properties supplied in a different order: replayed, not mismatched.
    const reordered = Object.fromEntries(Object.entries(a).reverse()) as unknown as typeof a;
    expect(s.enroll(reordered)).toEqual(s.enroll(a));
  });

  test("[P3] a duplicate key id is refused cleanly for enrollment instead of throwing", () => {
    const s = fresh();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "shared", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    // Same key id under a different agent: refused, never an unhandled SQLite error.
    expect(s.enroll({ operationId: "op-2", agentId: "synthetic-br", keyId: "shared", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() })).toEqual({ ok: false, reason: "key-belongs-to-another-agent" });
    expect(s.identity("synthetic-br")).toBeNull();
  });

  test("[P3] retiring a key that a concurrent writer already changed appends no phantom audit event", () => {
    const s = fresh();
    s.enroll({ operationId: "op-1", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    s.rotate({ operationId: "op-2", agentId: "synthetic-el", keyId: "k-2", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 10, reason: "rotation", authorization: grant() });
    // Revocation wins the race: retirement must not re-announce a transition it did not make.
    s.revoke({ operationId: "op-3", agentId: "synthetic-el", keyId: "k-1", reason: "operator", authorization: grant() });
    const before = s.audit("synthetic-el").map((e) => e.kind);
    expect(s.retireDueKeys("synthetic-el", 2_000)).toEqual([]);
    expect(s.audit("synthetic-el").map((e) => e.kind)).toEqual(before);
  });
});

/**
 * Atomicity of the guarded writes under a race with another process.
 *
 * The store re-reads inside the same `IMMEDIATE` write transaction that performs
 * the writes, so a competitor cannot commit between a pre-check and its write.
 * These tests therefore *simulate* that ordering: `testHooks.interleave` writes
 * the rows a competitor would already have committed at the moment this attempt
 * reaches its guarded inserts. The competing rows join the attempt's transaction,
 * so a refused attempt rolls them back too; what is asserted is the invariant
 * that matters — the loser refuses, writes no duplicate successor or recovery
 * key, appends no audit event, and leaves no wedged pending operation.
 */
describe("guarded writes under a competing writer", () => {
  function rawKey(db: Database, keyId: string, agentId: string, version: number) {
    db.run(
      `INSERT INTO agent_identity_keys
        (key_id, agent_id, version, purpose, algorithm, public_key, trust_anchor_id, state, not_before, created_at)
       VALUES (?, ?, ?, 'continuity', 'Ed25519', 'synthetic-public-half', 'operator-root', 'active', 1_000, 1_000)`,
      [keyId, agentId, version],
    );
  }

  function racyStore(file: string, race: (db: Database) => void) {
    root = mkdtempSync(join(tmpdir(), "agent-identity-race-"));
    const state = { armed: false, fired: false };
    const s = store(file, ["operator-root", "dr-root"], {
      testHooks: {
        interleave: (db) => {
          if (!state.armed) return;
          state.fired = true;
          race(db);
        },
      },
    });
    return { s, arm: () => (state.armed = true), fired: () => state.fired };
  }

  test("[P1] a rotation that loses the race inserts no second active successor", () => {
    const { s, arm, fired } = racyStore("rotate-race.db", (db) => {
      // Another process already rotated k-1 to k-other.
      db.run("UPDATE agent_identity_keys SET superseded_by = 'k-other', not_after = 1_000 WHERE key_id = 'k-1'");
      rawKey(db, "k-other", "synthetic-el", 2);
    });
    s.enroll({ operationId: "op-enroll", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() });
    const auditBefore = s.audit("synthetic-el").map((e) => e.kind);
    arm();
    const lost = s.rotate({ operationId: "op-race", agentId: "synthetic-el", keyId: "k-2", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() });
    expect(fired()).toBe(true);
    expect(lost).toEqual({ ok: false, reason: "concurrent-rotation" });
    // No second active successor was created by the loser.
    const identity = s.identity("synthetic-el")!;
    expect(identity.keys.map((k) => k.keyId)).toEqual(["k-1"]);
    expect(identity.keys.filter((k) => k.state === "active" && k.supersededBy === null).map((k) => k.keyId)).toEqual(["k-1"]);
    // No phantom rotation audit event, and the operation is not wedged pending.
    expect(s.audit("synthetic-el").map((e) => e.kind)).toEqual(auditBefore);
    expect(s.pendingOperations()).toEqual([]);
  });

  test("[P1] a recovery that loses the race inserts no duplicate recovery key and no phantom audit", () => {
    const { s, arm, fired } = racyStore("recover-race.db", (db) => {
      // Another process already revoked the compromised key and enrolled its own replacement.
      db.run("UPDATE agent_identity_keys SET state = 'revoked', revoked_at = 1_000, revocation_reason = 'compromise', compromised_at = 1_000 WHERE key_id = 'k-1'");
      rawKey(db, "k-other", "synthetic-el", 2);
    });
    s.enroll({ operationId: "op-enroll", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 500, authorization: grant() });
    const auditBefore = s.audit("synthetic-el").map((e) => e.kind);
    arm();
    const lost = s.recoverCompromisedKey({ operationId: "op-recover-race", agentId: "synthetic-el", compromisedKeyId: "k-1", keyId: "k-2", publicKey: newKey().publicKey, reason: "compromise", authorization: { kind: "trust-anchor", ...grant("dr-root") } });
    expect(fired()).toBe(true);
    expect(lost).toEqual({ ok: false, reason: "already-revoked" });
    // The losing recovery added neither its replacement key nor its audit events.
    expect(s.identity("synthetic-el")!.keys.map((k) => k.keyId)).toEqual(["k-1"]);
    expect(s.audit("synthetic-el").map((e) => e.kind)).toEqual(auditBefore);
    expect(s.pendingOperations()).toEqual([]);
  });

  test("[P1] an enrollment that loses the race refuses cleanly instead of raising a constraint error", () => {
    // The identity was created by another process by the time this attempt writes.
    const identityRace = racyStore("enroll-identity-race.db", (db) => {
      db.run("INSERT INTO agent_identities (agent_id, created_at, revision) VALUES ('synthetic-el', 1_000, 1)");
    });
    identityRace.arm();
    expect(identityRace.s.enroll({ operationId: "op-enroll", agentId: "synthetic-el", keyId: "k-1", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() })).toEqual({ ok: false, reason: "identity-exists" });
    expect(identityRace.s.audit("synthetic-el")).toEqual([]);
    expect(identityRace.s.pendingOperations()).toEqual([]);

    // The key id was claimed by another identity by the time this attempt writes.
    const keyRace = racyStore("enroll-key-race.db", (db) => {
      db.run("INSERT INTO agent_identities (agent_id, created_at, revision) VALUES ('synthetic-br', 1_000, 1)");
      rawKey(db, "shared", "synthetic-br", 1);
    });
    keyRace.arm();
    expect(keyRace.s.enroll({ operationId: "op-enroll", agentId: "synthetic-el", keyId: "shared", purpose: "continuity", publicKey: newKey().publicKey, notBefore: 1_000, authorization: grant() })).toEqual({ ok: false, reason: "key-belongs-to-another-agent" });
    // The loser's identity row is not left behind without its key.
    expect(keyRace.s.identity("synthetic-el")).toBeNull();
    expect(keyRace.s.audit("synthetic-el")).toEqual([]);
    expect(keyRace.s.pendingOperations()).toEqual([]);
  });

  test("[P1] concurrent enrollments of one key id commit one winner and refuse the rest cleanly", async () => {
    const s = fresh();
    const publicKey = newKey().publicKey;
    const attempts = Array.from({ length: 6 }, (_, i) =>
      Promise.resolve().then(() =>
        s.enroll({ operationId: `op-${i}`, agentId: `synthetic-${i}`, keyId: "shared", purpose: "continuity", publicKey, notBefore: 1_000, authorization: grant() }),
      ),
    );
    const results = await Promise.all(attempts);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "key-belongs-to-another-agent")).toHaveLength(5);
    const owners = Array.from({ length: 6 }, (_, i) => `synthetic-${i}`).filter((agentId) => s.identity(agentId) !== null);
    expect(owners).toHaveLength(1);
    expect(s.identity(owners[0]!)!.keys.map((k) => k.keyId)).toEqual(["shared"]);
    expect(s.pendingOperations()).toEqual([]);
  });
});
