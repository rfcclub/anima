import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorizeKey,
  classifyHistoricalEvidence,
  type AgentIdentityRecord,
} from "../../src/identity-runtime/contract/agent-identity";
import { AgentIdentityStore, type TrustAnchorGrant } from "../../src/identity-runtime/agent-identity-store";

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

/** The operator trust anchors are fixed at construction; the store exposes no way to add or replace one. */
function store(file = "identity.db", anchors: string[] = ["operator-root", "dr-root"]) {
  const dbPath = join(root!, file);
  return new AgentIdentityStore({
    dbPath,
    trustAnchors: anchors,
    verifyAuthorization: (grant: TrustAnchorGrant) => grant.proof === `proof:${grant.anchorId}`,
    now: () => 1_000,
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
    const interrupted = s.rotate({
      operationId: "op-crash",
      agentId: "synthetic-el",
      keyId: "k-2",
      publicKey: newKey().publicKey,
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
    expect(reopened.recoverOperation("op-crash")).toBe("abandoned");
    expect(reopened.rotate({ operationId: "op-crash", agentId: "synthetic-el", keyId: "k-2", publicKey: newKey().publicKey, notBefore: 1_000, overlapMs: 0, reason: "rotation", authorization: grant() }).ok).toBe(true);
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
    const checkpoint = { sequence: 7, signedAt: 2_000 };
    expect(classifyHistoricalEvidence({ identity, agentId: "synthetic-el", keyId: "k-1", signedAt: 1_500, signatureVerified: true, checkpoint, trustState: "available" })).toEqual({ verdict: "refused", reason: "key-compromised" });
    const earlier = classifyHistoricalEvidence({ identity, agentId: "synthetic-el", keyId: "k-1", signedAt: 900, signatureVerified: true, checkpoint, trustState: "available" });
    expect(earlier.verdict).toBe("historical-evidence");
    if (earlier.verdict === "historical-evidence") {
      expect(earlier.currentAuthorization).toBe(false);
      expect(earlier.compromisedKey).toBe(true);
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
