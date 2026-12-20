import { describe, expect, test } from "bun:test";
import {
  buildEnvelope,
  canonicalContext,
  inspectEnvelope,
  type EnvelopePolicy,
  type TrustedKey,
} from "../../src/experiments/pq/envelope";
import {
  defaultSchemes,
  ed25519Scheme,
  isPlatformScheme,
  type SignatureScheme,
} from "../../src/experiments/pq/schemes";

/**
 * The envelope is algorithm-agnostic: it binds an algorithm label and a key id into every
 * signature. These fixtures use Ed25519 in both halves (one labelled as the classical role,
 * one as the PQ role) so the envelope mechanics are exercised on any runtime; the readiness
 * harness swaps in FIPS 204 ML-DSA for the PQ role.
 */
const classicalScheme = ed25519Scheme();
// Same primitive, distinct role label: the envelope checks that each half declares its own role.
const pqScheme: SignatureScheme = { ...ed25519Scheme(), role: "post-quantum" };

const DOMAIN = "anima-artifact-signature/v1";
const ARTIFACT_ID = "brief-2026-01";
const PAYLOAD = new TextEncoder().encode('{"brief":"release readiness","items":[]}\n');

function pair(scheme: SignatureScheme) {
  const keys = scheme.generate();
  return { keys, trusted: keys.publicKey };
}

const classical = pair(classicalScheme);
const pq = pair(pqScheme);
const stranger = pair(classicalScheme);

const KEY_ID = { classical: "classical-2026", pq: "pq-2026" } as const;
const POLICY: EnvelopePolicy = {
  mode: "hybrid-required",
  classicalAlg: classicalScheme.id,
  pqAlg: pqScheme.id,
  policyEpoch: 3,
  maxEnvelopeBytes: 32 * 1024,
};
const CONTEXT = { domain: DOMAIN, artifactId: ARTIFACT_ID };

const registry = (over: Partial<Record<keyof typeof KEY_ID, TrustedKey>> = {}): TrustedKey[] => [
  over.classical ?? { keyId: KEY_ID.classical, alg: classicalScheme.id, role: "classical", publicKey: classical.trusted, revoked: false },
  over.pq ?? { keyId: KEY_ID.pq, alg: pqScheme.id, role: "post-quantum", publicKey: pq.trusted, revoked: false },
];

function envelope(over: Partial<{ policy: EnvelopePolicy; payload: Uint8Array; context: typeof CONTEXT; keyId: typeof KEY_ID }> = {}) {
  return buildEnvelope({
    context: over.context ?? CONTEXT,
    payload: over.payload ?? PAYLOAD,
    policy: over.policy ?? POLICY,
    classical: { scheme: classicalScheme, keyId: over.keyId?.classical ?? KEY_ID.classical, privateKey: classical.keys.privateKey },
    pq: { scheme: pqScheme, keyId: over.keyId?.pq ?? KEY_ID.pq, privateKey: pq.keys.privateKey },
  });
}

function inspect(encoded: string | Uint8Array, over: Partial<Parameters<typeof inspectEnvelope>[0]> = {}) {
  return inspectEnvelope({ encoded, payload: PAYLOAD, context: CONTEXT, policy: POLICY, trustedKeys: registry(), ...over });
}

function verified(result: ReturnType<typeof inspect>) {
  expect(result.kind).toBe("verified");
}
function refused(result: ReturnType<typeof inspect>, reason: string) {
  expect(result.kind).toBe("refused");
  if (result.kind === "refused") expect(result.reason).toBe(reason as never);
}

describe("PQ-1 positive: a hybrid envelope verifies against independently trusted keys", () => {
  test("both halves verify over the same bound payload and context", () => {
    const encoded = envelope();
    const result = inspect(encoded);
    verified(result);
    if (result.kind !== "verified") throw new Error("fixture refused");
    expect(result.mode).toBe("hybrid-required");
    expect(result.classical?.keyId).toBe(KEY_ID.classical);
    expect(result.pq?.keyId).toBe(KEY_ID.pq);
    expect(result.payloadSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.unproven).toContain("revocation");
    expect(result.authority).toBe("unproven");
  });

  test("encoding is canonical and stable", () => {
    const encoded = envelope();
    expect(JSON.stringify(JSON.parse(encoded))).toBe(encoded);
    expect(new TextDecoder().decode(new TextEncoder().encode(encoded))).toBe(encoded);
  });

  test("classical-only and pq-only policies verify only their own half", () => {
    const solo = (mode: EnvelopePolicy["mode"], alg: string) =>
      buildEnvelope({
        context: CONTEXT,
        payload: PAYLOAD,
        policy: { ...POLICY, mode, pqAlg: alg },
        classical: { scheme: classicalScheme, keyId: KEY_ID.classical, privateKey: classical.keys.privateKey },
        pq: { scheme: pqScheme, keyId: KEY_ID.pq, privateKey: pq.keys.privateKey },
      });
    const classicalOnly = solo("classical-only", pqScheme.id);
    const pqOnly = solo("pq-only", pqScheme.id);
    for (const [encoded, mode] of [[classicalOnly, "classical-only"], [pqOnly, "pq-only"]] as const) {
      const result = inspectEnvelope({
        encoded, payload: PAYLOAD, context: CONTEXT, trustedKeys: registry(),
        policy: { ...POLICY, mode },
      });
      verified(result);
      if (result.kind === "verified") expect(result.mode).toBe(mode);
      // The same bytes are refused under a stricter policy: a single half is never a silent fallback.
      const stricter = inspect(encoded);
      expect(stricter.kind).toBe("refused");
      if (stricter.kind === "refused") expect(["missing_half", "policy_mismatch"]).toContain(stricter.reason);
    }
  });
});

describe("PQ-2 negative: a half must never stand in for the other", () => {
  test("an envelope with the pq half removed is refused", () => {
    const parsed = JSON.parse(envelope());
    delete parsed.pq;
    refused(inspect(JSON.stringify(parsed)), "missing_half");
  });

  test("an envelope with the classical half removed is refused", () => {
    const parsed = JSON.parse(envelope());
    delete parsed.classical;
    refused(inspect(JSON.stringify(parsed)), "missing_half");
  });

  test("a null half is refused, not treated as absent-and-fine", () => {
    const parsed = JSON.parse(envelope());
    parsed.pq = null;
    refused(inspect(JSON.stringify(parsed)), "format");
  });

  test("an empty signature half is refused", () => {
    for (const half of ["classical", "pq"] as const) {
      const parsed = JSON.parse(envelope());
      parsed[half].signature = "";
      refused(inspect(JSON.stringify(parsed)), "signature_invalid");
    }
  });
});

describe("PQ-3 negative: payload and context are bound, not implied", () => {
  test("a different payload is refused", () => {
    refused(inspect(envelope(), { payload: new TextEncoder().encode('{"brief":"other"}\n') }), "payload_mismatch");
  });

  test("a different artifact context is refused even with the same payload", () => {
    refused(inspect(envelope(), { context: { domain: DOMAIN, artifactId: "brief-2026-02" } }), "context_mismatch");
  });

  test("a different domain is refused", () => {
    refused(inspect(envelope(), { context: { domain: "anima-other/v1", artifactId: ARTIFACT_ID } }), "context_mismatch");
  });

  test("a substituted payload hash is refused", () => {
    const parsed = JSON.parse(envelope());
    parsed.payloadSha256 = "0".repeat(64);
    refused(inspect(JSON.stringify(parsed)), "payload_mismatch");
  });

  test("the signed context cannot be edited to a re-hashed envelope", () => {
    const parsed = JSON.parse(envelope());
    parsed.ctx.artifactId = "brief-2026-02";
    refused(inspect(JSON.stringify(parsed), { context: CONTEXT }), "context_mismatch");
  });
});

describe("PQ-4 negative: key substitution and near-miss signatures", () => {
  test("a trusted classical key substituted into the pq half is refused", () => {
    const parsed = JSON.parse(envelope());
    parsed.pq.keyId = KEY_ID.classical;
    refused(inspect(JSON.stringify(parsed)), "key_role_mismatch");
  });

  test("an unknown key id is refused", () => {
    const parsed = JSON.parse(envelope());
    parsed.pq.keyId = "pq-untrusted";
    refused(inspect(JSON.stringify(parsed)), "key_unknown");
  });

  test("an algorithm swap on a trusted key is refused", () => {
    const parsed = JSON.parse(envelope());
    parsed.classical.alg = pqScheme.id + "-other";
    refused(inspect(JSON.stringify(parsed)), "algorithm_mismatch");
  });

  test("a signature from a different key over the same message is refused", () => {
    const forged = buildEnvelope({
      context: CONTEXT,
      payload: PAYLOAD,
      policy: POLICY,
      classical: { scheme: classicalScheme, keyId: KEY_ID.classical, privateKey: classical.keys.privateKey },
      pq: { scheme: pqScheme, keyId: KEY_ID.pq, privateKey: stranger.keys.privateKey },
    });
    refused(inspect(forged), "signature_invalid");
  });

  test("a signature truncated or padded is refused", () => {
    for (const half of ["classical", "pq"] as const) {
      for (const mutate of [
        (s: string) => s.slice(0, -4) + "AAAA",
        (s: string) => s + "AA",
        (s: string) => s.slice(0, -1),
      ]) {
        const parsed = JSON.parse(envelope());
        parsed[half].signature = mutate(parsed[half].signature);
        const result = inspect(JSON.stringify(parsed));
        expect(result.kind).toBe("refused");
      }
    }
  });

  test("a swapped trusted public key refuses the same signature", () => {
    const swapped = registry({ pq: { keyId: KEY_ID.pq, alg: pqScheme.id, role: "post-quantum", publicKey: stranger.trusted, revoked: false } });
    refused(inspect(envelope(), { trustedKeys: swapped }), "signature_invalid");
  });
});

describe("PQ-5 negative: downgrade and policy mismatch", () => {
  test("a classical-only envelope is refused under hybrid-required", () => {
    const downgraded = buildEnvelope({
      context: CONTEXT,
      payload: PAYLOAD,
      policy: { ...POLICY, mode: "classical-only" },
      classical: { scheme: classicalScheme, keyId: KEY_ID.classical, privateKey: classical.keys.privateKey },
      pq: { scheme: pqScheme, keyId: KEY_ID.pq, privateKey: pq.keys.privateKey },
    });
    refused(inspect(downgraded), "policy_mismatch");
  });

  test("an envelope claiming hybrid but signed with classical-only policy fields is refused", () => {
    const parsed = JSON.parse(envelope());
    parsed.ctx.mode = "classical-only";
    refused(inspect(JSON.stringify(parsed)), "policy_mismatch");
  });

  test("a stale policy epoch is refused", () => {
    const parsed = JSON.parse(envelope());
    parsed.ctx.policyEpoch = 2;
    refused(inspect(JSON.stringify(parsed)), "policy_mismatch");
  });

  test("another policy's algorithm is refused even when the keys are trusted", () => {
    refused(inspect(envelope(), { policy: { ...POLICY, pqAlg: "ml-dsa-87" } }), "algorithm_mismatch");
  });
});

describe("PQ-6 negative: revoked keys, oversized input and unknown versions", () => {
  test("a revoked pq key is refused", () => {
    const revoked = registry({ pq: { keyId: KEY_ID.pq, alg: pqScheme.id, role: "post-quantum", publicKey: pq.trusted, revoked: true } });
    refused(inspect(envelope(), { trustedKeys: revoked }), "key_revoked");
  });

  test("a revoked classical key is refused", () => {
    const revoked = registry({ classical: { keyId: KEY_ID.classical, alg: classicalScheme.id, role: "classical", publicKey: classical.trusted, revoked: true } });
    refused(inspect(envelope(), { trustedKeys: revoked }), "key_revoked");
  });

  test("oversized input is refused before any crypto runs", () => {
    const huge = JSON.stringify({ v: "anima-pq-envelope/v1", pad: "A".repeat(POLICY.maxEnvelopeBytes) });
    refused(inspect(huge), "limit");
    refused(inspect("A".repeat(POLICY.maxEnvelopeBytes + 1)), "limit");
  });

  test("an unknown envelope version is refused", () => {
    const parsed = JSON.parse(envelope());
    parsed.v = "anima-pq-envelope/v2";
    refused(inspect(JSON.stringify(parsed)), "version");
  });

  test("unknown extra fields are refused", () => {
    const parsed = JSON.parse(envelope());
    parsed.extra = 1;
    refused(inspect(JSON.stringify(parsed)), "format");
  });

  test("non-canonical JSON and non-JSON are refused", () => {
    refused(inspect(JSON.stringify(JSON.parse(envelope()), null, 2)), "format");
    refused(inspect("not json"), "format");
    refused(inspect(new Uint8Array(0)), "format");
  });

  test("a hostile object is not coerced into a string", () => {
    let calls = 0;
    const hostile = { toString() { calls++; return envelope(); } };
    const result = inspectEnvelope({ encoded: hostile as never, payload: PAYLOAD, context: CONTEXT, policy: POLICY, trustedKeys: registry() });
    refused(result, "format");
    expect(calls).toBe(0);
  });

  test("a classical-only envelope verifies on a runtime that cannot perform the PQ scheme", () => {
    // The regression this pins: the PQ half is absent from a `classical-only` envelope, so a
    // runtime without ML-DSA must still be able to verify one. Refusing it as
    // `unsupported_algorithm` would make the classical baseline unmeasurable exactly on the
    // runtimes where the PQ question matters most.
    const classicalOnly = buildEnvelope({
      context: CONTEXT, payload: PAYLOAD, policy: { ...POLICY, mode: "classical-only" },
      classical: { scheme: classicalScheme, keyId: KEY_ID.classical, privateKey: classical.keys.privateKey },
    });
    const result = inspectEnvelope({
      encoded: classicalOnly, payload: PAYLOAD, context: CONTEXT, trustedKeys: registry(),
      policy: { ...POLICY, mode: "classical-only" },
      schemes: { [classicalScheme.id]: classicalScheme },
    });
    verified(result);
    if (result.kind === "verified") expect(result.pq).toBeNull();

    // The PQ-only mode is still refused there: only the halves a policy requires need to exist,
    // and the half this one needs is a scheme the runtime cannot perform (Bun + BoringSSL today).
    const labelled: SignatureScheme = { ...pqScheme, id: "ml-dsa-65" };
    const pqOnlyPolicy: EnvelopePolicy = { ...POLICY, mode: "pq-only", pqAlg: labelled.id };
    const pqOnly = buildEnvelope({
      context: CONTEXT, payload: PAYLOAD, policy: pqOnlyPolicy,
      pq: { scheme: labelled, keyId: KEY_ID.pq, privateKey: pq.keys.privateKey },
    });
    const refusedPq = inspectEnvelope({
      encoded: pqOnly, payload: PAYLOAD, context: CONTEXT, policy: pqOnlyPolicy,
      trustedKeys: registry({ pq: { keyId: KEY_ID.pq, alg: labelled.id, role: "post-quantum", publicKey: pq.trusted, revoked: false } }),
      schemes: { [classicalScheme.id]: classicalScheme, [labelled.id]: { ...labelled, available: () => false } },
    });
    expect(refusedPq.kind).toBe("refused");
    if (refusedPq.kind === "refused") expect(refusedPq.reason).toBe("unsupported_algorithm");
  });

  test("a classical-only envelope verifies with the default scheme table, ML-DSA or not", () => {
    // The reviewer's exact trigger: a `classical-only` policy that still names `ml-dsa-65`, verified
    // with the default table on a runtime without ML-DSA (Bun + BoringSSL today). The PQ label is
    // bound into the context, but no PQ half exists, so the absent scheme must not be consulted.
    const policy: EnvelopePolicy = { ...POLICY, mode: "classical-only", pqAlg: "ml-dsa-65" };
    const classicalOnly = buildEnvelope({
      context: CONTEXT, payload: PAYLOAD, policy,
      classical: { scheme: classicalScheme, keyId: KEY_ID.classical, privateKey: classical.keys.privateKey },
    });
    const result = inspectEnvelope({
      encoded: classicalOnly, payload: PAYLOAD, context: CONTEXT, policy,
      trustedKeys: registry({ pq: { keyId: KEY_ID.pq, alg: "ml-dsa-65", role: "post-quantum", publicKey: pq.trusted, revoked: false } }),
    });
    verified(result);
    if (result.kind === "verified") expect(result.pq).toBeNull();
  });

  test("an unsupported algorithm is reported, never silently skipped", () => {
    const unavailable: SignatureScheme = {
      ...pqScheme,
      id: "ml-dsa-65",
      available: () => false,
    };
    const encoded = envelope();
    const result = inspectEnvelope({
      encoded, payload: PAYLOAD, context: CONTEXT,
      policy: { ...POLICY, pqAlg: "ml-dsa-65" },
      trustedKeys: registry({ pq: { keyId: KEY_ID.pq, alg: "ml-dsa-65", role: "post-quantum", publicKey: pq.trusted, revoked: false } }),
      schemes: { "ml-dsa-65": unavailable },
    });
    expect(result.kind).toBe("refused");
    if (result.kind === "refused") expect(result.reason === "algorithm_mismatch" || result.reason === "unsupported_algorithm").toBe(true);
  });
});

describe("PQ-7 canonical context is a total function of its inputs", () => {
  test("same inputs give the same bytes, different inputs give different bytes", () => {
    expect(canonicalContext(CONTEXT, POLICY)).toBe(canonicalContext({ ...CONTEXT }, { ...POLICY }));
    expect(canonicalContext(CONTEXT, POLICY)).not.toBe(canonicalContext({ domain: DOMAIN, artifactId: "x" }, POLICY));
  });

  test("refusals expose only fixed non-authority properties", () => {
    const result = inspect("SECRET-ENVELOPE-TEXT");
    refused(result, "format");
    expect(Object.keys(result).sort()).toEqual(["authority", "kind", "reason"]);
    expect(JSON.stringify(result)).not.toContain("SECRET-ENVELOPE-TEXT");
  });
});

describe("PQ-8 the default scheme table is built once, not per verification", () => {
  test("repeated calls return the same adapters, so their capability probe runs once", () => {
    // The regression this pins: `available()` generates a key on the platform adapters. A fresh
    // adapter per `inspectEnvelope` call would therefore put a key generation inside every
    // verification, and the measured verify median would price the probe rather than the signature.
    const first = defaultSchemes();
    const second = defaultSchemes();
    expect(Object.keys(second).sort()).toEqual(Object.keys(first).sort());
    for (const id of Object.keys(first)) expect(second[id]).toBe(first[id]!);
    expect(isPlatformScheme(first.ed25519!)).toBe(true);
  });
});
